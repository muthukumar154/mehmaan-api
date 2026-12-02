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

  create(input: {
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
    return this.client.inquiry.create({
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
}
