import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { ConversationContext, Prisma } from '../generated/prisma-mongo';
import { buildContext, RetrievalService } from '../knowledge/retrieval.service';
import { ModelService } from '../llm/model.service';
import { completeStructured } from '../llm/structured';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { buildReplyPrompt, type PromptTurn } from './prompt';
import { replyDecisionSchema, type ReplyDecision } from './reply.schema';

/**
 * One guest turn, end to end.
 *
 * Order matters: the inbound message is durable before any model call, so a
 * provider outage never loses a guest's message. `clientMessageId` makes the
 * whole turn idempotent — a client retry returns the reply already produced
 * instead of duplicating it or paying for a second completion.
 */

export interface ChatInput {
  hotelSlug: string;
  message: string;
  sessionId?: string;
  locale?: 'en' | 'hi' | 'hinglish';
  clientMessageId?: string;
}

export interface ChatResult {
  conversationId: string;
  sessionId: string;
  reply: string | null;
  awaitingStaff: boolean;
  replayed: boolean;
  intent: string;
  confidence: number;
  needsHuman: boolean;
  sources: Array<{ title: string; type: string }>;
  degraded: string[];
  provider: string;
  model: string;
  timings: { retrievalMs: number; modelMs: number; totalMs: number };
}

const CHANNEL = 'web';

@Injectable()
export class ReplyService {
  private readonly logger = new Logger(ReplyService.name);

  constructor(
    private readonly hotels: HotelRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly retrieval: RetrievalService,
    private readonly models: ModelService,
  ) {}

  async handle(input: ChatInput): Promise<ChatResult> {
    const started = performance.now();
    const hotel = await this.hotels.findBySlug(input.hotelSlug);
    if (!hotel || hotel.status !== 'active') throw new NotFoundException('Hotel not found.');

    const sessionId = input.sessionId ?? randomUUID().replace(/-/g, '');
    const locale = input.locale ?? hotel.persona.defaultLocale;

    const conversation = await this.conversations.ensure({
      hotelId: hotel.id,
      channel: CHANNEL,
      channelUserId: sessionId,
      contact: { locale },
    });

    const clientMessageId = input.clientMessageId;

    if (clientMessageId) {
      const previous = await this.messages.findByClientMessageId(
        conversation.id,
        clientMessageId,
        'agent',
      );
      if (previous?.text) {
        return this.replay(conversation.id, sessionId, previous, started);
      }
    }

    const inbound = await this.persistInbound({
      hotelId: hotel.id,
      conversationId: conversation.id,
      text: input.message,
      clientMessageId,
    });

    if (conversation.botPaused || conversation.status === 'waiting_human') {
      return {
        conversationId: conversation.id,
        sessionId,
        reply: null,
        awaitingStaff: true,
        replayed: false,
        intent: conversation.context?.intent ?? 'other',
        confidence: 0,
        needsHuman: true,
        sources: [],
        degraded: [],
        provider: 'none',
        model: 'none',
        timings: this.timings(started, 0, 0),
      };
    }

    const fresh = await this.conversations.findById(conversation.id);
    const history: PromptTurn[] = ((fresh?.messages ?? []) as unknown as PromptTurn[]).filter(
      (turn) => (turn as unknown as { id?: string }).id !== inbound.id,
    );

    const retrievalStarted = performance.now();
    const degraded: string[] = [];
    let contextText = '';
    let chunks: Array<{ title: string; type: string }> = [];
    let overrides: Array<{ id: string; title: string; body: string }> = [];

    try {
      const result = await this.retrieval.search(hotel.id, input.message, { limit: 6 });
      const context = buildContext(result.chunks, result.overrides);
      contextText = context.text;
      overrides = result.overrides;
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
      message: input.message,
      locale,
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
      throw new ServiceUnavailableException(
        'The assistant is temporarily unavailable. Retry with the same clientMessageId.',
      );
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
      clientMessageId,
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

    return {
      conversationId: conversation.id,
      sessionId,
      reply: safeReply,
      awaitingStaff: false,
      replayed: false,
      intent: decision.intent,
      confidence: decision.confidence,
      needsHuman: decision.needsHuman,
      sources: chunks,
      degraded,
      provider: completion.provider,
      model: completion.model,
      timings: this.timings(started, retrievalMs, modelMs),
    };
  }

  private async persistInbound(input: {
    hotelId: string;
    conversationId: string;
    text: string;
    clientMessageId?: string;
  }): Promise<{ id: string }> {
    if (input.clientMessageId) {
      const existing = await this.messages.findByClientMessageId(
        input.conversationId,
        input.clientMessageId,
        'guest',
      );
      if (existing) return { id: existing.id };
    }

    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();

    await this.messages.create({
      id,
      hotelId: input.hotelId,
      conversationId: input.conversationId,
      direction: 'inbound',
      role: 'guest',
      type: 'text',
      text: input.text,
      clientMessageId: input.clientMessageId,
      createdAt,
    });

    await this.conversations.appendTurn(input.conversationId, {
      id,
      direction: 'inbound',
      role: 'guest',
      type: 'text',
      text: input.text,
      createdAt,
    });

    return { id };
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

  private replay(
    conversationId: string,
    sessionId: string,
    previous: { text: string | null; payload: unknown },
    started: number,
  ): ChatResult {
    const payload = (previous.payload ?? {}) as Record<string, unknown>;
    return {
      conversationId,
      sessionId,
      reply: previous.text,
      awaitingStaff: false,
      replayed: true,
      intent: typeof payload.intent === 'string' ? payload.intent : 'other',
      confidence: typeof payload.confidence === 'number' ? payload.confidence : 0,
      needsHuman: payload.needsHuman === true,
      sources: Array.isArray(payload.sources)
        ? (payload.sources as Array<{ title: string; type: string }>)
        : [],
      degraded: Array.isArray(payload.degraded) ? (payload.degraded as string[]) : [],
      provider: typeof payload.provider === 'string' ? payload.provider : 'unknown',
      model: typeof payload.model === 'string' ? payload.model : 'unknown',
      timings: this.timings(started, 0, 0),
    };
  }

  private timings(started: number, retrievalMs: number, modelMs: number): ChatResult['timings'] {
    return {
      retrievalMs,
      modelMs,
      totalMs: Math.round(performance.now() - started),
    };
  }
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
