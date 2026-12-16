import { Injectable, Logger, Optional } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import type { Conversation, Hotel, Inquiry } from '../../generated/prisma-mongo';
import { BookingService, toSlots } from '../../booking/booking.service';
import { QuoteService, type StayQuote } from '../../booking/quote.service';
import { nightsBetween, type StaySlots } from '../../booking/stay';
import type { CompletionRequest, CompletionResult } from '../../llm/model.service';
import { ModelService } from '../../llm/model.service';
import { completeStructured, type ModelRunner, type StructuredResult } from '../../llm/structured';
import { observe, type Observation, type ObservationUpdate } from '../../observability/tracing';
import { historyMessages, type PromptTurn } from '../prompt-parts';
import type { ReplyDecision } from '../reply.schema';
import { effectiveAgent, resolveAgentConfig, type ResolvedAgentConfig } from './agent-config';
import { checkFacts, stripSentences } from './fact-check';
import { guardReply, inspectInput, type GuardFlag } from './input-guard';
import { mergeDecisions } from './merge';
import { buildClassifierPrompt, classifierSchema, routeFromClassifier, routeTurn } from './router';
import { SPECIALISTS } from './specialists';
import type { AgentId, OrchestratorStep, Route, SpecialistContext } from './types';
import { buildVerifierPrompt, canSkipVerification, verifierSchema } from './verifier';

/**
 * Router + specialists for one guest turn.
 *
 * route (rules, classifier only when unsure) → optional live quote → one or
 * two specialists in parallel → deterministic merge. At most three model calls
 * per turn, repairs included; when the budget is spent a step fails rather
 * than overspending.
 *
 * This service decides the reply and nothing else. Retrieval happens before
 * it and persistence after it, both in ConversationTurnService, which also
 * falls back to the single-prompt agent if this throws.
 */

export const MAX_MODEL_CALLS = 3;

export interface OrchestratorInput {
  hotel: Hotel;
  conversation: Conversation;
  history: PromptTurn[];
  message: string;
  /** Rendered retrieval context, computed once by the caller. */
  context: string;
  locale?: string | null;
  maxReplyChars?: number | null;
  supportsInteractive?: boolean;
  stay?: StaySlots | null;
  /** A submitted booking form always goes to the booking agent. */
  formSubmitted?: boolean;
  now?: Date;
}

export interface OrchestratorResult {
  decision: ReplyDecision;
  inquiryAction: 'update' | 'cancel' | null;
  /** The primary specialist's completion: its provider and model are reported. */
  completion: CompletionResult;
  route: Route;
  agents: AgentId[];
  steps: OrchestratorStep[];
  quote: StayQuote | null;
  degraded: string[];
  modelCalls: number;
  /** Input checks that fired on this message (empty when clean). */
  guard: { flags: GuardFlag[] };
  /** The grounding check on the Info agent's answer. */
  verification: VerificationReport;
  /** The money-amount check on the final reply. */
  factCheck: FactCheckReport;
}

export interface VerificationReport {
  ran: boolean;
  /** Why it did not run: disabled, not_applicable, no_material, grounded, budget, no_info. */
  skipped: string | null;
  unsupported: string[];
  /** True when the reply was rewritten without the unsupported claims. */
  revised: boolean;
}

export interface FactCheckReport {
  ok: boolean;
  action: 'none' | 'dropped_secondary' | 'stripped';
  violations: string[];
}

/** Used when every sentence of a reply carried a wrong amount. */
const RATE_FALLBACK = 'The hotel team will confirm the exact rate for your stay shortly.';

export class ModelBudgetExceededError extends Error {
  constructor(limit: number) {
    super(`Model call budget of ${limit} exhausted for this turn.`);
    this.name = 'ModelBudgetExceededError';
  }
}

/** Counts model calls across every step of one turn and refuses past the cap. */
export class BudgetedRunner implements ModelRunner {
  private used = 0;

  constructor(
    private readonly inner: ModelRunner,
    private readonly limit: number = MAX_MODEL_CALLS,
  ) {}

  get calls(): number {
    return this.used;
  }

  get remaining(): number {
    return this.limit - this.used;
  }

  complete(request: CompletionRequest): Promise<CompletionResult> {
    if (this.used >= this.limit) {
      return Promise.reject(new ModelBudgetExceededError(this.limit));
    }
    this.used += 1;
    return this.inner.complete(request);
  }
}

const OPEN_INQUIRY = new Set(['collecting', 'waiting_user', 'quoted']);

