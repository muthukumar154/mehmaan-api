import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Inquiry, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export const INQUIRY_STATUSES = ['collecting', 'waiting_user', 'quoted', 'won', 'lost'] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

export interface InquiryStayInput {
  checkIn?: string | null;
  checkOut?: string | null;
  adults?: number | null;
  children?: number | null;
  rooms?: number | null;
}

@Injectable()
export class InquiryRepository {
  private readonly client = mongoClient;

  findById(id: string): Promise<Inquiry | null> {
    return this.client.inquiry.findUnique({ where: { id } });
  }

  /**
   * Most recent inquiry for a conversation, open or not. With `since`, only
   * the current session's (a resolved chat starts a new one).
   */
  findLatestByConversation(conversationId: string, since?: Date | null): Promise<Inquiry | null> {
    return this.client.inquiry.findFirst({
      where: { conversationId, ...(since ? { createdAt: { gte: since } } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }

  async create(input: {
    hotelId: string;
    leadId: string;
    conversationId?: string | null;
    stay: InquiryStayInput;
    room?: {
      providerRoomId?: string | null;
      name?: string | null;
      ratePlanId?: string | null;
      nightlyRate?: number | null;
      currency?: string | null;
    } | null;
    guest?: { name?: string | null; phone?: string | null; email?: string | null } | null;
  }): Promise<Inquiry> {
    const inquiry = await this.client.inquiry.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: input.hotelId,
        leadId: input.leadId,
        conversationId: input.conversationId ?? null,
        status: 'collecting',
        stay: {
          checkIn: input.stay.checkIn ?? null,
          checkOut: input.stay.checkOut ?? null,
          adults: input.stay.adults ?? null,
          children: input.stay.children ?? null,
          rooms: input.stay.rooms ?? null,
        },
        ...(input.room
          ? {
              room: {
                providerRoomId: input.room.providerRoomId ?? null,
                name: input.room.name ?? null,
                ratePlanId: input.room.ratePlanId ?? null,
                nightlyRate: input.room.nightlyRate ?? null,
                currency: input.room.currency ?? null,
              },
            }
          : {}),
        ...(input.guest
          ? {
              guest: {
                name: input.guest.name ?? null,
                phone: input.guest.phone ?? null,
                email: input.guest.email ?? null,
              },
            }
          : {}),
      },
    });

    await this.client.inquiryEvent.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: inquiry.hotelId,
        inquiryId: inquiry.id,
        type: 'created',
        fromStatus: null,
        toStatus: inquiry.status,
        actorType: 'system',
      },
    });

    return inquiry;
  }

  /**
   * Merges newly collected details into an existing inquiry.
   *
   * Composite values are written whole on MongoDB, so unset room fields are
   * carried over explicitly instead of being erased by the update.
   */
  async updateStay(
    inquiryId: string,
    input: {
      stay: InquiryStayInput;
      roomName?: string | null;
      guest?: { name?: string | null; phone?: string | null; email?: string | null } | null;
    },
  ): Promise<Inquiry | null> {
    const current = await this.findById(inquiryId);
    if (!current) return null;

    return this.client.inquiry.update({
      where: { id: inquiryId },
      data: {
        stay: {
          checkIn: input.stay.checkIn ?? null,
          checkOut: input.stay.checkOut ?? null,
          adults: input.stay.adults ?? null,
          children: input.stay.children ?? null,
          rooms: input.stay.rooms ?? null,
        },
        ...(input.roomName
          ? {
              room: {
                providerRoomId: current.room?.providerRoomId ?? null,
                name: input.roomName,
                ratePlanId: current.room?.ratePlanId ?? null,
                nightlyRate: current.room?.nightlyRate ?? null,
                currency: current.room?.currency ?? null,
              },
            }
          : {}),
        ...(input.guest
          ? {
              guest: {
                name: input.guest.name ?? current.guest?.name ?? null,
                phone: input.guest.phone ?? current.guest?.phone ?? null,
                email: input.guest.email ?? current.guest?.email ?? null,
              },
            }
          : {}),
      },
    });
  }

  /**
   * The booking form's extras: the guest's own contact details (they win over
   * the chat profile), each child's age and the special requests. The latest
   * submission replaces the previous one.
   */
  setFormDetails(
    inquiryId: string,
    input: {
      guest: { name: string; phone: string; email: string };
      childAges: number[];
      specialRequests: string | null;
    },
  ): Promise<Inquiry> {
    return this.client.inquiry.update({
      where: { id: inquiryId },
      data: {
        guest: input.guest,
        childAges: input.childAges,
        specialRequests: input.specialRequests,
      },
    });
  }

  /**
   * Moves an inquiry to a new status and writes a history event.
   * Two documents, deliberately not atomic: the status is the source of truth
   * and the event is an audit trail, so a missing event is recoverable whereas
   * a rolled-back status change would lose guest progress.
   */
  async transition(input: {
    inquiryId: string;
    toStatus: InquiryStatus;
    actorType?: 'system' | 'staff' | 'guest';
    actorId?: string | null;
    payload?: Prisma.InputJsonValue;
  }): Promise<Inquiry | null> {
    const inquiry = await this.findById(input.inquiryId);
    if (!inquiry) return null;
    if (inquiry.status === input.toStatus) return inquiry;

    const updated = await this.client.inquiry.update({
      where: { id: input.inquiryId },
      data: { status: input.toStatus },
    });

    await this.client.inquiryEvent.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: inquiry.hotelId,
        inquiryId: inquiry.id,
        type: 'status_changed',
        fromStatus: inquiry.status,
        toStatus: input.toStatus,
        actorType: input.actorType ?? 'system',
        actorId: input.actorId ?? null,
        ...(input.payload === undefined ? {} : { payload: input.payload }),
      },
    });

    return updated;
  }

  /** Forgets the chosen room so the guest can pick again. */
  async clearRoom(inquiryId: string): Promise<void> {
    await this.client.inquiry.update({ where: { id: inquiryId }, data: { room: null } });
  }

  /** A history event that does not change the status (e.g. the guest confirmed). */
  async addEvent(input: {
    inquiryId: string;
    type: string;
    actorType?: 'system' | 'staff' | 'guest';
    payload?: Prisma.InputJsonValue;
  }): Promise<void> {
    const inquiry = await this.findById(input.inquiryId);
    if (!inquiry) return;
    await this.client.inquiryEvent.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: inquiry.hotelId,
        inquiryId: inquiry.id,
        type: input.type,
        fromStatus: inquiry.status,
        toStatus: inquiry.status,
        actorType: input.actorType ?? 'system',
        ...(input.payload === undefined ? {} : { payload: input.payload }),
      },
    });
  }

  async attachQuote(
    inquiryId: string,
    quote: {
      providerRoomId?: string | null;
      name?: string | null;
      ratePlanId?: string | null;
      nightlyRate?: number | null;
      currency?: string | null;
      quoteId?: string | null;
      providerType?: string;
    },
  ): Promise<Inquiry> {
    const inquiry = await this.client.inquiry.update({
      where: { id: inquiryId },
      data: {
        status: 'quoted',
        room: {
          providerRoomId: quote.providerRoomId ?? null,
          name: quote.name ?? null,
          ratePlanId: quote.ratePlanId ?? null,
          nightlyRate: quote.nightlyRate ?? null,
          currency: quote.currency ?? null,
        },
        provider: {
          type: quote.providerType ?? 'none',
          quoteId: quote.quoteId ?? null,
          quotedAt: new Date(),
        },
      },
    });

    await this.client.inquiryEvent.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: inquiry.hotelId,
        inquiryId: inquiry.id,
        type: 'quoted',
        fromStatus: inquiry.status,
        toStatus: 'quoted',
        actorType: 'system',
      },
    });

    return inquiry;
  }

  listForHotel(
    hotelId: string,
    params: { status?: string; take?: number } = {},
  ): Promise<Inquiry[]> {
    return this.client.inquiry.findMany({
      where: { hotelId, ...(params.status ? { status: params.status } : {}) },
      orderBy: { createdAt: 'desc' },
      take: params.take ?? 50,
    });
  }

  async countByStatus(hotelId: string): Promise<Record<string, number>> {
    const groups = await this.client.inquiry.groupBy({
      by: ['status'],
      where: { hotelId },
      _count: true,
    });
    return Object.fromEntries(groups.map((group) => [group.status, group._count]));
  }
}
