import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Conversation, ConversationContext, Hotel, Prisma } from '../generated/prisma-mongo';
import { buildContext, RetrievalService } from '../knowledge/retrieval.service';
import { ModelService } from '../llm/model.service';
import { completeStructured } from '../llm/structured';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { buildReplyPrompt, type PromptTurn } from '../agent/prompt';
import { replyDecisionSchema, type ReplyDecision } from '../agent/reply.schema';

/**
 * One agent turn, independent of the channel that delivered it.
 *
 * Web chat and WhatsApp both land here: retrieve → prompt → model → sanitise →
 * persist → update context → handoff. The caller owns channel concerns
 * (identity, inbound persistence, idempotency, transport), so a new channel
 * cannot fork the agent behaviour.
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
  timings: { retrievalMs: number; modelMs: number; totalMs: number };
}

const KNOWLEDGE_CONFIDENCE_FLOOR = 0.5;

@Injectable()
export class ConversationTurnService {
  private readonly logger = new Logger(ConversationTurnService.name);

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly retrieval: RetrievalService,
    private readonly models: ModelService,
  ) {}

  async run(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const { hotel, conversation } = input;

    const fresh = await this.conversations.findById(conversation.id);
    const history: PromptTurn[] = ((fresh?.messages ?? []) as unknown as PromptTurn[]).filter(
      (turn) => (turn as unknown as { id?: string }).id !== input.inboundMessageId,
    );

    const retrievalStarted = performance.now();
    const degraded: string[] = [];
    let contextText = '';
    let chunks: Array<{ title: string; type: string }> = [];
    let overrides: Array<{ id: string; title: string; body: string }> = [];
    let matchedChunks = 0;

    try {
      const result = await this.retrieval.search(hotel.id, input.text, { limit: 6 });
      const context = buildContext(result.chunks, result.overrides);
      contextText = context.text;
      overrides = result.overrides;
      matchedChunks = result.chunks.length;
      degraded.push(...result.degraded);
      chunks = dedupeSources(result.chunks);
    } catch (error) {
      degraded.push('retrieval_unavailable');
      this.logger.warn(`Knowledge retrieval failed for ${hotel.slug}: ${(error as Error).message}`);
    }
    const retrievalMs = Math.round(performance.now() - retrievalStarted);

    const prompt = buildReplyPrompt({
      hotel,
      context: contextText,
      history,
      message: input.text,
      locale: input.locale,
      maxReplyChars: input.maxReplyChars,
    });

    const modelStarted = performance.now();
    let completion;
    let decision: ReplyDecision;
    try {
      const structured = await completeStructured({
        model: this.models,
        system: prompt.system,
        messages: prompt.messages,
        schema: replyDecisionSchema,
        maxTokens: 500,
      });
      completion = structured.completion;
      decision = structured.value;
    } catch (error) {
      this.logger.error(
        `Reply model failed for ${hotel.slug}: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new ServiceUnavailableException('The assistant is temporarily unavailable.');
    }
    const modelMs = Math.round(performance.now() - modelStarted);

    const reply = sanitizeReply(decision.reply);
    const safeReply = reply || 'I will confirm this with the hotel team and get back to you.';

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
      sources: chunks,
      overrides: overrides.map((override) => override.id),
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

    await this.updateContext(conversation.id, conversation.context, decision, degraded);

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
      knowledgeGapWorthy: isKnowledgeGap(decision, matchedChunks),
      timings: {
        retrievalMs,
        modelMs,
        totalMs: Math.round(performance.now() - started),
      },
    };

    return result;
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
  ): Promise<void> {
    try {
      const pendingFields =
        previous?.pendingFields ??
        (degraded.includes('retrieval_unavailable') ? ['knowledge_check'] : []);

      await this.conversations.update(conversationId, {
        context: {
          intent: decision.intent,
          stage: decision.needsHuman ? 'handoff' : 'discovery',
          pendingFields,
          selectedRoom: previous?.selectedRoom ?? null,
          stay: previous?.stay ?? null,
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
 * An escalation is worth queueing when the corpus did not answer the question:
 * either nothing matched, or the model was unsure even with context.
 */
function isKnowledgeGap(decision: ReplyDecision, matchedChunks: number): boolean {
  if (!decision.needsHuman) return false;
  if (matchedChunks === 0) return true;
  return decision.confidence < KNOWLEDGE_CONFIDENCE_FLOOR;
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
