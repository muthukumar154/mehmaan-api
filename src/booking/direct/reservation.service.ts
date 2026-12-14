import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Hotel, Reservation, ReservationEvent } from '../../generated/prisma-mongo';
import {
  CalendarRepository,
  RoomSetupRepository,
} from '../../prisma/mongo/repositories/direct-booking.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { InquiryRepository } from '../../prisma/mongo/repositories/inquiry.repository';
import { ReservationRepository } from '../../prisma/mongo/repositories/reservation.repository';
import { RealtimeService } from '../../realtime/realtime.service';
import { todayIn } from '../stay';
import { addDays, daysBetween, isValidDate, nightsOf } from './dates';
import { childAgesFor, splitGuests } from './direct-quote';
import { capacityProblem } from './guests';
import { readPolicy } from './policy';
import { priceRoom, sumRooms, type NightOverride } from './pricing';
import {
  transitionFor,
  type InventoryEffect,
  type ReservationAction,
  type ReservationActor,
  type ReservationStatus,
} from './reservation-state';

/**
 * Booking requests of the Mehmaan booking engine.
 *
 * A guest's Confirm creates a `requested` reservation and holds the rooms on
 * every night of the stay at once, so the calendar and the room cards show
 * them as taken while staff decide. Staff accept (held → booked) or reject
 * (held → free); a request nobody decides in time expires and frees its rooms.
 *
 * Mongo has no multi-document transactions here, so each step is a single
 * conditional update and a failed step undoes the ones before it: a night
 * that cannot be held releases the nights already held, and a reservation
 * that cannot be stored releases all of them.
 */

export interface BookingRequestInput {
  roomTypeId: string;
  ratePlanId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  childAges: number[] | null;
  rooms: number;
  guest: { name: string; phone: string; email: string | null };
  specialRequests?: string | null;
  source: 'chat' | 'public';
  conversationId?: string | null;
  inquiryId?: string | null;
  leadId?: string | null;
  /** Same key, same request: a double tap or a retried job returns the first one. */
  idempotencyKey: string;
}

export type BookingRequestResult =
  | { ok: true; reservation: Reservation; created: boolean }
  | {
      ok: false;
      reason: 'disabled' | 'invalid_stay' | 'not_bookable' | 'capacity' | 'closed' | 'unavailable';
    };

export interface DecisionActor {
  type: ReservationActor;
  id?: string | null;
}

export interface Decision {
  reservation: Reservation;
  from: ReservationStatus;
  to: ReservationStatus;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function reservationCode(): string {
  const bytes = randomBytes(6);
  return `MH-${[...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')}`;
}

@Injectable()
export class ReservationService {
  private readonly logger = new Logger(ReservationService.name);

