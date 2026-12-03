import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Message, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/**
 * Prisma requires `id` on Mongo creates because the schema has no default.
 * Repositories generate one, so callers may omit it.
 */
export type MessageCreateInput = Omit<Prisma.MessageUncheckedCreateInput, 'id'> & { id?: string };

/** Durable archive of every turn; the conversation keeps only a recent window. */
@Injectable()
export class MessageRepository {
  private readonly client = mongoClient;

  create(data: MessageCreateInput): Promise<Message> {
    const { id, ...rest } = data;
    return this.client.message.create({
      data: { id: id ?? randomUUID().replace(/-/g, ''), ...rest },
    });
  }

  findById(id: string): Promise<Message | null> {
    return this.client.message.findUnique({ where: { id } });
  }

  /**
   * The reply produced for an inbound message, if any. Used to make a retried
   * inbound job idempotent: the message is already stored, but the answer may
   * or may not have been generated.
   */
  findAgentReplyAfter(conversationId: string, since: Date): Promise<Message | null> {
    return this.client.message.findFirst({
      where: {
        conversationId,
        role: 'agent',
        direction: 'outbound',
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  createMany(messages: MessageCreateInput[]): Promise<number> {
    if (!messages.length) return Promise.resolve(0);
    return this.client.message
      .createMany({
        data: messages.map((message) => {
          const { id, ...rest } = message;
          return { id: id ?? randomUUID().replace(/-/g, ''), ...rest };
        }),
      })
      .then((result) => result.count);
  }

  listByConversation(
    conversationId: string,
    params: { take?: number; before?: Date } = {},
  ): Promise<Message[]> {
    return this.client.message.findMany({
      where: {
        conversationId,
        ...(params.before ? { createdAt: { lt: params.before } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: params.take ?? 50,
    });
  }

  findByWaMessageId(waMessageId: string): Promise<Message | null> {
    return this.client.message.findFirst({ where: { waMessageId } });
  }

  /**
   * Idempotency lookup. A retried request carries the same clientMessageId, so
   * the first write wins and the retry returns the reply already produced.
   */
  findByClientMessageId(
    conversationId: string,
    clientMessageId: string,
    role?: string,
  ): Promise<Message | null> {
    return this.client.message.findFirst({
      where: {
        conversationId,
        clientMessageId,
        ...(role ? { role } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Merges delivery metadata into the stored payload without losing the
   * decision fields (intent, confidence, sources) that share the object.
   */
  async mergeDelivery(id: string, delivery: Record<string, unknown>): Promise<void> {
    const message = await this.client.message.findUnique({ where: { id } });
    if (!message) return;

    const existing =
      message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)
        ? (message.payload as Record<string, unknown>)
        : {};

    await this.client.message.update({
      where: { id },
      data: { payload: { ...existing, delivery } as Prisma.InputJsonValue },
    });
  }

  /**
   * Records a successful send. The provider id is the key Meta later quotes in
   * delivery callbacks, so it must be persisted immediately.
   */
  async markSent(id: string, waMessageId: string | null): Promise<void> {
    const message = await this.client.message.findUnique({ where: { id } });
    if (!message) return;

    const existing =
      message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)
        ? (message.payload as Record<string, unknown>)
        : {};

    await this.client.message.update({
      where: { id },
      data: {
        ...(waMessageId ? { waMessageId } : {}),
        payload: {
          ...existing,
          delivery: {
            status: 'sent',
            at: new Date().toISOString(),
            providerMessageId: waMessageId,
          },
        },
      },
    });
  }
}