@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger(OrchestratorService.name);

  constructor(
    private readonly models: ModelService,
    @Optional() private readonly bookings?: BookingService,
    @Optional() private readonly quotes?: QuoteService,
  ) {}

  run(input: OrchestratorInput, runner?: ModelRunner): Promise<OrchestratorResult> {
    return observe(
      'orchestrate-reply',
      'agent',
      { input: { message: input.message, stay: input.stay ?? null } },
      async (span) => {
        const result = await this.decide(input, runner);
        span.update({
          output: result.decision,
          metadata: {
            route: result.route,
            agents: result.agents,
            modelCalls: result.modelCalls,
            inquiryAction: result.inquiryAction,
            verification: result.verification,
            degraded: result.degraded,
          },
        });
        return result;
      },
    );
  }

  private async decide(
    input: OrchestratorInput,
    runner: ModelRunner | undefined,
  ): Promise<OrchestratorResult> {
    const config = resolveAgentConfig(input.hotel);
    const budget = new BudgetedRunner(runner ?? this.models, config.maxModelCalls);
    const steps: OrchestratorStep[] = [];
    const degraded: string[] = [];
    const now = input.now ?? new Date();

    // ── Input guard: no model sees an injection attempt or gibberish ───────
    const guard = await observe('check-input', 'guardrail', { input: input.message }, (span) => {
      const checked = inspectInput(input.message);
      span.update({
        output: { block: checked.block, flags: checked.flags },
        ...(checked.block ? { level: 'WARNING' as const } : {}),
      });
      return Promise.resolve(checked);
    });
    if (guard.flags.includes('too_long')) degraded.push('input_truncated');
    if (guard.block) return guardedResult(input, guard.block, guard.flags, degraded);
    input = { ...input, message: guard.text };

    const inquiry = await this.currentInquiry(input.conversation);

    // ── Route ──────────────────────────────────────────────────────────────
    const route = applyEnabledAgents(await this.route(input, inquiry, budget, steps), config);

    // ── Live quote, only when the booking agent will speak ─────────────────
    const agents: AgentId[] = [route.primary, ...(route.secondary ? [route.secondary] : [])];
    let quote: StayQuote | null = null;
    if (agents.includes('booking') && this.quotes) {
      const started = performance.now();
      quote = await this.liveQuote(this.quotes, input, inquiry);
      if (input.hotel.provider.type !== 'none') {
        steps.push({
          name: 'quote',
          ms: ms(started),
          ok: true,
          provider: input.hotel.provider.type,
        });
      }
    }

    // ── Specialists, in parallel ───────────────────────────────────────────
    const base: Omit<SpecialistContext, 'mode' | 'partner'> = {
      hotel: input.hotel,
      context: input.context,
      history: input.history,
      message: input.message,
      locale: input.locale,
      guestName: input.conversation.contact?.name ?? null,
      now,
      stay: input.stay ?? null,
      maxReplyChars: input.maxReplyChars,
      supportsInteractive: Boolean(input.supportsInteractive),
      inquiry:
        inquiry && OPEN_INQUIRY.has(inquiry.status)
          ? {
              status: inquiry.status,
              stay: toSlots(inquiry.stay),
              roomName: inquiry.room?.name ?? null,
            }
          : null,
      quote,
    };

    // The secondary only runs if the budget can still cover it after the
    // primary; a mixed turn after a classifier call has no room for a repair.
    const runSecondary = route.secondary !== null && budget.remaining >= 2;
    if (route.secondary && !runSecondary) degraded.push('secondary_skipped_budget');

    const [primary, secondary] = await Promise.all([
      this.runSpecialist(
        route.primary,
        { ...base, mode: 'primary', partner: runSecondary ? route.secondary : null },
        budget,
        steps,
        config,
      ),
      runSecondary && route.secondary
        ? this.runSpecialist(
            route.secondary,
            { ...base, mode: 'secondary', partner: route.primary },
            budget,
            steps,
            config,
          ).catch((error: Error) => {
            degraded.push('secondary_failed');
            this.logger.warn(`Secondary ${route.secondary} failed: ${error.message}`);
            return null;
          })
        : Promise.resolve(null),
    ]);

    // ── Grounding check on the Info answer, before it is merged ────────────
    let primaryDecision = primary.decision;
    let secondaryDecision = secondary?.decision ?? null;
    let verification: VerificationReport = {
      ran: false,
      skipped: 'no_info',
      unsupported: [],
      revised: false,
    };
    if (route.primary === 'info') {
      const checked = await this.verify(
        primaryDecision,
        input.context,
        budget,
        steps,
        config,
        degraded,
      );
      primaryDecision = { ...primaryDecision, ...checked.decision };
      verification = checked.report;
    } else if (route.secondary === 'info' && secondaryDecision) {
      const checked = await this.verify(
        secondaryDecision,
        input.context,
        budget,
        steps,
        config,
        degraded,
      );
      secondaryDecision = checked.decision;
      verification = checked.report;
    }

    const merged = mergeDecisions(
      { agent: route.primary, decision: primaryDecision },
      secondaryDecision && route.secondary
        ? { agent: route.secondary, decision: secondaryDecision }
        : null,
      { maxReplyChars: input.maxReplyChars },
    );
    if (secondaryDecision && !merged.secondaryUsed) degraded.push('secondary_dropped');

    // ── Money amounts must match the booking system ────────────────────────
    const facts = await observe(
      'check-prices',
      'guardrail',
      { input: merged.decision.reply },
      (span) => {
        const checked = applyFactCheck(merged, primaryDecision, {
          quote,
          showPrices: input.hotel.provider.showPrices,
          nights: nightsBetween(input.stay ?? null),
        });
        span.update({
          output: checked.report,
          ...(checked.report.ok ? {} : { level: 'WARNING' as const }),
        });
        return Promise.resolve(checked);
      },
    );
    if (facts.report.action === 'stripped') degraded.push('fact_check_failed');
    const secondaryUsed = merged.secondaryUsed && facts.report.action !== 'dropped_secondary';

    const usedAgents: AgentId[] = [
      route.primary,
      ...(secondaryDecision && secondaryUsed && route.secondary ? [route.secondary] : []),
    ];

    const { inquiryAction, decision } = stripInquiryAction(facts.decision, route, primary);

    return {
      decision,
      inquiryAction,
      completion: primary.completion,
      route,
      agents: usedAgents,
      steps,
      quote,
      degraded,
      modelCalls: budget.calls,
      guard: { flags: guard.flags },
      verification,
      factCheck: facts.report,
    };
  }

  private liveQuote(
    quotes: QuoteService,
    input: OrchestratorInput,
    inquiry: Inquiry | null,
  ): Promise<StayQuote | null> {
    const get = () =>
      quotes.quote(
        input.hotel,
        input.stay ?? null,
        inquiry?.room?.name ?? input.conversation.context?.selectedRoom ?? null,
        inquiry?.childAges ?? null,
      );
    // No booking system: nothing is looked up, so there is no step to show.
    if (input.hotel.provider.type === 'none') return get();
    return observe(
      'fetch-live-rates',
      'tool',
      { input: input.stay ?? null, metadata: { provider: input.hotel.provider.type } },
      async (span) => {
        const quote = await get();
        span.update({
          output: quote && {
            room: quote.quote.roomName,
            nightlyRate: quote.quote.nightlyRate,
            currency: quote.quote.currency,
            roomChosen: quote.roomChosen,
            options: quote.options.map((option) => ({
              room: option.roomName,
              nightlyRate: option.nightlyRate,
            })),
          },
        });
        return quote;
      },
    );
  }

  /** A model step and its parsed result; its completions nest under it. */
  private modelStep<T>(
    name: string,
    type: 'agent' | 'chain' | 'evaluator',
    attributes: ObservationUpdate,
    run: () => Promise<StructuredResult<T>>,
  ): Promise<StructuredResult<T>> {
    return observe(name, type, attributes, async (span: Observation) => {
      const result = await run();
      span.update({ output: result.value, metadata: { repaired: result.repaired } });
      return result;
    });
  }

  /**
   * Checks an Info answer against the material it was given. Never throws and
   * never blocks the reply: on any failure the original answer stands.
   */
  private async verify(
    decision: ReplyDecision,
    context: string,
    budget: BudgetedRunner,
    steps: OrchestratorStep[],
    config: ResolvedAgentConfig,
    degraded: string[],
  ): Promise<{ decision: ReplyDecision; report: VerificationReport }> {
    const skip = (skipped: string) => ({
      decision,
      report: { ran: false, skipped, unsupported: [], revised: false },
    });
    if (!config.verifyAnswers) return skip('disabled');
    if (decision.needsHuman || !decision.reply.trim()) return skip('not_applicable');
    if (!context.trim()) return skip('no_material');
    if (canSkipVerification(decision.reply, context)) return skip('grounded');
    if (budget.remaining < 1) {
      degraded.push('verifier_skipped_budget');
      return skip('budget');
    }

    const started = performance.now();
    try {
      const prompt = buildVerifierPrompt({ reply: decision.reply, context });
      const result = await this.modelStep(
        'verify-answer',
        'evaluator',
        { input: decision.reply },
        () =>
          completeStructured({
            model: budget,
            system: prompt.system,
            messages: prompt.messages,
            schema: verifierSchema,
            maxTokens: 500,
            temperature: 0,
          }),
      );
      steps.push({
        name: 'verify:info',
        ms: ms(started),
        ok: true,
        provider: result.completion.provider,
        model: result.completion.model,
        repaired: result.repaired,
      });
      const unsupported = result.value.unsupported.map((claim) => claim.trim()).filter(Boolean);
      if (!unsupported.length) {
        return { decision, report: { ran: true, skipped: null, unsupported: [], revised: false } };
      }
      const revisedReply = result.value.revisedReply?.trim();
      return {
        decision: {
          ...decision,
          reply: revisedReply || decision.reply,
          needsHuman: true,
          handoffReason: decision.handoffReason ?? 'unverified_claim',
          confidence: Math.min(decision.confidence, 0.3),
        },
        report: { ran: true, skipped: null, unsupported, revised: Boolean(revisedReply) },
      };
    } catch (error) {
      steps.push({
        name: 'verify:info',
        ms: ms(started),
        ok: false,
        error: (error as Error).message,
      });
      degraded.push('verifier_failed');
      this.logger.warn(`Grounding verifier failed: ${(error as Error).message}`);
      return { decision, report: { ran: true, skipped: null, unsupported: [], revised: false } };
    }
  }

  private async route(
    input: OrchestratorInput,
    inquiry: Inquiry | null,
    budget: BudgetedRunner,
    steps: OrchestratorStep[],
  ): Promise<Route> {
    if (input.formSubmitted) {
      return { primary: 'booking', secondary: null, source: 'rules', reason: 'form_submitted' };
    }

    const ruled = routeTurn({
      message: input.message,
      stage: input.conversation.context?.stage ?? null,
      pendingFields: input.conversation.context?.pendingFields ?? null,
      hasOpenInquiry: Boolean(inquiry && OPEN_INQUIRY.has(inquiry.status)),
    });
    const { confident, ...route } = ruled;
    if (confident) return route;

    const started = performance.now();
    try {
      const prompt = buildClassifierPrompt({
        hotelName: input.hotel.name,
        message: input.message,
        history: historyMessages(input.history),
      });
      const result = await this.modelStep(
        'classify-message',
        'chain',
        { input: input.message },
        () =>
          completeStructured({
            model: budget,
            system: prompt.system,
            messages: prompt.messages,
            schema: classifierSchema,
            maxTokens: 80,
          }),
      );
      steps.push({
        name: 'router',
        ms: ms(started),
        ok: true,
        provider: result.completion.provider,
        model: result.completion.model,
        repaired: result.repaired,
      });
      return routeFromClassifier(result.value);
    } catch (error) {
      steps.push({ name: 'router', ms: ms(started), ok: false, error: (error as Error).message });
      this.logger.warn(`Router classifier failed, using rules: ${(error as Error).message}`);
      return { ...route, source: 'classifier_failed' };
    }
  }

  private async runSpecialist(
    agent: AgentId,
    context: SpecialistContext,
    budget: BudgetedRunner,
    steps: OrchestratorStep[],
    config: ResolvedAgentConfig,
  ): Promise<{
    decision: ReplyDecision & { inquiryAction?: 'update' | 'cancel' | null };
    completion: CompletionResult;
  }> {
    const specialist = SPECIALISTS[agent];
    const settings = config.specialists[agent];
    const prompt = specialist.build({ ...context, instructions: settings.instructions });
    const name = `${context.mode}:${agent}`;
    const started = performance.now();
    try {
      const result = await this.modelStep(
        `answer-${agent}`,
        'agent',
        { input: context.message, metadata: { mode: context.mode } },
        () =>
          completeStructured({
            model: budget,
            system: prompt.system,
            messages: prompt.messages,
            schema: specialist.schema,
            // One cache bucket per hotel, agent and mode: they share a prompt prefix.
            cacheKey: `${agent}:${context.mode}:${context.hotel.slug ?? context.hotel.name}`,
            maxTokens:
              context.mode === 'secondary' ? Math.min(300, settings.maxTokens) : settings.maxTokens,
          }),
      );
      steps.push({
        name,
        ms: ms(started),
        ok: true,
        provider: result.completion.provider,
        model: result.completion.model,
        repaired: result.repaired,
      });
      return { decision: result.value, completion: result.completion };
    } catch (error) {
      steps.push({ name, ms: ms(started), ok: false, error: (error as Error).message });
      throw error;
    }
  }

  private async currentInquiry(conversation: Conversation): Promise<Inquiry | null> {
    if (!this.bookings) return null;
    try {
      return await this.bookings.currentInquiry(conversation);
    } catch (error) {
      this.logger.warn(`Inquiry lookup failed for ${conversation.id}: ${(error as Error).message}`);
      return null;
    }
  }
}