  constructor(
    private readonly reservations: ReservationRepository,
    private readonly rooms: RoomSetupRepository,
    private readonly calendar: CalendarRepository,
    private readonly hotels: HotelRepository,
    @Optional() private readonly inquiries?: InquiryRepository,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  // ── Requests ──────────────────────────────────────────────────────────

  async request(hotel: Hotel, input: BookingRequestInput): Promise<BookingRequestResult> {
    const existing = await this.reservations.findByIdempotencyKey(hotel.id, input.idempotencyKey);
    if (existing) return { ok: true, reservation: existing, created: false };

    const policy = readPolicy(hotel);
    if (!policy.enabled) return { ok: false, reason: 'disabled' };

    const today = todayIn(hotel.timezone);
    const nights =
      isValidDate(input.checkIn) && isValidDate(input.checkOut)
        ? nightsOf(input.checkIn, input.checkOut)
        : [];
    if (
      !nights.length ||
      nights.length > policy.maxNights ||
      input.checkIn < today ||
      daysBetween(today, input.checkIn) > policy.bookingWindowDays ||
      input.rooms < 1 ||
      input.rooms > policy.maxRoomsPerBooking ||
      input.adults < input.rooms
    ) {
      return { ok: false, reason: 'invalid_stay' };
    }

    const [roomType, plan] = await Promise.all([
      this.rooms.findRoomType(hotel.id, input.roomTypeId),
      this.rooms.findRatePlan(hotel.id, input.ratePlanId),
    ]);
    if (!roomType?.active || !plan?.active || plan.roomTypeId !== roomType.id) {
      return { ok: false, reason: 'not_bookable' };
    }

    const parties = splitGuests(
      input.adults,
      childAgesFor(input.children, input.childAges, policy),
      input.rooms,
    );
    if (parties.some((party) => capacityProblem(party, roomType, policy.child))) {
      return { ok: false, reason: 'capacity' };
    }

    const rateDays = await this.calendar.listRateDays(
      hotel.id,
      [plan.id],
      input.checkIn,
      addDays(input.checkOut, -1),
    );
    const overrides = new Map<string, NightOverride>(rateDays.map((d) => [d.date, d]));

    const rooms = [];
    for (const party of parties) {
      const priced = priceRoom({
        plan,
        overrides,
        baseOccupancy: roomType.baseOccupancy,
        childPolicy: policy.child,
        guests: party,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
      });
      if (!priced.ok) return { ok: false, reason: 'closed' };
      rooms.push({
        roomTypeId: roomType.id,
        ratePlanId: plan.id,
        roomTypeName: roomType.name,
        ratePlanName: plan.name,
        mealPlan: plan.mealPlan,
        adults: party.adults,
        children: party.childAges.length,
        childAges: party.childAges,
        nights: priced.room.nights,
        subtotal: priced.room.subtotal,
        tax: priced.room.tax,
        total: priced.room.total,
      });
    }
    const totals = sumRooms(rooms);

    // Hold every night, or none.
    const held: string[] = [];
    for (const date of nights) {
      const row = await this.calendar.ensureInventoryDay(
        hotel.id,
        roomType.id,
        date,
        roomType.totalUnits,
      );
      if (!(await this.calendar.moveRooms(row.id, 'hold', input.rooms))) {
        await this.undoHolds(held, input.rooms);
        return { ok: false, reason: 'unavailable' };
      }
      held.push(row.id);
    }

    const now = new Date();
    let reservation: Reservation | null = null;
    try {
      for (let attempt = 0; attempt < 3 && !reservation; attempt++) {
        try {
          reservation = await this.reservations.create({
            hotelId: hotel.id,
            code: reservationCode(),
            status: 'requested',
            source: input.source,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            guest: input.guest,
            specialRequests: input.specialRequests ?? null,
            rooms,
            subtotal: totals.subtotal,
            tax: totals.tax,
            total: totals.total,
            currency: 'INR',
            policySnapshot: {
              cancellation: plan.cancellation,
              child: policy.child,
              checkInTime: policy.checkInTime,
              checkOutTime: policy.checkOutTime,
              gstin: policy.gstin,
              legalName: policy.legalName,
            },
            holdExpiresAt: new Date(now.getTime() + policy.holdHours * 60 * 60 * 1000),
            guestTokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
            idempotencyKey: input.idempotencyKey,
            inquiryId: input.inquiryId ?? null,
            leadId: input.leadId ?? null,
            conversationId: input.conversationId ?? null,
          });
        } catch (error) {
          // The same request stored concurrently: keep that one.
          const raced = await this.reservations.findByIdempotencyKey(
            hotel.id,
            input.idempotencyKey,
          );
          if (raced) {
            await this.undoHolds(held, input.rooms);
            return { ok: true, reservation: raced, created: false };
          }
          // Otherwise most likely a code collision: try a new code.
          if (attempt === 2) throw error;
        }
      }
    } catch (error) {
      await this.undoHolds(held, input.rooms);
      throw error;
    }
    if (!reservation) {
      await this.undoHolds(held, input.rooms);
      throw new Error('Reservation could not be stored');
    }

    await this.reservations.addEvent({
      hotelId: hotel.id,
      reservationId: reservation.id,
      fromStatus: null,
      toStatus: 'requested',
      actorType: 'guest',
    });
    this.publish(reservation);
    this.logger.log(
      `Booking request ${reservation.code} for ${hotel.slug}: ${roomType.name}, ${input.checkIn}→${input.checkOut}, ${input.rooms} room(s)`,
    );
    return { ok: true, reservation, created: true };
  }

  // ── Decisions ─────────────────────────────────────────────────────────

  async decide(
    hotel: Hotel,
    id: string,
    action: ReservationAction,
    actor: DecisionActor,
    note?: string | null,
  ): Promise<Decision> {
    const reservation = await this.reservations.findById(hotel.id, id);
    if (!reservation) throw new NotFoundException('Booking not found.');

    const from = reservation.status as ReservationStatus;
    const move = transitionFor(action, from, actor.type, {
      today: todayIn(hotel.timezone),
      checkIn: reservation.checkIn,
    });
    if (!move.ok) {
      const messages = {
        not_allowed: `A ${from.replace('_', ' ')} booking cannot be changed this way.`,
        too_early: 'This can only be done from the check-in date.',
        too_late: 'This can only be done before the check-in date.',
      };
      throw new BadRequestException({ code: move.reason, message: messages[move.reason] });
    }

    const decidedAt = new Date();
    const moved = await this.reservations.moveStatus(hotel.id, id, from, {
      status: move.to,
      decidedBy: actor.id ?? null,
      decisionNote: note?.trim() || null,
      decidedAt,
    });
    if (!moved) {
      throw new ConflictException({
        code: 'already_decided',
        message: 'Someone else changed this booking just now. Refresh to see it.',
      });
    }

    await this.applyInventory(reservation, move.inventory);
    await this.reservations.addEvent({
      hotelId: hotel.id,
      reservationId: id,
      fromStatus: from,
      toStatus: move.to,
      actorType: actor.type,
      actorId: actor.id ?? null,
      note: note?.trim() || null,
    });
    if (move.to === 'confirmed' && reservation.inquiryId && this.inquiries) {
      await this.inquiries
        .transition({
          inquiryId: reservation.inquiryId,
          toStatus: 'won',
          actorType: actor.type === 'staff' ? 'staff' : 'system',
          actorId: actor.id ?? null,
          payload: { reservationCode: reservation.code },
        })
        .catch((error: Error) =>
          this.logger.warn(`Enquiry not marked won for ${reservation.code}: ${error.message}`),
        );
    }

    const updated = (await this.reservations.findById(hotel.id, id)) ?? reservation;
    this.publish(updated);
    return { reservation: updated, from, to: move.to };
  }

  /** Expires every request whose hold ran out; returns what was expired. */
  async expireDue(now = new Date()): Promise<Array<Decision & { hotel: Hotel }>> {
    const due = await this.reservations.listExpired(now);
    const expired: Array<Decision & { hotel: Hotel }> = [];
    for (const reservation of due) {
      const hotel = await this.hotels.findById(reservation.hotelId);
      if (!hotel) continue;
      try {
        expired.push({
          hotel,
          ...(await this.decide(hotel, reservation.id, 'expire', { type: 'system' })),
        });
      } catch (error) {
        // Decided by staff in the meantime: nothing to expire.
        if (!(error instanceof ConflictException)) {
          this.logger.warn(`Expiring ${reservation.code} failed: ${(error as Error).message}`);
        }
      }
    }
    return expired;
  }

  // ── Reading ───────────────────────────────────────────────────────────

  async list(hotel: Hotel, status?: string) {
    const [reservations, byStatus] = await Promise.all([
      this.reservations.list(hotel.id, { status }),
      this.reservations.countByStatus(hotel.id),
    ]);
    return { reservations, byStatus };
  }

  async get(
    hotel: Hotel,
    id: string,
  ): Promise<{ reservation: Reservation; events: ReservationEvent[] }> {
    const reservation = await this.reservations.findById(hotel.id, id);
    if (!reservation) throw new NotFoundException('Booking not found.');
    return { reservation, events: await this.reservations.listEvents(id) };
  }

  // ── Inventory ─────────────────────────────────────────────────────────

  private async applyInventory(reservation: Reservation, effect: InventoryEffect) {
    if (effect === 'none') return;
    const byRoomType = new Map<string, number>();
    for (const room of reservation.rooms) {
      byRoomType.set(room.roomTypeId, (byRoomType.get(room.roomTypeId) ?? 0) + 1);
    }
    for (const [roomTypeId, count] of byRoomType) {
      const roomType = await this.rooms.findRoomType(reservation.hotelId, roomTypeId);
      for (const date of nightsOf(reservation.checkIn, reservation.checkOut)) {
        const row = await this.calendar.ensureInventoryDay(
          reservation.hotelId,
          roomTypeId,
          date,
          roomType?.totalUnits ?? 0,
        );
        if (!(await this.calendar.moveRooms(row.id, effect, count))) {
          // The counts were changed by hand (e.g. the room type deleted and
          // re-added); log it rather than undo a decision staff already made.
          this.logger.warn(
            `Inventory ${effect} skipped for ${reservation.code} on ${date}: counts do not allow it`,
          );
        }
      }
    }
  }

  private async undoHolds(rowIds: string[], rooms: number) {
    for (const rowId of rowIds) {
      await this.calendar.moveRooms(rowId, 'release_held', rooms).catch((error: Error) => {
        this.logger.error(`Could not release a hold on inventory ${rowId}: ${error.message}`);
      });
    }
  }

  private publish(reservation: Reservation) {
    this.realtime?.publish({
      type: 'reservation.updated',
      hotelId: reservation.hotelId,
      conversationId: reservation.conversationId ?? '',
    });
  }
}
