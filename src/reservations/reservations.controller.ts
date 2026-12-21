import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel, Reservation } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import { ReservationService } from '../booking/direct/reservation.service';
import { RESERVATION_STATUSES, type ReservationAction } from '../booking/direct/reservation-state';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { ReservationNotifier } from './reservation-notifier.service';

const decisionBody = z
  .object({ note: z.string().trim().max(500).nullish() })
  .strict()
  .default({});

const ACTIONS: Record<string, ReservationAction> = {
  accept: 'accept',
  reject: 'reject',
  cancel: 'cancel',
  'no-show': 'no_show',
  complete: 'complete',
};

/**
 * Booking requests and bookings of the Mehmaan booking engine, for the hotel
 * team: see what guests asked for, accept or reject, and later cancel or
 * close a booking. Every decision is audited and the guest is told in chat.
 */
@Controller('api/hotels/:slug/reservations')
@HotelScoped()
@ForIndustry('hotel')
export class ReservationsController {
  constructor(
    private readonly reservations: ReservationService,
    private readonly notifier: ReservationNotifier,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('reservation:read')
  async list(@CurrentHotel() hotel: Hotel, @Query('status') status?: string) {
    const wanted = RESERVATION_STATUSES.find((s) => s === status);
    const { reservations, byStatus } = await this.reservations.list(hotel, wanted);
    return { reservations: reservations.map(view), byStatus };
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('reservation:read')
  async get(@CurrentHotel() hotel: Hotel, @Param('id') id: string) {
    const { reservation, events } = await this.reservations.get(hotel, id);
    return {
      reservation: view(reservation),
      events: events.map((e) => ({
        fromStatus: e.fromStatus ?? null,
        toStatus: e.toStatus,
        actorType: e.actorType,
        note: e.note ?? null,
        at: e.createdAt,
      })),
    };
  }

  @Post(':id/:action')
  @HttpCode(200)
  @RequirePermission('reservation:decide')
  async decide(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('action') actionParam: string,
    @Body(new ZodPipe(decisionBody, 'decision')) body: z.infer<typeof decisionBody>,
  ) {
    const action = ACTIONS[actionParam];
    if (!action) throw new NotFoundException('Unknown action.');
    const note = body.note ?? null;
    const decision = await this.reservations.decide(
      hotel,
      id,
      action,
      { type: 'staff', id: actor.userId },
      note,
    );
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: `reservation.${action}`,
      targetType: 'reservation',
      targetId: id,
      metadata: {
        code: decision.reservation.code,
        from: decision.from,
        to: decision.to,
        note,
      },
    });
    const guestNotice = await this.notifier.tellGuest(hotel, decision.reservation, note);
    return { reservation: view(decision.reservation), guestNotice };
  }
}

/** What the dashboard shows. The guest token hash and idempotency key stay server-side. */
function view(r: Reservation) {
  return {
    id: r.id,
    code: r.code,
    status: r.status,
    source: r.source,
    checkIn: r.checkIn,
    checkOut: r.checkOut,
    guest: r.guest,
    specialRequests: r.specialRequests ?? null,
    rooms: r.rooms.map((room) => ({
      roomTypeId: room.roomTypeId,
      roomTypeName: room.roomTypeName,
      ratePlanName: room.ratePlanName,
      mealPlan: room.mealPlan,
      adults: room.adults,
      children: room.children,
      childAges: room.childAges,
      subtotal: room.subtotal,
      tax: room.tax,
      total: room.total,
    })),
    subtotal: r.subtotal,
    tax: r.tax,
    total: r.total,
    currency: r.currency,
    checkInTime: r.policySnapshot.checkInTime,
    checkOutTime: r.policySnapshot.checkOutTime,
    cancellation: r.policySnapshot.cancellation,
    holdExpiresAt: r.holdExpiresAt,
    conversationId: r.conversationId ?? null,
    inquiryId: r.inquiryId ?? null,
    decisionNote: r.decisionNote ?? null,
    decidedAt: r.decidedAt ?? null,
    createdAt: r.createdAt,
  };
}
