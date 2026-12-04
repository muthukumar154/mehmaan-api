import { Injectable, Logger } from '@nestjs/common';
import type { Conversation, Hotel, Inquiry } from '../generated/prisma-mongo';
import { MailService } from '../mail/mail.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { InquiryRepository } from '../prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../prisma/mongo/repositories/lead.repository';
import {
  type BookingField,
  type StaySlots,
  hasAnySlot,
  missingBookingFields,
  mergeStay,
} from './stay';

/**
 * Turns the model's booking extraction into a durable inquiry.
 *
 * One inquiry per conversation: the same guest adding a room count two
 * messages later must extend the enquiry, not create a second one for the
 * sales team to reconcile. The repository lookup is by conversation id rather
 * than the cached `conversation.inquiryId`, so a turn that died between
 * creating the inquiry and linking it is still recovered.
 *
 * Never prices, never availability: this milestone only records what the guest
 * asked for and lets staff confirm. A room name is stored because the guest
 * chose one from the knowledge base; a rate is not.
 */

export interface BookingSlotsInput extends Partial<StaySlots> {
  roomType?: string | null;
}

export interface BookingCapture {
  inquiryId: string;
  status: string;
  stay: StaySlots;
  missing: BookingField[];
  roomName: string | null;
  /** Slots the model supplied that were unusable (bad date, impossible range). */
  rejected: string[];
  created: boolean;
}

const OPEN_STATUSES = new Set(['collecting', 'waiting_user', 'quoted']);

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly inquiries: InquiryRepository,
    private readonly conversations: ConversationRepository,
    private readonly leads: LeadRepository,
    private readonly mail: MailService,
  ) {}

  /**
   * Records booking progress for one turn.
   *
   * Returns null when the message is not about a stay and no enquiry exists,
   * so ordinary questions never create sales records.
   */
  async capture(input: {
    hotel: Hotel;
    conversation: Conversation;
    slots: BookingSlotsInput | null | undefined;
    intent: string;
    /** Today at the hotel, YYYY-MM-DD. */
    today: string;
  }): Promise<BookingCapture | null> {
    const { hotel, conversation } = input;
    const incomingHasSlots = hasAnySlot({
      checkIn: input.slots?.checkIn ?? null,
      checkOut: input.slots?.checkOut ?? null,
      adults: input.slots?.adults ?? null,
      children: input.slots?.children ?? null,
      rooms: input.slots?.rooms ?? null,
    });

    const existing = await this.findLatest(conversation);
    const open = existing && OPEN_STATUSES.has(existing.status) ? existing : null;

    if (!incomingHasSlots && input.intent !== 'booking' && !open) return null;

    const previousStay = toSlots(open?.stay);
    const { stay, rejected } = mergeStay(previousStay, input.slots ?? null, input.today);
    const missing = missingBookingFields(stay);
    const roomName = clean(input.slots?.roomType) ?? open?.room?.name ?? null;
    const guest = guestOf(conversation);

    let inquiry = open;
    let created = false;

    if (!inquiry) {
      const leadId = await this.ensureLead(hotel, conversation);
      if (!leadId) {
        this.logger.warn(`No lead for conversation ${conversation.id}; inquiry not recorded.`);
        return null;
      }

      inquiry = await this.inquiries.create({
        hotelId: hotel.id,
        leadId,
        conversationId: conversation.id,
        stay,
        guest,
        room: roomName ? { name: roomName } : null,
      });
      await this.conversations.update(conversation.id, { inquiryId: inquiry.id });
      conversation.inquiryId = inquiry.id;
      conversation.leadId = leadId;
      created = true;
    } else {
      const updated = await this.inquiries.updateStay(inquiry.id, { stay, roomName, guest });
      if (updated) inquiry = updated;
    }

    // Only the two working statuses move; a quoted or closed inquiry keeps its
    // status even if the guest revises the dates, which is for staff to handle.
    let status = inquiry.status;
    const previousStatus = status;
    const desired = missing.length ? 'collecting' : 'waiting_user';
    if (status === 'collecting' || status === 'waiting_user') {
      if (status !== desired) {
        const moved = await this.inquiries.transition({
          inquiryId: inquiry.id,
          toStatus: desired,
          actorType: 'system',
          payload: { missing, stay: stay as unknown as Record<string, string | number | null> },
        });
        if (moved) {
          inquiry = moved;
          status = moved.status;
        }
      }
    }

    // The enquiry is only worth an email once it is complete: the first turn of
    // "room chahiye" would otherwise page the front desk with no dates at all.
    if (status === 'waiting_user' && previousStatus !== 'waiting_user') {
      await this.notify(hotel, conversation, inquiry);
    }

    return {
      inquiryId: inquiry.id,
      status,
      stay,
      missing,
      roomName,
      rejected,
      created,
    };
  }

  /**
   * Emails the front desk. A notification failure is not the guest's problem:
   * the inquiry is already durable and the row can be re-queued by staff.
   */
  private async notify(hotel: Hotel, conversation: Conversation, inquiry: Inquiry): Promise<void> {
    try {
      await this.mail.notifyInquiry({
        hotel,
        inquiry,
        channel: conversation.channel,
        guestUsername: conversation.contact?.username ?? null,
      });
    } catch (error) {
      this.logger.warn(
        `Enquiry email failed for inquiry ${inquiry.id}: ${(error as Error).message}`,
      );
    }
  }

  private async findLatest(conversation: Conversation): Promise<Inquiry | null> {
    if (conversation.inquiryId) {
      const linked = await this.inquiries.findById(conversation.inquiryId);
      if (linked) return linked;
    }
    return this.inquiries.findLatestByConversation(conversation.id);
  }

  /**
   * Web chat has no lead yet, unlike WhatsApp whose inbound service creates one
   * on the first message. An inquiry needs a lead, so create the missing link
   * here rather than refusing a booking from the widget.
   */
  private async ensureLead(hotel: Hotel, conversation: Conversation): Promise<string | null> {
    if (conversation.leadId) return conversation.leadId;

    try {
      const existing = await this.leads.findByConversation(conversation.id);
      const lead =
        existing ??
        (await this.leads.create({
          hotelId: hotel.id,
          conversationId: conversation.id,
          phone: guestPhone(conversation),
          name: conversation.contact?.name ?? null,
          username: conversation.contact?.username ?? null,
          source: conversation.channel,
          status: 'new',
        }));

      await this.conversations.update(conversation.id, { leadId: lead.id });
      return lead.id;
    } catch (error) {
      this.logger.warn(`Lead lookup failed for ${conversation.id}: ${(error as Error).message}`);
      return null;
    }
  }
}

export function toSlots(stay: StaySlots | null | undefined): StaySlots {
  return {
    checkIn: stay?.checkIn ?? null,
    checkOut: stay?.checkOut ?? null,
    adults: stay?.adults ?? null,
    children: stay?.children ?? null,
    rooms: stay?.rooms ?? null,
  };
}

function guestOf(conversation: Conversation): {
  name: string | null;
  phone: string | null;
  email: string | null;
} {
  return {
    name: conversation.contact?.name ?? null,
    phone: guestPhone(conversation),
    email: null,
  };
}

function guestPhone(conversation: Conversation): string | null {
  const contactPhone = clean(conversation.contact?.phone);
  if (contactPhone) return contactPhone;
  // On WhatsApp the channel id is the phone number (no plus sign).
  return conversation.channel === 'whatsapp' ? clean(conversation.channelUserId) : null;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