/**
 * Pulls the booking agent's `inquiryAction` off the decision so only the
 * standard reply contract is stored. Only the booking agent, speaking as the
 * primary, may change an enquiry.
 */
function stripInquiryAction(
  decision: ReplyDecision & { inquiryAction?: 'update' | 'cancel' | null },
  route: Route,
  primary: { decision: ReplyDecision & { inquiryAction?: 'update' | 'cancel' | null } },
): { decision: ReplyDecision; inquiryAction: 'update' | 'cancel' | null } {
  const { inquiryAction: _dropped, ...rest } = decision;
  void _dropped;
  const action = route.primary === 'booking' ? (primary.decision.inquiryAction ?? null) : null;
  return { decision: rest, inquiryAction: action };
}

/**
 * A route naming a disabled specialist goes to Info instead. Two routes that
 * collapse onto the same agent become one.
 */
export function applyEnabledAgents(route: Route, config: ResolvedAgentConfig): Route {
  const primary = effectiveAgent(route.primary, config);
  const secondary = route.secondary ? effectiveAgent(route.secondary, config) : null;
  const changed = primary !== route.primary || secondary !== route.secondary;
  return {
    ...route,
    primary,
    secondary: secondary === primary ? null : secondary,
    reason: changed ? `${route.reason}; disabled agent remapped` : route.reason,
  };
}

