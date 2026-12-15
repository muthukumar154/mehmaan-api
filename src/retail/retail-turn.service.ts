import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isGreeting } from '../common/intents';
import type { ReplyDecision } from '../agent/reply.schema';
import type { TurnInput, TurnResult } from '../conversation/turn.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';

/** Stored as the handoff reason, so the inbox shows why the owner is needed. */
export const RETAIL_HANDOFF_REASON = 'retail_owner_reply_needed';

/**
 * One turn for a shop.
 *
 * There is no product search yet, so the assistant must not answer product
 * questions: it greets, and hands everything else to the shop. No model runs,
 * which is what guarantees no invented product, price or stock. Product search
 * replaces `decide` and keeps the rest.
 */
@Injectable()
export class RetailTurnService {
  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
  ) {}

  async run(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const { hotel: shop, conversation } = input;
    const decision = decide(input.text, shop.name);

    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();
    const payload = {
      intent: decision.intent,
      confidence: decision.confidence,
      needsHuman: decision.needsHuman,
      handoffReason: decision.handoffReason ?? null,
      provider: 'none',
      model: 'retail-handoff',
      modelCalls: 0,
    };
    const turn = {
      id,
      direction: 'outbound' as const,
      role: 'agent' as const,
      type: 'text',
      text: decision.reply,
      payload,
      createdAt,
    };
    await this.messages.create({
      ...turn,
      hotelId: shop.id,
      conversationId: conversation.id,
      clientMessageId: input.clientMessageId ?? null,
    });
    await this.conversations.appendTurn(conversation.id, turn);

    if (decision.needsHuman) {
      await this.conversations.setHandoff(conversation.id, { reason: RETAIL_HANDOFF_REASON });
      await this.conversations.setBotPaused(conversation.id, true);
    }

    return {
      reply: decision.reply,
      decision,
      outboundMessageId: id,
      intent: decision.intent,
      confidence: decision.confidence,
      needsHuman: decision.needsHuman,
      sources: [],
      degraded: [],
      provider: 'none',
      model: 'retail-handoff',
      knowledgeGapWorthy: false,
      inquiryId: null,
      content: null,
      link: null,
      timings: { retrievalMs: 0, modelMs: 0, totalMs: Math.round(performance.now() - started) },
    };
  }
}

function decide(text: string, shopName: string): ReplyDecision {
  if (isGreeting(text)) {
    return {
      reply: `Hi! Welcome to ${shopName}. What are you looking for today?`,
      intent: 'smalltalk',
      confidence: 1,
      needsHuman: false,
      options: [],
    };
  }
  return {
    reply: `Thanks for your message! Someone from ${shopName} will reply to you here.`,
    intent: 'other',
    confidence: 1,
    needsHuman: true,
    handoffReason: RETAIL_HANDOFF_REASON,
    options: [],
  };
}
