import { performance } from 'node:perf_hooks';
import { resolveAgentConfig } from '../../src/agent/orchestrator/agent-config';
import type { OrchestratorService } from '../../src/agent/orchestrator/orchestrator.service';
import { buildReplyPrompt } from '../../src/agent/prompt';
import { replyDecisionSchema } from '../../src/agent/reply.schema';
import type { ConversationTurnService } from '../../src/conversation/turn.service';
import type { Conversation, Hotel } from '../../src/generated/prisma-mongo';
import type { CompletionRequest, CompletionResult } from '../../src/llm/model.service';
import { completeStructured, type ModelRunner } from '../../src/llm/structured';
import type { QaCase } from './cases';
import { buildJudgePrompt, judgeSchema, type JudgeVerdict } from '../../src/agent/judge';

/**
 * Replays exported cases through the production code paths without writing
 * anything: retrieval (with follow-up handling on or off), then the single
 * prompt or the orchestrator, then an optional LLM grade. Nothing is stored
 * and nothing is sent. The orchestrator runs without the booking service and
 * live quotes, so no enquiry is touched and no booking system is called.
 */

export type ReplayMode = 'legacy' | 'orchestrator';

export interface Variant {
  mode: ReplayMode;
  followUp: boolean;
}

export interface ReplayDeps {
  turns: Pick<ConversationTurnService, 'retrieveContext'>;
  orchestrator: Pick<OrchestratorService, 'run'>;
  model: ModelRunner;
  hotel: Hotel;
}

export interface ReplayResult {
  caseId: string;
  variant: string;
  tags: string[];
  message: string;
  staffReply: string | null;
  botReply: string;
  reply: string;
  needsHuman: boolean;
  sources: string[];
  followUp: boolean;
  modelCalls: number;
  unsupported: number;
  factCheck: string | null;
  latencyMs: number;
  error: string | null;
  judge: JudgeVerdict | null;
}

export interface VariantSummary {
  variant: string;
  cases: number;
  errors: number;
  answeredPct: number;
  correctPct: number | null;
  groundedPct: number | null;
  helpfulAvg: number | null;
  callsAvg: number;
  latencyP50: number;
  latencyP95: number;
}

export interface ReplayReport {
  hotelSlug: string;
  createdAt: string;
  variants: VariantSummary[];
  byTag: Array<{
    tag: string;
    variant: string;
    cases: number;
    answeredPct: number;
    helpfulAvg: number | null;
  }>;
  worst: ReplayResult[];
  results: ReplayResult[];
}

export function variantName(variant: Variant): string {
  return `${variant.mode} · follow-up ${variant.followUp ? 'on' : 'off'}`;
}

/** Upper bound of model calls, for the cost guard. */
export function estimateCalls(
  cases: number,
  variants: Variant[],
  hotel: Hotel,
  judge: boolean,
): number {
  const budget = resolveAgentConfig(hotel).maxModelCalls;
  const perCase = variants.reduce(
    (sum, variant) => sum + (variant.mode === 'legacy' ? 1 : budget) + (judge ? 1 : 0),
    0,
  );
  return cases * perCase;
}

