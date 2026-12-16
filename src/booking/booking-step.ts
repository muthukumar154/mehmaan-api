import { Injectable, Logger, Optional } from '@nestjs/common';
import type { ReplyDecision } from '../agent/reply.schema';
import type { Conversation, Hotel } from '../generated/prisma-mongo';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { BookingService } from './booking.service';
import { QuoteService, type StayQuote } from './quote.service';
import { mealPlanLabel, optionLabel } from './meal-plan';
import { money, pickedRoom } from './room-cards';
import { ReservationService } from './direct/reservation.service';
import { requestReceivedText, roomLine } from '../reservations/reservation-messages';

/**
 * The booking buttons, answered without a model:
 *
 *   "Book the <room>"  (Book now on a room card) → booking summary + Confirm / Edit
 *   "Confirm booking"  → the provider's booking link (Complete booking), and the
 *                        front desk is told the guest confirmed
 *   "Edit booking"     → Change dates / Change guests / Change room
 *   "Change room"      → forgets the chosen room; the agents then offer rooms again
 *
 * Anything else, or a tap that no longer fits (no live quote, no summary to
 * confirm), returns null and the turn goes to the agents as usual. Prices in
 * the summary come from a fresh provider quote, never from the model.
 */

export const BOOKING_TAPS = {
  confirm: 'Confirm booking',
  edit: 'Edit booking',
  changeDates: 'Change dates',
  changeGuests: 'Change guests',
  changeRoom: 'Change room',
} as const;

/** Stored on the summary message so Confirm can act on exactly what was shown. */
export interface BookingSummary {
  roomName: string;
  ratePlanName: string | null;
  checkIn: string;
  checkOut: string;
  nights: number;
  adults: number | null;
  children: number | null;
  rooms: number | null;
  nightlyRate: number;
  /** Per room per night including tax, when the provider gives it. */
  nightlyRateInclTax?: number | null;
  total: number | null;
  currency: string;
  rateShown: boolean;
  bookingUrl: string | null;
  /** Mehmaan booking engine ids, so Confirm can request exactly this room and plan. */
  roomTypeId?: string | null;
  ratePlanId?: string | null;
}

export type BookingStep =
  | { kind: 'summary'; decision: ReplyDecision; summary: BookingSummary; quote: StayQuote }
  | { kind: 'confirm'; decision: ReplyDecision; summary: BookingSummary }
  | { kind: 'edit'; decision: ReplyDecision }
  /** Not answered here: clear the room, then let the agents reply. */
  | { kind: 'change_room' };

