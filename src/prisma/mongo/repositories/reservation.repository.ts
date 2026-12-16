import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma, Reservation, ReservationEvent } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const newId = () => randomUUID().replace(/-/g, '');

/**
 * Booking requests and confirmed bookings of the direct booking engine, and
 * their status history. Every query is scoped by hotelId.
 *
 * Status changes are compare-and-set (`moveStatus`): of two staff members
 * deciding the same request at once, exactly one wins.
 */
@Injectable()
export class ReservationRepository {
  private readonly client = mongoClient;

  create(data: Omit<Prisma.ReservationCreateInput, 'id' | 'createdAt' | 'updatedAt'>) {
    return this.client.reservation.create({ data: { id: newId(), ...data } });
  }

  findById(hotelId: string, id: string): Promise<Reservation | null> {
    return this.client.reservation.findFirst({ where: { hotelId, id } });
  }

  findByIdempotencyKey(hotelId: string, idempotencyKey: string): Promise<Reservation | null> {
    return this.client.reservation.findFirst({ where: { hotelId, idempotencyKey } });
  }

  list(hotelId: string, params: { status?: string; take?: number } = {}): Promise<Reservation[]> {
    return this.client.reservation.findMany({
      where: { hotelId, ...(params.status ? { status: params.status } : {}) },
      orderBy: [{ createdAt: 'desc' }],
      take: params.take ?? 200,
    });
  }

  async countByStatus(hotelId: string): Promise<Record<string, number>> {
    const groups = await this.client.reservation.groupBy({
      by: ['status'],
      where: { hotelId },
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  }

  /** Requests whose hold ran out, across hotels, oldest first. */
  listExpired(now: Date, take = 50): Promise<Reservation[]> {
    return this.client.reservation.findMany({
      where: { status: 'requested', holdExpiresAt: { lte: now } },
      orderBy: { holdExpiresAt: 'asc' },
      take,
    });
  }

  /** Moves `from` → `to` only if the status is still `from`. False when someone got there first. */
  async moveStatus(
    hotelId: string,
    id: string,
    from: string,
    data: Prisma.ReservationUpdateManyMutationInput & { status: string },
  ): Promise<boolean> {
    const result = await this.client.reservation.updateMany({
      where: { hotelId, id, status: from },
      data,
    });
    return result.count === 1;
  }

  addEvent(data: {
    hotelId: string;
    reservationId: string;
    fromStatus: string | null;
    toStatus: string;
    actorType: string;
    actorId?: string | null;
    note?: string | null;
  }): Promise<ReservationEvent> {
    return this.client.reservationEvent.create({ data: { id: newId(), ...data } });
  }

  listEvents(reservationId: string): Promise<ReservationEvent[]> {
    return this.client.reservationEvent.findMany({
      where: { reservationId },
      orderBy: { createdAt: 'asc' },
    });
  }
}