export async function replayCase(
  item: QaCase,
  variant: Variant,
  deps: ReplayDeps,
  options: { judge: boolean },
): Promise<ReplayResult> {
  // Follow-up windows are measured from when the guest wrote, not from today.
  const now = new Date(item.createdAt);
  const base: ReplayResult = {
    caseId: item.id,
    variant: variantName(variant),
    tags: item.tags,
    message: item.message,
    staffReply: item.staffReply,
    botReply: item.botReply,
    reply: '',
    needsHuman: true,
    sources: [],
    followUp: false,
    modelCalls: 0,
    unsupported: 0,
    factCheck: null,
    latencyMs: 0,
    error: null,
    judge: null,
  };

  const started = performance.now();
  let contextText = '';
  try {
    const retrieved = await deps.turns.retrieveContext(deps.hotel, item.message, item.history, {
      followUp: variant.followUp,
      now,
    });
    contextText = retrieved.contextText;
    base.sources = retrieved.chunks.map((chunk) => chunk.title);
    base.followUp = retrieved.retrieval.followUp;

    if (variant.mode === 'legacy') {
      let calls = 0;
      const counted: ModelRunner = {
        complete: (request: CompletionRequest): Promise<CompletionResult> => {
          calls += 1;
          return deps.model.complete(request);
        },
      };
      const prompt = buildReplyPrompt({
        hotel: deps.hotel,
        context: contextText,
        history: item.history,
        message: item.message,
        supportsInteractive: item.channel !== 'unknown',
        now,
      });
      const structured = await completeStructured({
        model: counted,
        system: prompt.system,
        messages: prompt.messages,
        schema: replyDecisionSchema,
        maxTokens: 700,
      });
      base.reply = structured.value.reply;
      base.needsHuman = structured.value.needsHuman;
      base.modelCalls = calls;
    } else {
      const result = await deps.orchestrator.run(
        {
          hotel: { ...deps.hotel, agent: { ...deps.hotel.agent, orchestrator: true } } as Hotel,
          conversation: syntheticConversation(item),
          history: item.history,
          message: item.message,
          context: contextText,
          supportsInteractive: item.channel !== 'unknown',
          stay: null,
          now,
        },
        deps.model,
      );
      base.reply = result.decision.reply;
      base.needsHuman = result.decision.needsHuman;
      base.modelCalls = result.modelCalls;
      base.unsupported = result.verification.unsupported.length;
      base.factCheck = result.factCheck.action;
    }
  } catch (error) {
    base.error = (error as Error).message;
  }
  base.latencyMs = Math.round(performance.now() - started);

  if (options.judge && base.reply) {
    try {
      const prompt = buildJudgePrompt({
        message: item.message,
        reply: base.reply,
        context: contextText,
        staffReply: item.staffReply,
      });
      const verdict = await completeStructured({
        model: deps.model,
        system: prompt.system,
        messages: prompt.messages,
        schema: judgeSchema,
        maxTokens: 200,
        temperature: 0,
      });
      base.judge = verdict.value;
    } catch {
      base.judge = null;
    }
  }
  return base;
}

export async function replayAll(
  cases: QaCase[],
  variants: Variant[],
  deps: ReplayDeps,
  options: { judge: boolean; onProgress?: (done: number, total: number) => void },
): Promise<ReplayResult[]> {
  const results: ReplayResult[] = [];
  const total = cases.length * variants.length;
  for (const item of cases) {
    for (const variant of variants) {
      results.push(await replayCase(item, variant, deps, options));
      options.onProgress?.(results.length, total);
    }
  }
  return results;
}

export function summarize(hotelSlug: string, results: ReplayResult[]): ReplayReport {
  const variants = [...new Set(results.map((result) => result.variant))];
  const summaries = variants.map((variant) =>
    summarizeGroup(
      variant,
      results.filter((r) => r.variant === variant),
    ),
  );

  const tags = [...new Set(results.flatMap((result) => result.tags))].sort();
  const byTag = tags.flatMap((tag) =>
    variants.map((variant) => {
      const group = results.filter((r) => r.variant === variant && r.tags.includes(tag));
      const summary = summarizeGroup(variant, group);
      return {
        tag,
        variant,
        cases: group.length,
        answeredPct: summary.answeredPct,
        helpfulAvg: summary.helpfulAvg,
      };
    }),
  );

  // Worst first: errors, then low grades, then handoffs where staff knew the answer.
  const worst = [...results]
    .sort((a, b) => badness(b) - badness(a))
    .filter((result) => badness(result) > 0)
    .slice(0, 10);

  return {
    hotelSlug,
    createdAt: new Date().toISOString(),
    variants: summaries,
    byTag,
    worst,
    results,
  };
}

