import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Conversation, Prisma } from '../../../generated/prisma-mongo';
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
        ...(message.direction === 'inbound' ? { lastInboundAt: message.createdAt } : {}),
      },
    });

    return { inline, archived };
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

  async setHandoff(
    id: string,
    handoff: { reason?: string | null; assignedTo?: string | null },
  ): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'waiting_human',
        handoff: {
          requestedAt: new Date(),
          reason: handoff.reason ?? null,
          assignedTo: handoff.assignedTo ?? null,
        },
      },
    });
  }

  async clearHandoff(id: string): Promise<void> {
    await this.client.conversation.update({
      where: { id },
      data: {
        status: 'active',
        // Resolving a handoff returns the conversation to the bot; otherwise a
        // conversation would stay paused forever after one staff reply.
        botPaused: false,
        handoff: { requestedAt: null, reason: null, assignedTo: null },
      },
    });
  }

  listForHotel(
    hotelId: string,
    params: { status?: string; take?: number; skip?: number } = {},
  ): Promise<Conversation[]> {
    return this.client.conversation.findMany({
      where: { hotelId, ...(params.status ? { status: params.status } : {}) },
      orderBy: { lastMessageAt: 'desc' },
      skip: params.skip ?? 0,
      take: params.take ?? 50,
    });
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
