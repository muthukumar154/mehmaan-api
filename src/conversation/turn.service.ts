import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Conversation, ConversationContext, Hotel, Prisma } from '../generated/prisma-mongo';
import { followUpRetrievalEnabled, retrievalQuery, type HistoryTurn } from '../knowledge/follow-up';
import { buildContext, RetrievalService } from '../knowledge/retrieval.service';
import {
  AnswerCacheService,
  answerFingerprint,
  canServeAnswer,
  canStoreAnswer,
  type CachedAnswer,
} from '../knowledge/answer-cache.service';
import { ModelService, type CompletionResult } from '../llm/model.service';
import { completeStructured } from '../llm/structured';
import { industryOf } from '../hotels/industry';
import { RetailTurnService } from '../retail/retail-turn.service';
import { RealtyTurnService } from '../realty/chat/realty-turn.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { buildReplyPrompt, type PromptTurn } from '../agent/prompt';
import {
  OrchestratorService,
  type OrchestratorResult,
} from '../agent/orchestrator/orchestrator.service';
import { replyDecisionSchema, type ReplyDecision } from '../agent/reply.schema';
import { BookingService, type BookingCapture } from '../booking/booking.service';
import { mergeBookingSlots, type BookingFormData } from '../booking/booking-form';
import { BookingLinkService } from '../booking/booking-link.service';
import { mergeStay, nightsBetween, todayIn, type StaySlots } from '../booking/stay';
import { toSlots } from '../booking/booking.service';
import { resolveAgentConfig } from '../agent/orchestrator/agent-config';
import { ReplyJudgeService } from '../agent/reply-judge.service';
import { traceIdentity } from '../observability/trace-identity';
import { maskNames, observe, score, startTrace, type Observation } from '../observability/tracing';
import { ContentService, type ContentAnswer } from '../content/content.service';
import { pickedRoom, roomChoices, roomsIntro } from '../booking/room-cards';
import { BookingStepService, type BookingStep } from '../booking/booking-step';

const EMPTY_FORM_SLOTS = {
  checkIn: null,
  checkOut: null,
  adults: null,
  children: null,
  rooms: null,
  roomType: null,
};
import type { ContentPayload } from '../channels/rich';

/**
 * One agent turn, independent of the channel that delivered it.
 *
 * Web chat and WhatsApp both land here: retrieve → prompt → model → sanitise →
 * persist → update context → handoff. The caller owns channel concerns
 * (identity, inbound persistence, idempotency, transport), so a new channel
 * cannot fork the agent behaviour.
 *
 * Hotels with `agent.orchestrator` on are answered by the router +
 * specialists (OrchestratorService). Any failure there reruns the turn on the
 * single prompt below and is reported as `orchestrator_fallback`.
 *
 * The inbound message must already be durable and appended to the conversation
 * before this runs; its id is passed so the prompt history excludes it.
 */

export interface TurnInput {
  hotel: Hotel;
  conversation: Conversation;
  text: string;
  inboundMessageId: string;
  locale?: string | null;
  /** Echoed onto the outbound message so web retries can replay the reply. */
  clientMessageId?: string | null;
  /** Channels with short messages (Instagram) ask the model to stay under this. */
  maxReplyChars?: number | null;
  /** True when the channel can render buttons, lists or CTA links. */
  supportsInteractive?: boolean;
  /** Stay details from a submitted booking form; these win over the model. */
  bookingForm?: BookingFormData | null;
  /** Shops: the customer sent a photo, post or voice message, maybe with a caption. */
  attachment?: boolean;
  /** Shops: reads the photo the customer sent, only if the shop looks at it. */
  photo?: (() => Promise<ImagePhoto | null>) | null;
  /** Shops on Instagram: the shop's post or reel the customer shared. */
  sharedPostId?: string | null;
  /** Real estate: a location pin the customer sent, to search near. */
  location?: { lat: number; lng: number; label: string | null } | null;
}

export interface RetrievedContext {
  contextText: string;
  chunks: Array<{ title: string; type: string }>;
  overrides: Array<{ id: string; title: string; body: string }>;
  matchedChunks: number;
  degraded: string[];
  retrieval: { followUp: boolean; reason: string | null; query: string };
}