export function renderMarkdown(report: ReplayReport): string {
  const pct = (value: number | null) => (value === null ? '–' : `${value.toFixed(0)}%`);
  const avg = (value: number | null) => (value === null ? '–' : value.toFixed(2));
  const lines = [
    `# Replay report: ${report.hotelSlug}`,
    '',
    `Generated ${report.createdAt}. ${report.results.length} replies.`,
    '',
    '| Variant | Cases | Answered | Correct vs staff | Grounded | Helpful (1–5) | Calls | p50 ms | p95 ms | Errors |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...report.variants.map(
      (v) =>
        `| ${v.variant} | ${v.cases} | ${pct(v.answeredPct)} | ${pct(v.correctPct)} | ${pct(v.groundedPct)} | ${avg(v.helpfulAvg)} | ${v.callsAvg.toFixed(2)} | ${v.latencyP50} | ${v.latencyP95} | ${v.errors} |`,
    ),
    '',
    '## By tag',
    '',
    '| Tag | Variant | Cases | Answered | Helpful |',
    '|---|---|---|---|---|',
    ...report.byTag.map(
      (row) =>
        `| ${row.tag} | ${row.variant} | ${row.cases} | ${pct(row.answeredPct)} | ${avg(row.helpfulAvg)} |`,
    ),
    '',
    '## Worst replies',
    '',
    ...report.worst.flatMap((result) => [
      `### ${result.variant} · ${result.tags.join(', ') || 'untagged'}`,
      '',
      `- **Guest:** ${oneLine(result.message)}`,
      `- **Then (bot):** ${oneLine(result.botReply)}`,
      `- **Now:** ${result.error ? `ERROR ${result.error}` : oneLine(result.reply)}${result.needsHuman ? ' _(handoff)_' : ''}`,
      `- **Staff:** ${result.staffReply ? oneLine(result.staffReply) : '–'}`,
      `- **Sources:** ${result.sources.join(', ') || 'none'}${result.followUp ? ' (follow-up search)' : ''}`,
      ...(result.judge
        ? [
            `- **Grade:** helpful ${result.judge.helpful}, grounded ${result.judge.grounded}, correct ${result.judge.correct ?? '–'}. ${result.judge.note ?? ''}`,
          ]
        : []),
      '',
    ]),
  ];
  return lines.join('\n');
}

function summarizeGroup(variant: string, group: ReplayResult[]): VariantSummary {
  const ok = group.filter((result) => !result.error);
  const judged = ok.filter((result) => result.judge);
  const correct = judged.filter((result) => result.judge?.correct !== null);
  const latencies = ok.map((result) => result.latencyMs).sort((a, b) => a - b);
  const share = (part: number, whole: number) => (whole ? (part / whole) * 100 : 0);
  return {
    variant,
    cases: group.length,
    errors: group.length - ok.length,
    answeredPct: share(ok.filter((result) => !result.needsHuman).length, ok.length),
    correctPct: correct.length
      ? share(correct.filter((r) => r.judge?.correct === 1).length, correct.length)
      : null,
    groundedPct: judged.length
      ? share(judged.filter((r) => r.judge?.grounded === 1).length, judged.length)
      : null,
    helpfulAvg: judged.length
      ? judged.reduce((sum, r) => sum + (r.judge?.helpful ?? 0), 0) / judged.length
      : null,
    callsAvg: ok.length ? ok.reduce((sum, r) => sum + r.modelCalls, 0) / ok.length : 0,
    latencyP50: percentile(latencies, 0.5),
    latencyP95: percentile(latencies, 0.95),
  };
}

function badness(result: ReplayResult): number {
  if (result.error) return 10;
  let score = 0;
  if (result.judge)
    score +=
      5 -
      result.judge.helpful +
      (result.judge.grounded ? 0 : 2) +
      (result.judge.correct === 0 ? 2 : 0);
  if (result.needsHuman && result.staffReply) score += 1;
  return score;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Enough of a conversation for the orchestrator: no enquiry, no context. */
function syntheticConversation(item: QaCase): Conversation {
  return {
    id: `qa-${item.id}`,
    channel: item.channel,
    context: null,
    contact: { phone: null, name: null, locale: null, username: null },
    inquiryId: null,
    messages: [],
  } as unknown as Conversation;
}