/**
 * Enforces the money-amount rule on the final reply. A bad merged reply falls
 * back to the primary's text; a bad primary loses the offending sentences.
 */
export function applyFactCheck(
  merged: { decision: ReplyDecision; secondaryUsed: boolean },
  primary: ReplyDecision,
  input: Parameters<typeof checkFacts>[1],
): { decision: ReplyDecision; report: FactCheckReport } {
  let decision = merged.decision;
  let result = checkFacts(decision.reply, input);
  if (result.ok) return { decision, report: { ok: true, action: 'none', violations: [] } };

  const firstViolations = result.violations;
  if (merged.secondaryUsed) {
    decision = { ...decision, reply: primary.reply.trim() };
    result = checkFacts(decision.reply, input);
    if (result.ok) {
      return {
        decision,
        report: { ok: false, action: 'dropped_secondary', violations: firstViolations },
      };
    }
  }

  const stripped = stripSentences(decision.reply, result.violations);
  return {
    decision: {
      ...decision,
      reply: stripped || RATE_FALLBACK,
      needsHuman: true,
      handoffReason: decision.handoffReason ?? 'rate_mismatch',
      // Buttons may refer to the removed sentences; drop them with the text.
      options: stripped ? decision.options : [],
    },
    report: { ok: false, action: 'stripped', violations: firstViolations },
  };
}

/** The fixed answer to a blocked message: no route, no model, no quote. */
function guardedResult(
  input: OrchestratorInput,
  block: 'injection' | 'gibberish',
  flags: GuardFlag[],
  degraded: string[],
): OrchestratorResult {
  const reply = guardReply(block, input.hotel.name);
  return {
    decision: {
      reply,
      intent: block === 'injection' ? 'other' : 'smalltalk',
      confidence: 1,
      needsHuman: false,
      handoffReason: null,
      askedQuestion: null,
      booking: null,
      options: [],
    },
    inquiryAction: null,
    completion: { text: reply, provider: 'none', model: 'input-guard', latencyMs: 0, fallbacks: 0 },
    route: { primary: 'smalltalk', secondary: null, source: 'guard', reason: block },
    agents: [],
    steps: [],
    quote: null,
    degraded,
    modelCalls: 0,
    guard: { flags },
    verification: { ran: false, skipped: 'blocked', unsupported: [], revised: false },
    factCheck: { ok: true, action: 'none', violations: [] },
  };
}

function ms(started: number): number {
  return Math.round(performance.now() - started);
}