export interface TurnResult {
  reply: string | null;
  decision: ReplyDecision | null;
  outboundMessageId: string | null;
  intent: string;
  confidence: number;
  needsHuman: boolean;
  sources: Array<{ title: string; type: string }>;
  degraded: string[];
  provider: string;
  model: string;
  /** True when the escalation is caused by a missing answer, not a complaint. */
  knowledgeGapWorthy: boolean;
  /** Set when this turn recorded or extended a stay enquiry. */
  inquiryId: string | null;
  timings: { retrievalMs: number; modelMs: number; totalMs: number };
  /** Catalogue cards, photo or PDF when the catalogue answered (additive). */
  content: ContentPayload | null;
  /** Server-made link button for this reply (the booking page), never model output. */
  link: { label: string; url: string } | null;
  /** Shops: the owner was asked to look, the assistant stays on. */
  ownerAttention?: boolean;
  /** Shops only: what Langfuse scores and the reply judge need. */
  retail?: {
    /** What a customer's photo came to; null when no photo was searched. */
    photoMatch: 'sure' | 'similar' | 'none' | 'failed' | null;
    /** The shop material behind a model-written reply; null for rule-made replies. */
    judgeContext: string | null;
  };
}

const KNOWLEDGE_CONFIDENCE_FLOOR = 0.5;

/** The booking form's link button; buttons hold 20 characters on Meta. */
export const BOOKING_FORM_CTA = 'Open booking form';

/** Per-hotel switch; a hotel without the setting keeps the single prompt. */
export function orchestrationEnabled(hotel: Pick<Hotel, 'agent'>): boolean {
  return hotel.agent?.orchestrator === true;
}