const SUMMARY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class BookingStepService {
  private readonly logger = new Logger(BookingStepService.name);

  constructor(
    private readonly quotes: QuoteService,
    private readonly bookings: BookingService,
    @Optional() private readonly messages?: MessageRepository,
    @Optional() private readonly reservations?: ReservationService,
  ) {}

  /** Never throws: a problem here sends the turn to the agents instead. */
  async answer(input: {
    hotel: Hotel;
    conversation: Conversation;
    text: string;
  }): Promise<BookingStep | null> {
    try {
      return await this.step(input);
    } catch (error) {
      this.logger.warn(`Booking step failed for ${input.hotel.slug}: ${(error as Error).message}`);
      return null;
    }
  }

  private async step({
    hotel,
    conversation,
    text,
  }: {
    hotel: Hotel;
    conversation: Conversation;
    text: string;
  }): Promise<BookingStep | null> {
    const tap = text.trim();
    const room = pickedRoom(tap);
    if (room) return this.summary(hotel, conversation, room);

    const lower = tap.toLowerCase();
    if (lower === BOOKING_TAPS.changeRoom.toLowerCase()) {
      if (!(await this.lastSummary(conversation))) return null;
      await this.bookings.clearRoom(conversation);
      return { kind: 'change_room' };
    }
    if (lower === BOOKING_TAPS.edit.toLowerCase()) {
      if (!(await this.lastSummary(conversation))) return null;
      return {
        kind: 'edit',
        decision: decision('What would you like to change?', {
          options: [
            BOOKING_TAPS.changeDates,
            BOOKING_TAPS.changeGuests,
            BOOKING_TAPS.changeRoom,
          ].map((title) => ({ title, value: title, description: null })),
          askedQuestion: 'What would you like to change?',
        }),
      };
    }
    if (lower === BOOKING_TAPS.confirm.toLowerCase()) {
      const shown = await this.lastSummaryMessage(conversation);
      if (!shown) return null;
      const summary = shown.summary;
      const requested = await this.requestBooking(hotel, conversation, summary, shown.messageId);
      if (requested) return requested;
      await this.bookings.guestConfirmed(hotel, conversation, {
        roomName: summary.roomName,
        ratePlanName: summary.ratePlanName,
        total: summary.total,
        currency: summary.currency,
        linkSent: Boolean(summary.bookingUrl),
      });
      const reply = summary.bookingUrl
        ? `Thank you! Tap Complete booking to finish and pay on ${hotel.name}'s secure booking page. ` +
          'The room is reserved once the booking is completed there.'
        : `Thank you! I've passed your booking for the ${summary.roomName} to the ${hotel.name} team. ` +
          'They will confirm it with you shortly.';
      return {
        kind: 'confirm',
        summary,
        decision: decision(reply, {
          cta: summary.bookingUrl ? { label: 'Complete booking', url: summary.bookingUrl } : null,
        }),
      };
    }
    return null;
  }

  /** A fresh quote for the tapped room on the stay already collected. */
  private async summary(
    hotel: Hotel,
    conversation: Conversation,
    roomName: string,
  ): Promise<BookingStep | null> {
    const stay = conversation.context?.stay;
    if (!stay?.checkIn || !stay.checkOut || !stay.adults) return null;
    const inquiry = await this.inquiryOf(conversation);
    const quote = await this.quotes.quote(hotel, stay, roomName, inquiry?.childAges ?? null);
    if (!quote?.roomChosen || !quote.quote.roomName) return null;

    const live = quote.quote;
    const nights = nightsBetween(stay.checkIn, stay.checkOut);
    const summary: BookingSummary = {
      roomName: live.roomName!,
      ratePlanName: live.ratePlanName ?? null,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      nights,
      adults: stay.adults ?? null,
      children: stay.children ?? null,
      rooms: stay.rooms ?? null,
      nightlyRate: live.nightlyRate,
      nightlyRateInclTax: live.nightlyRateInclTax ?? null,
      total: live.totalPrice ?? null,
      currency: live.currency,
      rateShown: quote.showRate,
      bookingUrl: live.bookingUrl?.startsWith('https://') ? live.bookingUrl : null,
      ...(live.provider === 'direct'
        ? { roomTypeId: live.providerRoomId ?? null, ratePlanId: live.ratePlanId ?? null }
        : {}),
    };
    return {
      kind: 'summary',
      summary,
      quote,
      decision: decision(summaryText(summary), {
        options: [
          { title: 'Confirm', value: BOOKING_TAPS.confirm, description: null },
          { title: 'Edit', value: BOOKING_TAPS.edit, description: null },
        ],
        booking: { roomType: optionLabel(summary) },
        askedQuestion: 'Confirm the booking?',
      }),
    };
  }

  /** The guest's open enquiry (child ages, contact), or null; never throws. */
  private async inquiryOf(conversation: Conversation) {
    try {
      return await this.bookings.currentInquiry(conversation);
    } catch {
      return null;
    }
  }

  /** The latest summary shown in this conversation, if recent. */
  private async lastSummary(conversation: Conversation): Promise<BookingSummary | null> {
    return (await this.lastSummaryMessage(conversation))?.summary ?? null;
  }

  private async lastSummaryMessage(
    conversation: Conversation,
  ): Promise<{ summary: BookingSummary; messageId: string } | null> {
    const recent = (await this.messages?.recentOutbound(conversation.id)) ?? [];
    for (const message of recent) {
      const summary = readSummary(message.payload);
      if (summary) {
        return Date.now() - message.createdAt.getTime() < SUMMARY_MAX_AGE_MS
          ? { summary, messageId: message.id }
          : null;
      }
    }
    return null;
  }

  /**
   * Confirm on a Mehmaan booking engine room: a booking request that holds the
   * room while the hotel decides. Null when this is not such a room or the
   * engine cannot take requests now, so the older "the team will confirm"
   * path answers instead.
   */
  private async requestBooking(
    hotel: Hotel,
    conversation: Conversation,
    summary: BookingSummary,
    summaryMessageId: string,
  ): Promise<BookingStep | null> {
    if (
      hotel.provider.type !== 'direct' ||
      !this.reservations ||
      !summary.roomTypeId ||
      !summary.ratePlanId ||
      !summary.adults
    ) {
      return null;
    }
    const inquiry = await this.inquiryOf(conversation);
    let result;
    try {
      result = await this.reservations.request(hotel, {
        roomTypeId: summary.roomTypeId,
        ratePlanId: summary.ratePlanId,
        checkIn: summary.checkIn,
        checkOut: summary.checkOut,
        adults: summary.adults,
        children: summary.children ?? 0,
        childAges: inquiry?.childAges ?? null,
        rooms: summary.rooms ?? 1,
        guest: {
          name: inquiry?.guest?.name?.trim() || conversation.contact?.name?.trim() || 'Guest',
          phone:
            inquiry?.guest?.phone?.trim() ||
            conversation.contact?.phone?.trim() ||
            conversation.channelUserId,
          email: inquiry?.guest?.email?.trim() || null,
        },
        specialRequests: inquiry?.specialRequests ?? null,
        source: 'chat',
        conversationId: conversation.id,
        inquiryId: inquiry?.id ?? null,
        leadId: conversation.leadId ?? null,
        // One request per summary shown: a second tap on Confirm is the same request.
        idempotencyKey: `chat:${summaryMessageId}`,
      });
    } catch (error) {
      this.logger.warn(`Booking request failed for ${hotel.slug}: ${(error as Error).message}`);
      return null;
    }

    if (!result.ok) {
      if (result.reason !== 'unavailable' && result.reason !== 'closed') return null;
      return {
        kind: 'edit',
        decision: decision(
          `Sorry, the ${summary.roomName} was just booked for your dates. ` +
            'Tap Change room to see what is still free, or Change dates to try other dates.',
          {
            options: [BOOKING_TAPS.changeRoom, BOOKING_TAPS.changeDates].map((title) => ({
              title,
              value: title,
              description: null,
            })),
            askedQuestion: 'Pick another room or other dates?',
          },
        ),
      };
    }

    const reservation = result.reservation;
    if (result.created) {
      await this.bookings
        .guestConfirmed(hotel, conversation, {
          roomName: roomLine(reservation),
          ratePlanName: summary.ratePlanName,
          total: reservation.total / 100,
          currency: reservation.currency,
          linkSent: false,
        })
        .catch(() => undefined);
    }
    return {
      kind: 'confirm',
      summary,
      decision: decision(requestReceivedText(reservation, hotel.name, hotel.timezone)),
    };
  }
}

