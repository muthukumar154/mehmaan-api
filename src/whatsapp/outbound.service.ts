import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { WHATSAPP_SEND_JOB, sendOrderingKey } from './jobs';

export interface QueueReplyInput {
  hotelId: string;
  conversationId: string;
  text: string;
  /** A staff reply is attributed to staff so the bot's history stays truthful. */
  role?: 'agent' | 'staff';
  /** Caller-supplied idempotency key, e.g. a double-clicked send button. */
  clientMessageId?: string | null;
}

export interface QueueReplyResult {
  messageId: string;
  /** False when an existing message matched `clientMessageId`. */
  created: boolean;
}

/**
 * Stores an agent/staff reply and queues its delivery.
 *
 * Persist-then-send: the message is durable before Meta is called, so a failed
 * send is retried from the outbox instead of being lost with the request. The
 * send job is keyed on the message id, making the queue idempotent.
 */
@Injectable()
export class WhatsAppOutboundService {
  constructor(
    private readonly messages: MessageRepository,
    private readonly conversations: ConversationRepository,
    private readonly jobs: OutboxJobRepository,
  ) {}

  async queue(input: QueueReplyInput): Promise<QueueReplyResult> {
    const role = input.role ?? 'agent';
    const clientMessageId = input.clientMessageId?.trim() || null;

    if (clientMessageId) {
      const existing = await this.findExisting(input.conversationId, clientMessageId, role);
      if (existing) {
        // The first request may have stored the message and died before
        // enqueueing it; the job key makes this a no-op when it did not.
        await this.enqueue(input.hotelId, existing.id, input.conversationId);
        return { messageId: existing.id, created: false };
      }
    }

    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();

    try {
      await this.messages.create({
        id,
        hotelId: input.hotelId,
        conversationId: input.conversationId,
        direction: 'outbound',
        role,
        type: 'text',
        text: input.text,
        clientMessageId,
        payload: { intent: 'channel_notice' },
        createdAt,
      });
    } catch (error) {
      // Two identical requests can pass the lookup together; the partial unique
      // index on (conversationId, role, clientMessageId) picks one winner.
      if (clientMessageId && isUniqueViolation(error)) {
        const existing = await this.findExisting(input.conversationId, clientMessageId, role);
        if (existing) {
          await this.enqueue(input.hotelId, existing.id, input.conversationId);
          return { messageId: existing.id, created: false };
        }
      }
      throw error;
    }

    await this.conversations.appendTurn(input.conversationId, {
      id,
      direction: 'outbound',
      role,
      type: 'text',
      text: input.text,
      createdAt,
    });

    await this.enqueue(input.hotelId, id, input.conversationId);
    return { messageId: id, created: true };
  }

  /** Queues an already-stored message (the turn service stores its own reply). */
  async enqueue(hotelId: string, messageId: string, conversationId?: string): Promise<void> {
    await this.jobs.enqueue({
      type: WHATSAPP_SEND_JOB,
      payload: { hotelId, messageId },
      idempotencyKey: `${WHATSAPP_SEND_JOB}:${messageId}`,
      orderingKey: conversationId ? sendOrderingKey(conversationId) : null,
    });
  }

  private findExisting(conversationId: string, clientMessageId: string, role: string) {
    return this.messages.findByClientMessageId(conversationId, clientMessageId, role);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}
