import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Conversation,
  Prisma,
  RealtyChatState,
  RetailState,
} from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/** Turns kept inline on the conversation document. */
export const MAX_INLINE_MESSAGES = 20;

export interface InlineMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  role: 'guest' | 'agent' | 'staff' | 'system';
  type: string;
  text?: string | null;
  mediaId?: string | null;
  payload?: Prisma.InputJsonValue;
  createdAt: Date;
}

export interface AppendTurnResult {
  inline: InlineMessage[];
  archived: InlineMessage[];
}

function toPrismaMessage(message: InlineMessage): Prisma.ConversationMessageCreateInput {
  return {
    id: message.id,
    direction: message.direction,
    role: message.role,
    type: message.type,
    text: message.text ?? null,
    mediaId: message.mediaId ?? null,
    createdAt: message.createdAt,
    ...(message.payload === undefined ? {} : { payload: message.payload }),
  };
}

/**
 * Chats a person should answer. A question left for a shop's owner counts too,
 * although the assistant is still on.
 */
const WAITING_FOR_STAFF = {
  OR: [{ status: 'waiting_human' }, { ownerAttention: { is: { question: { gt: '' } } } }],
} satisfies Prisma.ConversationWhereInput;

@Injectable()
export class ConversationRepository {
  private readonly client = mongoClient;

  findById(id: string): Promise<Conversation | null> {
    return this.client.conversation.findUnique({ where: { id } });
  }

  findByChannelIdentity(
    hotelId: string,
    channel: string,
    channelUserId: string,
  ): Promise<Conversation | null> {
    return this.client.conversation.findUnique({
      where: {
        hotelId_channel_channelUserId: { hotelId, channel, channelUserId },
      },
    });
  }