// ── text ──────────────────────────────────────────────────────────────────

export function summaryText(summary: BookingSummary): string {
  const guests = [
    summary.adults ? `${summary.adults} adult${summary.adults === 1 ? '' : 's'}` : null,
    summary.children ? `${summary.children} child${summary.children === 1 ? '' : 'ren'}` : null,
    summary.rooms && summary.rooms > 1 ? `${summary.rooms} rooms` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const meal = mealPlanLabel(summary.ratePlanName);
  const lines = [
    'Booking summary',
    `Room: ${summary.roomName}`,
    ...(meal ? [`Meal plan: ${meal}`] : []),
    `Dates: ${formatDate(summary.checkIn)} → ${formatDate(summary.checkOut)}${
      summary.nights ? ` (${summary.nights} night${summary.nights === 1 ? '' : 's'})` : ''
    }`,
    ...(guests ? [`Guests: ${guests}`] : []),
  ];
  if (summary.rateShown) {
    lines.push(
      summary.nightlyRateInclTax != null
        ? `Price: ${money(summary.nightlyRateInclTax, summary.currency)} per night incl. taxes`
        : `Price: ${money(summary.nightlyRate, summary.currency)} per night`,
    );
    if (summary.total) lines.push(`Total: ${money(summary.total, summary.currency)} incl. taxes`);
  } else {
    lines.push('Price: shown on the booking page');
  }
  lines.push('', 'Tap Confirm to continue, or Edit to change anything.');
  return lines.join('\n');
}

export function readSummary(payload: unknown): BookingSummary | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as { bookingSummary?: unknown }).bookingSummary;
  if (!raw || typeof raw !== 'object') return null;
  const summary = raw as Partial<BookingSummary>;
  if (
    !summary.roomName ||
    !summary.checkIn ||
    !summary.checkOut ||
    typeof summary.nightlyRate !== 'number' ||
    !summary.currency
  ) {
    return null;
  }
  return {
    roomName: summary.roomName,
    ratePlanName: summary.ratePlanName ?? null,
    checkIn: summary.checkIn,
    checkOut: summary.checkOut,
    nights: summary.nights ?? nightsBetween(summary.checkIn, summary.checkOut),
    adults: summary.adults ?? null,
    children: summary.children ?? null,
    rooms: summary.rooms ?? null,
    nightlyRate: summary.nightlyRate,
    total: summary.total ?? null,
    currency: summary.currency,
    rateShown: summary.rateShown === true,
    bookingUrl:
      typeof summary.bookingUrl === 'string' && summary.bookingUrl.startsWith('https://')
        ? summary.bookingUrl
        : null,
    nightlyRateInclTax:
      typeof summary.nightlyRateInclTax === 'number' ? summary.nightlyRateInclTax : null,
    roomTypeId: typeof summary.roomTypeId === 'string' ? summary.roomTypeId : null,
    ratePlanId: typeof summary.ratePlanId === 'string' ? summary.ratePlanId : null,
  };
}

function decision(reply: string, extra: Partial<ReplyDecision> = {}): ReplyDecision {
  return {
    reply,
    intent: 'booking',
    confidence: 1,
    needsHuman: false,
    handoffReason: null,
    askedQuestion: null,
    booking: null,
    options: [],
    cta: null,
    bookingForm: null,
    ...extra,
  };
}

function nightsBetween(checkIn: string, checkOut: string): number {
  const ms = Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 86_400_000) : 0;
}

function formatDate(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
}