@Injectable()
export class ConversationTurnService {
  private readonly logger = new Logger(ConversationTurnService.name);

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly retrieval: RetrievalService,
    private readonly models: ModelService,
    private readonly bookings: BookingService,
    @Optional() private readonly orchestrator?: OrchestratorService,
    @Optional() private readonly content?: ContentService,
    @Optional() private readonly bookingSteps?: BookingStepService,
    @Optional() private readonly bookingLinks?: BookingLinkService,
    @Optional() private readonly answerCache?: AnswerCacheService,
    @Optional() private readonly judge?: ReplyJudgeService,
    @Optional() private readonly retail?: RetailTurnService,
    @Optional() private readonly realty?: RealtyTurnService,
  ) {}

  /**
   * Knowledge for one guest message. Follow-ups ("kitna hai?") are searched
   * with the earlier topic attached; everything else with the message as is.
   * Public so the replay tool (scripts/qa) runs the exact production path.
   */
  async retrieveContext(
    hotel: Pick<Hotel, 'id' | 'slug'>,
    text: string,
    history: HistoryTurn[],
    options: { followUp?: boolean; now?: Date } = {},
  ): Promise<RetrievedContext> {
    const useFollowUp = options.followUp ?? followUpRetrievalEnabled();
    const plan = useFollowUp
      ? retrievalQuery(text, history, options.now)
      : { query: text.trim(), followUp: false, reason: null };
    const empty: RetrievedContext = {
      contextText: '',
      chunks: [],
      overrides: [],
      matchedChunks: 0,
      degraded: [],
      retrieval: { followUp: plan.followUp, reason: plan.reason, query: plan.query },
    };
    try {
      const result = await this.retrieval.search(hotel.id, plan.query, { limit: 6 });
      const context = buildContext(result.chunks, result.overrides);
      return {
        ...empty,
        contextText: context.text,
        overrides: result.overrides,
        matchedChunks: result.chunks.length,
        degraded: [...result.degraded],
        chunks: dedupeSources(result.chunks),
      };
    } catch (error) {
      this.logger.warn(`Knowledge retrieval failed for ${hotel.slug}: ${(error as Error).message}`);
      return { ...empty, degraded: ['retrieval_unavailable'] };
    }
  }

  run(input: TurnInput): Promise<TurnResult> {
    const { hotel, conversation } = input;
    return startTrace(
      {
        name: 'answer-guest',
        input: input.text,
        metadata: { inboundMessageId: input.inboundMessageId },
        // On every step, so cost and speed can be filtered per hotel.
        shared: { hotel: hotel.slug, channel: conversation.channel },
        ...traceIdentity(hotel, conversation),
        tags: [conversation.channel, hotel.slug],
        names: [conversation.contact?.name, conversation.contact?.username],
      },
      (trace) => this.runFor(input, trace),
    );
  }

  /**
   * One flow per industry. Everything in `runTurn` is the hotel product, so a
   * shop must never fall through to it: a missing retail flow is an error.
   */
  private async runFor(input: TurnInput, trace: Observation): Promise<TurnResult> {
    if (industryOf(input.hotel) === 'hotel') return this.runTurn(input, trace);
    // Real estate has its own flow; a shop must never get it, nor the other way round.
    const flow = industryOf(input.hotel) === 'realty' ? this.realty : this.retail;
    if (!flow) throw new ServiceUnavailableException('The assistant is not available.');
    // A photo has no words: name it, so photo turns can be found in Langfuse.
    if (input.photo && !input.text.trim()) trace.update({ input: '[photo]' });
    if (input.location && !input.text.trim()) trace.update({ input: '[location]' });
    const result = await flow.run(input);
    trace.update({
      output: result.reply,
      metadata: {
        answeredBy: result.model,
        intent: result.intent,
        handoffReason: result.needsHuman ? (result.decision?.handoffReason ?? null) : null,
        ownerAttention: result.ownerAttention ?? false,
        degraded: result.degraded,
        outboundMessageId: result.outboundMessageId,
        cards: result.content?.cards?.length ?? 0,
        photoMatch: result.retail?.photoMatch ?? null,
      },
    });
    scoreShopTurn(trace.traceId, result);
    const context = result.retail?.judgeContext;
    if (context && result.reply) {
      const { conversation } = input;
      // Only replies the model wrote from the shop's own words; never throws,
      // and the customer does not wait for it.
      void this.judge?.grade({
        traceId: trace.traceId,
        sessionId: traceIdentity(input.hotel, conversation).sessionId,
        message: input.text,
        reply: result.reply,
        context,
        names: [conversation.contact?.name, conversation.contact?.username],
      });
    }
    return result;
  }

  private async runTurn(input: TurnInput, trace: Observation): Promise<TurnResult> {
    const started = performance.now();
    const { hotel, conversation } = input;

    const fresh = await this.conversations.findById(conversation.id);
    maskNames([fresh?.contact?.name, fresh?.contact?.username]);
    const history: PromptTurn[] = ((fresh?.messages ?? []) as unknown as PromptTurn[]).filter(
      (turn) => (turn as unknown as { id?: string }).id !== input.inboundMessageId,
    );

    // A submitted form is the stay the agents quote, even before it is saved.
    const knownStay: StaySlots | null = input.bookingForm
      ? {
          checkIn: input.bookingForm.checkIn,
          checkOut: input.bookingForm.checkOut,
          adults: input.bookingForm.adults,
          children: input.bookingForm.children,
          rooms: input.bookingForm.rooms,
        }
      : (fresh?.context?.stay ?? null);

    // Booking buttons (Book now, Confirm, Edit) are answered without a model.
    const step: BookingStep | null = input.bookingForm
      ? null
      : ((await this.bookingSteps?.answer({
          hotel,
          conversation: fresh ?? conversation,
          text: input.text,
        })) ?? null);
    const bookingAnswer = step && step.kind !== 'change_room' ? step : null;
    // "Change room" forgets the room for this turn too, so the agents offer rooms again.
    const base = fresh ?? conversation;
    const turnConversation: Conversation =
      step?.kind === 'change_room' && base.context
        ? { ...base, context: { ...base.context, selectedRoom: null } }
        : base;

    // The catalogue answers clear catalogue questions with no model call;
    // anything else continues to the agents unchanged.
    const catalogueAnswer: ContentAnswer | null =
      input.bookingForm || bookingAnswer
        ? null
        : ((await this.content?.answer({
            hotel,
            text: input.text,
            conversation: fresh ?? conversation,
          })) ?? null);

    const retrievalStarted = performance.now();
    const degraded: string[] = [];
    const retrieved: RetrievedContext =
      catalogueAnswer || bookingAnswer
        ? {
            contextText: '',
            chunks: [],
            overrides: [],
            matchedChunks: 0,
            degraded: [],
            retrieval: { followUp: false, reason: null, query: input.text.trim() },
          }
        : await this.retrieveContext(hotel, input.text, history);
    const { contextText, chunks, overrides, matchedChunks } = retrieved;
    degraded.push(...retrieved.degraded);
    const retrievalMs = Math.round(performance.now() - retrievalStarted);

    // A verified answer to the same plain question, under the same knowledge,
    // notices and settings, is sent again without the agents.
    const orchestrationOn = Boolean(this.orchestrator && orchestrationEnabled(hotel));
    const cacheCheck = {
      orchestrated: orchestrationOn,
      bookingForm: Boolean(input.bookingForm),
      bookingStep: Boolean(step),
      catalogueAnswer: Boolean(catalogueAnswer),
      followUp: retrieved.retrieval.followUp,
      bookingInProgress: Boolean(
        knownStay ||
        turnConversation.context?.selectedRoom ||
        turnConversation.context?.pendingFields?.length,
      ),
      handoff: turnConversation.context?.stage === 'handoff',
      question: input.text,
    };
    const cacheLanguage = (input.locale ?? 'en').trim().toLowerCase().slice(0, 10) || 'en';
    const fingerprint =
      this.answerCache?.enabled &&
      !degraded.includes('retrieval_unavailable') &&
      canServeAnswer(cacheCheck)
        ? answerFingerprint({
            kbVersion: hotel.kbVersion,
            overrides: overrides.map((override) => ({ id: override.id })),
            agentConfig: { agent: hotel.agent ?? null, settings: hotel.updatedAt },
            maxReplyChars: input.maxReplyChars,
            supportsInteractive: input.supportsInteractive,
          })
        : null;
    const cached: CachedAnswer | null =
      fingerprint && this.answerCache
        ? await this.cachedAnswer(this.answerCache, {
            hotelId: hotel.id,
            language: cacheLanguage,
            question: input.text,
            fingerprint,
          })
        : null;
    const cachedDecision = cached ? cachedReplyDecision(cached) : null;

    const modelStarted = performance.now();
    let completion: CompletionResult;
    let decision: ReplyDecision;
    let orchestrated: OrchestratorResult | null = null;

    if (catalogueAnswer || bookingAnswer || cachedDecision) {
      // Answered below without a model.
    } else if (this.orchestrator && orchestrationOn) {
      try {
        orchestrated = await this.orchestrator.run({
          hotel,
          conversation: turnConversation,
          history,
          message: input.text,
          context: contextText,
          locale: input.locale,
          maxReplyChars: input.maxReplyChars,
          supportsInteractive: input.supportsInteractive,
          stay: knownStay,
          formSubmitted: Boolean(input.bookingForm),
        });
        degraded.push(...orchestrated.degraded);

        // This message completed or changed the stay, but the quote ran on
        // the stay from before it: no live rooms, or rooms for the old dates.
        // Run once more with the new stay so this reply shows the right rooms
        // (one extra model call, only on such a turn). If that fails, keep the
        // first reply without its quote: old-date rooms must not be shown.
        const completed = completedStay(knownStay, orchestrated, hotel);
        if (completed) {
          try {
            const again = await this.orchestrator.run({
              hotel,
              conversation: turnConversation,
              history,
              message: input.text,
              context: contextText,
              locale: input.locale,
              maxReplyChars: input.maxReplyChars,
              supportsInteractive: input.supportsInteractive,
              stay: completed,
              formSubmitted: Boolean(input.bookingForm),
            });
            orchestrated = again;
            degraded.push(...again.degraded.filter((item) => !degraded.includes(item)));
          } catch (error) {
            degraded.push('requote_failed');
            orchestrated = { ...orchestrated, quote: null };
            this.logger.warn(`Re-quote failed for ${hotel.slug}: ${(error as Error).message}`);
          }
        }
      } catch (error) {
        degraded.push('orchestrator_fallback');
        this.logger.warn(
          `Orchestrator failed for ${hotel.slug}, using the single prompt: ${(error as Error).message}`,
        );
      }
    }

    try {
      if (catalogueAnswer) {
        completion = {
          text: catalogueAnswer.decision.reply,
          provider: 'none',
          model: 'content-catalogue',
          latencyMs: 0,
          fallbacks: 0,
        };
        decision = catalogueAnswer.decision;
      } else if (bookingAnswer) {
        completion = {
          text: bookingAnswer.decision.reply,
          provider: 'none',
          model: 'booking-step',
          latencyMs: 0,
          fallbacks: 0,
        };
        decision = bookingAnswer.decision;
      } else if (cachedDecision) {
        completion = {
          text: cachedDecision.reply,
          provider: 'none',
          model: 'answer-cache',
          latencyMs: 0,
          fallbacks: 0,
        };
        decision = cachedDecision;
      } else if (orchestrated) {
        completion = orchestrated.completion;
        decision = orchestrated.decision;
      } else {
        const prompt = buildReplyPrompt({
          hotel,
          context: contextText,
          history,
          message: input.text,
          locale: input.locale,
          maxReplyChars: input.maxReplyChars,
          supportsInteractive: input.supportsInteractive,
          stay: knownStay,
        });
        const structured = await observe(
          'answer-single-prompt',
          'agent',
          { input: input.text },
          async (span) => {
            const result = await completeStructured({
              model: this.models,
              system: prompt.system,
              messages: prompt.messages,
              schema: replyDecisionSchema,
              maxTokens: 700,
            });
            span.update({ output: result.value, metadata: { repaired: result.repaired } });
            return result;
          },
        );
        completion = structured.completion;
        decision = structured.value;
      }
    } catch (error) {
      this.logger.error(
        `Reply model failed for ${hotel.slug}: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new ServiceUnavailableException('The assistant is temporarily unavailable.');
    }
    const modelMs = Math.round(performance.now() - modelStarted);

    const reply = sanitizeReply(decision.reply);
    let safeReply = reply || 'I will confirm this with the hotel team and get back to you.';

    // Record the stay before the reply is stored, so the outbound payload can
    // carry the inquiry id. A booking failure must never cost the guest their
    // answer, so it is logged and the turn continues.
    // A submitted form is the guest's own input: its slots override anything
    // the model inferred from the surrounding chat.
    const merged = mergeBookingSlots(
      guestNamedRoom(decision.booking ?? null, input.text, Boolean(input.bookingForm)),
      input.bookingForm ?? null,
    );
    // A room-card tap names the room exactly; don't rely on the model to copy it.
    const tapped = pickedRoom(input.text);
    const slots =
      tapped && !merged?.roomType ? { ...(merged ?? EMPTY_FORM_SLOTS), roomType: tapped } : merged;

    let capture: BookingCapture | null = null;
    let cancelledInquiryId: string | null = null;
    try {
      if (orchestrated?.inquiryAction === 'cancel') {
        // The guest asked to cancel: close their enquiry instead of extending it.
        const cancelled = await this.bookings.cancel(fresh ?? conversation);
        cancelledInquiryId = cancelled?.id ?? null;
      } else {
        capture = await this.bookings.capture({
          hotel,
          conversation: fresh ?? conversation,
          slots,
          intent: decision.intent,
          today: todayIn(hotel.timezone),
        });
      }
    } catch (error) {
      this.logger.warn(
        `Inquiry capture failed for conversation ${conversation.id}: ${(error as Error).message}`,
      );
    }

    // A live quote shown to the guest is recorded on their enquiry for staff.
    const shownQuote =
      orchestrated?.quote ?? (bookingAnswer?.kind === 'summary' ? bookingAnswer.quote : null);
    // The quote's room goes on the enquiry only when the guest chose it (or it
    // is the only one): the cheapest of several is not the guest's pick.
    if (shownQuote && capture && (shownQuote.roomChosen || shownQuote.options.length <= 1)) {
      try {
        await this.bookings.recordQuote(capture.inquiryId, shownQuote.quote);
      } catch (error) {
        this.logger.warn(
          `Quote record failed for inquiry ${capture.inquiryId}: ${(error as Error).message}`,
        );
      }
    }

    // Several rooms available and none picked yet: offer them as choices
    // (cards where the channel can show them, buttons or a list otherwise).
    const showCards =
      shownQuote && !catalogueAnswer && !bookingAnswer && !decision.needsHuman ? shownQuote : null;
    // The cards list every room and price: keep the text above them to one line.
    const cardStay = capture?.stay ?? fresh?.context?.stay ?? null;
    if (showCards && roomChoices(showCards, safeReply)) {
      safeReply = roomsIntro(safeReply, showCards, cardStay);
    }
    const rooms = showCards ? roomChoices(showCards, safeReply, nightsBetween(cardStay)) : null;
    if (rooms) {
      decision = { ...decision, options: rooms.options };
    } else if (
      shownQuote?.quote.roomName &&
      !bookingAnswer &&
      !decision.needsHuman &&
      capture?.stay.checkIn &&
      capture.stay.checkOut &&
      capture.stay.adults
    ) {
      // One room on offer (or already chosen) and dates + guests known: Book now
      // (rooms default to 1, as in the quote).
      decision = {
        ...decision,
        options: [
          { title: 'Book now', value: `Book the ${shownQuote.quote.roomName}`, description: null },
          ...decision.options,
        ].slice(0, 10),
      };
    }
    const replyContent = catalogueAnswer?.content ?? rooms?.content ?? null;

    // The model asked to offer the booking form: the server makes the link
    // (the model never writes a URL). Only on channels that show link buttons,
    // and never when the stay is already complete.
    const formLink =
      decision.bookingForm &&
      input.supportsInteractive &&
      !input.bookingForm &&
      !bookingAnswer &&
      !decision.needsHuman &&
      (!capture || capture.missing.length > 0)
        ? await this.bookingFormLink(fresh ?? conversation)
        : null;

    if (
      fingerprint &&
      orchestrated &&
      this.answerCache &&
      canStoreAnswer({
        ...cacheCheck,
        route: orchestrated.route,
        verification: orchestrated.verification,
        degraded,
        needsHuman: decision.needsHuman,
        inquiryAction: orchestrated.inquiryAction ?? null,
        quoteShown: Boolean(shownQuote),
        bookingCaptured: Boolean(capture),
        formLink: Boolean(formLink),
        matchedChunks,
        guardFlags: orchestrated.guard.flags,
      })
    ) {
      // Never throws, and the guest does not wait for it.
      void this.answerCache.store({
        hotelId: hotel.id,
        language: cacheLanguage,
        question: input.text,
        fingerprint,
        answer: safeReply,
        decision: { ...decision, reply: safeReply },
      });
    }

    const outboundId = randomUUID().replace(/-/g, '');
    const createdAt = new Date();

    const payload: Prisma.InputJsonValue = {
      intent: decision.intent,
      confidence: decision.confidence,
      needsHuman: decision.needsHuman,
      handoffReason: decision.handoffReason ?? null,
      askedQuestion: decision.askedQuestion ?? null,
      provider: completion.provider,
      model: completion.model,
      degraded,
      // Lets later scores (staff corrections) find this turn in Langfuse.
      ...(trace.traceId ? { traceId: trace.traceId } : {}),
      sources: chunks,
      overrides: overrides.map((override) => override.id),
      inquiry: capture
        ? {
            id: capture.inquiryId,
            status: capture.status,
            missing: capture.missing,
            stay: { ...capture.stay },
            room: capture.roomName,
            created: capture.created,
          }
        : null,
      // The send job reads these back to plan an interactive message. They are
      // only proposals; validation happens on the channel's limits.
      options: decision.options as unknown as Prisma.InputJsonValue,
      cta: (formLink
        ? { label: BOOKING_FORM_CTA, url: formLink }
        : (decision.cta ?? null)) as Prisma.InputJsonValue,
      ...(formLink ? { bookingForm: true, trustedLinks: [formLink] } : {}),
      // How the knowledge base was searched (additive). The query is kept only
      // when it differs from the guest's message.
      retrieval: {
        followUp: retrieved.retrieval.followUp,
        reason: retrieved.retrieval.reason,
        ...(retrieved.retrieval.followUp ? { query: retrieved.retrieval.query } : {}),
      },
      // Catalogue answer (additive): what the send job renders as cards, a
      // photo or a PDF on channels that can show them.
      ...(catalogueAnswer
        ? {
            content: catalogueAnswer.content as unknown as Prisma.InputJsonValue,
            route: {
              primary: 'content',
              secondary: null,
              source: 'content',
              reason: catalogueAnswer.match.kind,
            },
            modelCalls: 0,
          }
        : {}),
      ...(rooms ? { content: rooms.content as unknown as Prisma.InputJsonValue } : {}),
      // Booking buttons answered without a model (additive).
      ...(bookingAnswer
        ? {
            route: {
              primary: 'booking',
              secondary: null,
              source: 'booking-step',
              reason: bookingAnswer.kind,
            },
            modelCalls: 0,
            ...(bookingAnswer.kind === 'summary'
              ? { bookingSummary: { ...bookingAnswer.summary } as unknown as Prisma.InputJsonValue }
              : {}),
            // Server-made links the send job may use as a link button (never model output).
            ...(bookingAnswer.kind === 'confirm' && bookingAnswer.summary.bookingUrl
              ? { trustedLinks: [bookingAnswer.summary.bookingUrl] }
              : {}),
          }
        : {}),
      // Served from the answer cache (additive): no agent ran.
      ...(cached && cachedDecision
        ? {
            route: {
              primary: 'info',
              secondary: null,
              source: 'answer-cache',
              reason: cached.match,
            },
            cacheHit: cached.match,
            cacheSimilarity: Number(cached.similarity.toFixed(4)),
            modelCalls: 0,
          }
        : {}),
      // Orchestrator trace (additive; absent on the single-prompt path).
      ...(orchestrated
        ? {
            route: { ...orchestrated.route },
            agents: orchestrated.agents,
            steps: orchestrated.steps.map((step) => ({ ...step })),
            modelCalls: orchestrated.modelCalls,
            inquiryAction: orchestrated.inquiryAction,
            cancelledInquiryId,
            guard: { flags: [...orchestrated.guard.flags] },
            verification: {
              ...orchestrated.verification,
              unsupported: [...orchestrated.verification.unsupported],
            },
            factCheck: {
              ...orchestrated.factCheck,
              violations: [...orchestrated.factCheck.violations],
            },
            quote: shownQuote
              ? {
                  provider: shownQuote.quote.provider,
                  quoteId: shownQuote.quote.quoteId,
                  room: shownQuote.quote.roomName,
                  nightlyRate: shownQuote.quote.nightlyRate,
                  currency: shownQuote.quote.currency,
                  rateShown: shownQuote.showRate,
                  options: shownQuote.options.map((option) => ({
                    room: option.roomName,
                    nightlyRate: option.nightlyRate,
                    currency: option.currency,
                  })),
                  roomChosen: shownQuote.roomChosen,
                }
              : null,
          }
        : {}),
    };

    await this.messages.create({
      id: outboundId,
      hotelId: hotel.id,
      conversationId: conversation.id,
      direction: 'outbound',
      role: 'agent',
      type: 'text',
      text: safeReply,
      clientMessageId: input.clientMessageId ?? null,
      payload,
      createdAt,
    });

    await this.conversations.appendTurn(conversation.id, {
      id: outboundId,
      direction: 'outbound',
      role: 'agent',
      type: 'text',
      text: safeReply,
      payload,
      createdAt,
    });

    await this.updateContext(
      conversation.id,
      turnConversation.context ?? null,
      decision,
      degraded,
      capture,
      cancelledInquiryId !== null,
    );

    if (decision.needsHuman) {
      await this.conversations.setHandoff(conversation.id, {
        reason: decision.handoffReason ?? 'model_requested',
      });
      await this.conversations.setBotPaused(conversation.id, true);
    }

    const result: TurnResult = {
      reply: safeReply,
      decision,
      outboundMessageId: outboundId,
      intent: decision.intent,
      confidence: decision.confidence,
      needsHuman: decision.needsHuman,
      sources: chunks,
      degraded,
      provider: completion.provider,
      model: completion.model,
      // The knowledge gap is a business signal, not part of the reply: it is
      // recorded only when the assistant escalated because it did not know.
      knowledgeGapWorthy: isKnowledgeGap(
        decision,
        matchedChunks,
        resolveAgentConfig(hotel).confidenceFloor,
      ),
      inquiryId: capture?.inquiryId ?? null,
      content: replyContent,
      link:
        bookingAnswer?.kind === 'confirm' && bookingAnswer.decision.cta
          ? { ...bookingAnswer.decision.cta }
          : null,
      timings: {
        retrievalMs,
        modelMs,
        totalMs: Math.round(performance.now() - started),
      },
    };

    trace.update({
      output: safeReply,
      metadata: {
        // A model name, or what answered without one (answer-cache, booking-step…).
        answeredBy: orchestrated
          ? 'orchestrator'
          : completion.provider === 'none'
            ? completion.model
            : 'single-prompt',
        route: orchestrated?.route ?? null,
        intent: decision.intent,
        handoffReason: decision.needsHuman ? (decision.handoffReason ?? null) : null,
        followUp: retrieved.retrieval.followUp,
        degraded,
        outboundMessageId: outboundId,
        inquiryId: result.inquiryId,
      },
    });
    scoreTurn(trace.traceId, result, orchestrated);

    // Only plain knowledge answers: live prices and booking details are not in
    // the material the judge compares with, so it would call them ungrounded.
    const knowledgeAnswer = orchestrated
      ? orchestrated.agents.length === 1 && orchestrated.agents[0] === 'info'
      : true;
    if (
      knowledgeAnswer &&
      (completion.provider === 'openai' || completion.provider === 'gemini') &&
      !shownQuote &&
      !capture &&
      !input.bookingForm
    ) {
      // Never throws, and the guest does not wait for it.
      void this.judge?.grade({
        traceId: trace.traceId,
        sessionId: traceIdentity(hotel, conversation).sessionId,
        message: input.text,
        reply: safeReply,
        context: contextText,
        names: [
          conversation.contact?.name,
          conversation.contact?.username,
          fresh?.contact?.name,
          fresh?.contact?.username,
        ],
      });
    }

    return result;
  }

  private cachedAnswer(
    cache: AnswerCacheService,
    input: Parameters<AnswerCacheService['lookup']>[0],
  ): Promise<CachedAnswer | null> {
    return observe('check-answer-cache', 'span', { input: input.question }, async (span) => {
      const cached = await cache.lookup(input);
      span.update({
        output: cached
          ? { hit: true, match: cached.match, similarity: cached.similarity, answer: cached.answer }
          : { hit: false },
      });
      return cached;
    });
  }

  /** Never throws: without a link the reply still goes out, as plain text. */
  private async bookingFormLink(conversation: Conversation): Promise<string | null> {
    if (!this.bookingLinks) return null;
    try {
      return await this.bookingLinks.create(conversation);
    } catch (error) {
      this.logger.warn(
        `Booking form link failed for ${conversation.id}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Conversation context holds the intent and stage the admin UI reads. The
   * composite has no partial update, so it is written whole.
   */
  private async updateContext(
    conversationId: string,
    previous: ConversationContext | null,
    decision: ReplyDecision,
    degraded: string[],
    capture: BookingCapture | null,
    cancelled = false,
  ): Promise<void> {
    try {
      // A cancelled enquiry leaves nothing pending, so the next message is not
      // routed back into booking.
      const pendingFields = cancelled
        ? []
        : capture
          ? capture.missing
          : (previous?.pendingFields ??
            (degraded.includes('retrieval_unavailable') ? ['knowledge_check'] : []));

      await this.conversations.update(conversationId, {
        context: {
          intent: decision.intent,
          stage: decision.needsHuman ? 'handoff' : capture ? 'booking' : 'discovery',
          pendingFields,
          selectedRoom: cancelled ? null : (capture?.roomName ?? previous?.selectedRoom ?? null),
          stay: cancelled ? null : (capture?.stay ?? previous?.stay ?? null),
          lastAskedAt: decision.askedQuestion ? new Date() : null,
        },
      });
    } catch (error) {
      // Context is a UI hint, not the source of truth for the reply.
      this.logger.warn(
        `Conversation context update failed for ${conversationId}: ${(error as Error).message}`,
      );
    }
  }
}

/**
 * A shop turn's signals, as Langfuse scores: the same names as a hotel turn's
 * where they mean the same, plus the owner note and what a photo came to.
 */
function scoreShopTurn(traceId: string | null, result: TurnResult): void {
  const add = (name: string, value: number | boolean | string) => score({ traceId, name, value });
  add('handoff', result.needsHuman);
  add('knowledge_gap', result.knowledgeGapWorthy);
  add('fallback', result.degraded.length > 0);
  add('owner_attention', result.ownerAttention === true);
  if (result.retail?.photoMatch) add('photo_match', result.retail.photoMatch);
}

/** Quality signals the turn already computed, as Langfuse scores. */
function scoreTurn(
  traceId: string | null,
  result: TurnResult,
  orchestrated: OrchestratorResult | null,
): void {
  const add = (name: string, value: number | boolean, comment?: string | null) =>
    score({ traceId, name, value, comment });

  add('handoff', result.needsHuman);
  add('knowledge_gap', result.knowledgeGapWorthy);
  add('fallback', result.degraded.includes('orchestrator_fallback'));
  // Replies made without a model carry a fixed confidence, not a judgement.
  if (result.provider !== 'none') add('confidence', result.confidence);
  if (!orchestrated) return;
  if (orchestrated.verification.ran) {
    add('unsupported_claims', orchestrated.verification.unsupported.length);
  }
  add('price_violation', !orchestrated.factCheck.ok);
}

/**
 * An escalation is worth queueing when the corpus did not answer the question:
 * either nothing matched, or the model was unsure even with context.
 */
function isKnowledgeGap(
  decision: ReplyDecision,
  matchedChunks: number,
  floor: number = KNOWLEDGE_CONFIDENCE_FLOOR,
): boolean {
  if (!decision.needsHuman) return false;
  if (matchedChunks === 0) return true;
  return decision.confidence < floor;
}

/** Strips formatting the contract forbids, before anything reaches the guest. */
export function sanitizeReply(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1_200);
}

function dedupeSources(
  chunks: Array<{ sourceTitle: string; sourceType: string }>,
): Array<{ title: string; type: string }> {
  const seen = new Map<string, { title: string; type: string }>();
  for (const chunk of chunks) {
    if (!seen.has(chunk.sourceTitle)) {
      seen.set(chunk.sourceTitle, { title: chunk.sourceTitle, type: chunk.sourceType });
    }
  }
  return [...seen.values()];
}

/**
 * The model sometimes copies a room name from earlier replies into
 * "booking.roomType". Only the guest picks a room: keep it when their own
 * message names it, or a distinctive word of it ("Deluxe" for "Deluxe Room").
 * A card tap is handled separately; a submitted form is the guest's own input.
 */
const GENERIC_ROOM_WORDS = new Set(['room', 'rooms', 'the', 'with', 'and', 'a', 'an', 'of']);

function guestNamedRoom(
  booking: ReplyDecision['booking'],
  text: string,
  fromForm: boolean,
): ReplyDecision['booking'] {
  const room = booking?.roomType?.trim();
  if (!booking || !room || fromForm) return booking;
  const said = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const words = (room.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (word) => !GENERIC_ROOM_WORDS.has(word),
  );
  return words.some((word) => said.has(word)) ? booking : { ...booking, roomType: null };
}

/**
 * The stay this message completes or changes ("3 adults, 20 to 25 Dec",
 * "actually 10 to 12 Jan"). The first run quoted the stay from before the
 * message, so its rooms were missing or for the old dates. Null when the
 * message left the stay as it was, or the stay is still incomplete.
 */
function completedStay(
  before: StaySlots | null,
  run: OrchestratorResult,
  hotel: Hotel,
): StaySlots | null {
  if (hotel.provider.type === 'none' || !run.agents.includes('booking')) return null;
  const { stay } = mergeStay(
    toSlots(before),
    run.decision.booking ?? null,
    todayIn(hotel.timezone),
  );
  if (!stay.checkIn || !stay.checkOut || !stay.adults) return null;
  const old = toSlots(before);
  const same =
    old.checkIn === stay.checkIn &&
    old.checkOut === stay.checkOut &&
    old.adults === stay.adults &&
    (old.children ?? null) === (stay.children ?? null) &&
    (old.rooms ?? 1) === (stay.rooms ?? 1);
  return same ? null : stay;
}

/** A stored decision, re-validated: a row that no longer parses is a miss. */
function cachedReplyDecision(cached: CachedAnswer): ReplyDecision | null {
  const parsed = replyDecisionSchema.safeParse(
    cached.decision ?? { reply: cached.answer, intent: 'other', confidence: 0.8 },
  );
  if (!parsed.success || parsed.data.needsHuman) return null;
  return { ...parsed.data, reply: cached.answer };
}