  /**
   * Finds or creates the conversation for a channel identity.
   * The unique index makes this safe under concurrent first messages: a losing
   * insert (P2002) is resolved by re-reading the winner.
   */
  async ensure(input: {
    hotelId: string;
    channel: string;
    channelUserId: string;
    contact?: Prisma.ConversationContactCreateInput;
  }): Promise<Conversation> {
    const existing = await this.findByChannelIdentity(
      input.hotelId,
      input.channel,
      input.channelUserId,
    );
    if (existing) return existing;

    try {
      return await this.client.conversation.create({
        data: {
          id: randomUUID().replace(/-/g, ''),
          hotelId: input.hotelId,
          channel: input.channel,
          channelUserId: input.channelUserId,
          contact: input.contact ?? { phone: input.channelUserId },
          messages: [],
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = await this.findByChannelIdentity(
          input.hotelId,
          input.channel,
          input.channelUserId,
        );
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * Appends a turn and trims the inline window.
   *
   * Read-modify-write: Prisma cannot `$push` into embedded documents on
   * MongoDB. One worker processes a conversation at a time, and the inline
   * array is a prompt cache — the durable copy is written to `messages` by the
   * caller — so last-write-wins here is acceptable.
   */
  async appendTurn(conversationId: string, message: InlineMessage): Promise<AppendTurnResult> {
    const conversation = await this.findById(conversationId);
    if (!conversation) throw new Error(`Conversation ${conversationId} not found.`);

    const previous = conversation.messages as unknown as InlineMessage[];
    const combined = [...previous, message];
    const overflowCount = Math.max(0, combined.length - MAX_INLINE_MESSAGES);
    const archived = combined.slice(0, overflowCount);
    const inline = combined.slice(overflowCount);

    await this.client.conversation.update({
      where: { id: conversationId },
      data: {
        messages: { set: inline.map(toPrismaMessage) },
        messageCount: { increment: 1 },
        lastMessageAt: message.createdAt,
        lastMessageText: previewOf(message),
        lastMessageRole: message.role,
        ...(message.direction === 'inbound' ? { lastInboundAt: message.createdAt } : {}),
      },
    });

    return { inline, archived };
  }

  async overviewCounts(hotelId: string, since: Date) {
    const [total, waitingHuman, activeToday, byChannel] = await Promise.all([
      this.client.conversation.count({ where: { hotelId } }),
      this.client.conversation.count({ where: { hotelId, ...WAITING_FOR_STAFF } }),
      this.client.conversation.count({ where: { hotelId, lastMessageAt: { gte: since } } }),
      this.client.conversation.groupBy({ by: ['channel'], where: { hotelId }, _count: true }),
    ]);
    return {
      total,
      waitingHuman,
      activeToday,
      byChannel: Object.fromEntries(byChannel.map((row) => [row.channel, row._count])),
    };
  }

  countForHotel(hotelId: string): Promise<number> {
    return this.client.conversation.count({ where: { hotelId } });
  }

  update(id: string, data: Prisma.ConversationUpdateInput): Promise<Conversation> {
    return this.client.conversation.update({ where: { id }, data });
  }

  async setStatus(id: string, status: string): Promise<void> {
    await this.client.conversation.update({ where: { id }, data: { status } });
  }

  async setBotPaused(id: string, botPaused: boolean): Promise<void> {
    await this.client.conversation.update({ where: { id }, data: { botPaused } });
  }

  async setHandoff(id: string, handoff: { reason?: string | null }): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'waiting_human',
        handoff: {
          requestedAt: new Date(),
          reason: handoff.reason ?? null,
        },
      },
    });
  }

  async setRetailState(id: string, retail: RetailState): Promise<void> {
    await this.client.conversation.update({ where: { id }, data: { retail: { set: retail } } });
  }

  async setRealtyState(id: string, realty: RealtyChatState): Promise<void> {
    await this.client.conversation.update({ where: { id }, data: { realty: { set: realty } } });
  }

  /** A question for the shop's owner; the assistant keeps answering others. */
  async setOwnerAttention(id: string, question: string): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: { ownerAttention: { set: { question, at: new Date() } } },
    });
  }

  /** Staff have dealt with the question. */
  async clearOwnerAttention(id: string): Promise<void> {
    await this.client.conversation.update({ where: { id }, data: { ownerAttention: null } });
  }

  /** The assistant answers again in a chat that stays open. */
  async resumeBot(id: string): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'active',
        botPaused: false,
        handoff: { requestedAt: null, reason: null, resumedAt: new Date() },
        ownerAttention: null,
      },
    });
  }

  /**
   * Staff ownership, independent of the bot being paused. An unassigned
   * conversation is stored as null, not an empty string, so the inbox can
   * filter for `assignedTo: null`.
   */
  async assign(
    id: string,
    userId: string | null,
  ): Promise<{ assignedTo: string | null; assignedAt: Date | null }> {
    const assignedAt = userId ? new Date() : null;
    await this.client.conversation.update({
      where: { id },
      data: { assignedTo: userId, assignedAt },
    });
    return { assignedTo: userId, assignedAt };
  }

  /**
   * Ends the current session. The bot gets the chat back and forgets it (the
   * inline turns, context, facts and enquiry link); the full history stays in
   * `messages` for staff. The guest's next message starts a new session.
   */
  async resolve(id: string, at: Date = new Date()): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'resolved',
        resolvedAt: at,
        botPaused: false,
        assignedTo: null,
        assignedAt: null,
        handoff: { requestedAt: null, reason: null, resumedAt: new Date() },
        messages: { set: [] },
        context: null,
        facts: null,
        inquiryId: null,
      },
    });
  }

  /**
   * The guest wrote to a resolved chat: a new session begins. Updates the
   * passed object too, so the caller's later checks see the active status.
   */
  async startSessionIfResolved(conversation: Conversation, at: Date = new Date()): Promise<void> {
    if (conversation.status !== 'resolved') return;
    await this.client.conversation.update({
      where: { id: conversation.id },
      data: { status: 'active', sessionStartedAt: at },
    });
    conversation.status = 'active';
    conversation.sessionStartedAt = at;
  }

  async clearHandoff(id: string): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'active',
        // Resolving a handoff returns the conversation to the bot; otherwise a
        // conversation would stay paused forever after one staff reply.
        botPaused: false,
        assignedTo: null,
        assignedAt: null,
        handoff: { requestedAt: null, reason: null, resumedAt: new Date() },
        ownerAttention: null,
      },
    });
  }

  /**
   * Newest-first inbox page.
   *
   * Search runs as a raw regex over the guest's name and number: Prisma's
   * nested `is` filter compiles to `$expr` on this connector and silently
   * matches nothing. The matching ids are then fed back into the typed query,
   * so callers still get `Conversation` objects and pagination stays correct.
   */
  async listForHotel(
    hotelId: string,
    params: {
      status?: string;
      /** A user id, or null for unassigned. Omit for both. */
      assignedTo?: string | null;
      q?: string;
      take?: number;
      skip?: number;
    } = {},
  ): Promise<{ conversations: Conversation[]; total: number }> {
    // Prisma's `assignedTo: null` compiles to `$expr`, which does not match a
    // missing field on this connector. Raw filters also cover the name/number
    // regex, so both paths share one id lookup.
    const needsRaw = Boolean(params.q) || params.assignedTo === null;
    const matchedIds = needsRaw
      ? await this.searchIds(hotelId, params.q, params.assignedTo === null)
      : null;
    if (matchedIds && matchedIds.length === 0) return { conversations: [], total: 0 };

    const where: Prisma.ConversationWhereInput = {
      hotelId,
      ...(params.status === 'waiting_human'
        ? WAITING_FOR_STAFF
        : params.status
          ? { status: params.status }
          : {}),
      ...(typeof params.assignedTo === 'string' ? { assignedTo: params.assignedTo } : {}),
      ...(matchedIds ? { id: { in: matchedIds } } : {}),
    };

    const [conversations, total] = await Promise.all([
      this.client.conversation.findMany({
        where,
        orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
        skip: params.skip ?? 0,
        take: params.take ?? 50,
      }),
      this.client.conversation.count({ where }),
    ]);

    return { conversations, total };
  }

  private async searchIds(
    hotelId: string,
    q: string | undefined,
    unassigned: boolean,
  ): Promise<string[]> {
    const conditions: Array<Record<string, unknown>> = [];

    if (q) {
      const terms = [escapeRegex(q)];
      // "98765 43210" should still find 9876543210.
      const digits = q.replace(/\D/g, '');
      if (digits.length >= 3 && digits !== q) terms.push(digits);

      conditions.push({
        $or: terms.flatMap((term) => [
          { channelUserId: { $regex: term, $options: 'i' } },
          { 'contact.name': { $regex: term, $options: 'i' } },
          // Instagram handles, typed with or without the leading @.
          { 'contact.username': { $regex: term.replace(/^@/, ''), $options: 'i' } },
        ]),
      });
    }

    // In a raw filter, Mongo's `{ field: null }` matches both null and missing,
    // which is exactly "unassigned" for conversations created before this field.
    if (unassigned) conditions.push({ assignedTo: null });

    const filter =
      conditions.length === 1 ? { hotelId, ...conditions[0] } : { hotelId, $and: conditions };

    const documents = await this.client.conversation.findRaw({
      filter: filter as Prisma.InputJsonValue,
      options: { projection: { _id: 1 }, limit: 500 },
    });

    return (documents as unknown as Array<{ _id?: unknown }>)
      .map((document) => document._id)
      .filter((id): id is string => typeof id === 'string');
  }
}

/** The inbox preview is a hint, not the message: keep it short. */
function previewOf(message: InlineMessage): string | null {
  const text = message.text?.trim();
  if (text) return text.slice(0, 160);
  if (message.type === 'media') return '[media]';
  if (message.type === 'unsupported') return '[unsupported message]';
  return null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}
