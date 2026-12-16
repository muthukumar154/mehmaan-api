import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Message, Prisma } from '../../../generated/prisma-mongo';
import type { StoredInteractive } from '../../../channels/channel.types';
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

  /** The conversation's most recent replies, newest first. */
  recentOutbound(conversationId: string, take = 6): Promise<Message[]> {
    return this.client.message.findMany({
      where: { conversationId, direction: 'outbound' },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  /**
   * The channel id of the guest's latest real message (not a booking-form
   * submission) since `since`, or null. A form reply has no channel message of
   * its own, so its typing indicator points at this one.
   */
  async latestInboundProviderId(conversationId: string, since: Date): Promise<string | null> {
    const recent = await this.client.message.findMany({
      where: { conversationId, direction: 'inbound', createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { providerMessageId: true },
    });
    return (
      recent.find((m) => m.providerMessageId && !m.providerMessageId.startsWith('form:'))
        ?.providerMessageId ?? null
    );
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

  /** Agent replies across a hotel, newest first. Read-only; used by the QA export. */
  listAgentRepliesForHotel(
    hotelId: string,
    params: { since: Date; take?: number },
  ): Promise<Message[]> {
    return this.client.message.findMany({
      where: { hotelId, role: 'agent', createdAt: { gte: params.since } },
      orderBy: { createdAt: 'desc' },
      take: params.take ?? 500,
    });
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

  /**
   * Looks a provider id up on both the primary id and the split-send ids, so an
   * Instagram echo of the second part of a long reply is still recognised.
   */
  findByProviderMessageId(providerMessageId: string): Promise<Message | null> {
    return this.client.message.findFirst({
      where: {
        OR: [{ providerMessageId }, { providerMessageIds: { has: providerMessageId } }],
      },
    });
  }

  /** Forgets delivered parts, before a different message is sent in their place. */
  async resetParts(id: string): Promise<void> {
    await this.client.message.update({ where: { id }, data: { providerMessageIds: [] } });
  }

  /** Records one delivered part of a split send; the list is the resume point. */
  async recordPartSent(id: string, providerMessageId: string | null): Promise<void> {
    await this.client.message.update({
      where: { id },
      // A part without a provider id still counts, or a retry would resend it.
      data: { providerMessageIds: { push: providerMessageId ?? 'unknown' } },
    });
  }

  /**
   * Recent outbound messages of a conversation. An Instagram echo can arrive
   * before the send job has stored its provider id; matching on recent text
   * keeps that race from being mistaken for a staff reply.
   */
  listRecentOutbound(conversationId: string, since: Date): Promise<Message[]> {
    return this.client.message.findMany({
      where: { conversationId, direction: 'outbound', createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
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

    // Meta callbacks can arrive out of order (or be retried). Never regress
    // delivered → sent, and never hide a failure behind a later success.
    const current = (existing.delivery as { status?: unknown } | undefined)?.status;
    if (!deliveryAdvances(current, delivery.status)) return;

    await this.client.message.update({
      where: { id },
      data: { payload: { ...existing, delivery } as Prisma.InputJsonValue },
    });
  }

  /**
   * Records a successful send. The provider id is the key Meta later quotes in
   * delivery callbacks, so it must be persisted immediately. Interactive
   * messages also keep what was offered, so a tap can be resolved against it.
   */
  async markSent(
    id: string,
    providerMessageId: string | null,
    interactive?: StoredInteractive | null,
  ): Promise<void> {
    const message = await this.client.message.findUnique({ where: { id } });
    if (!message) return;

    const existing =
      message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)
        ? (message.payload as Record<string, unknown>)
        : {};

    // A status callback can beat the send job's own bookkeeping. Never regress
    // delivered/read back to sent.
    const current = (existing.delivery as { status?: unknown } | undefined)?.status;
    const keepDelivery = !deliveryAdvances(current, 'sent');

    await this.client.message.update({
      where: { id },
      data: {
        ...(providerMessageId ? { providerMessageId } : {}),
        payload: {
          ...existing,
          ...(interactive ? { interactive } : {}),
          ...(keepDelivery
            ? {}
            : {
                delivery: {
                  status: 'sent',
                  at: new Date().toISOString(),
                  providerMessageId,
                },
              }),
        } as Prisma.InputJsonValue,
      },
    });
  }
}

const DELIVERY_RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

/**
 * A delivery callback may only move a message forward. Equal replays are
 * ignored, `failed` is terminal, and read never falls back to delivered.
 */
function deliveryAdvances(current: unknown, next: unknown): boolean {
  if (typeof next !== 'string' || !next) return false;
  if (next === 'failed') return current !== 'failed';
  if (current === 'failed') return false;

  const nextRank = DELIVERY_RANK[next] ?? 0;
  const currentRank = typeof current === 'string' ? (DELIVERY_RANK[current] ?? 0) : 0;
  return nextRank > currentRank;
}
