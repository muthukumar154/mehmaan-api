import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { WHATSAPP_SEND_JOB } from './jobs';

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

  async queue(hotelId: string, conversationId: string, text: string): Promise<string> {
    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();

    await this.messages.create({
      id,
      hotelId,
      conversationId,
      direction: 'outbound',
      role: 'agent',
      type: 'text',
      text,
      payload: { intent: 'channel_notice' },
      createdAt,
    });

    await this.conversations.appendTurn(conversationId, {
      id,
      direction: 'outbound',
      role: 'agent',
      type: 'text',
      text,
      createdAt,
    });

    await this.enqueue(hotelId, id);
    return id;
  }

  /** Queues an already-stored message (the turn service stores its own reply). */
  async enqueue(hotelId: string, messageId: string): Promise<void> {
    await this.jobs.enqueue({
      type: WHATSAPP_SEND_JOB,
      payload: { hotelId, messageId },
      idempotencyKey: `${WHATSAPP_SEND_JOB}:${messageId}`,
    });
  }
}
