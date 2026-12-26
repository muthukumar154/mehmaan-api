import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Order, OrderEvent, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const newId = () => randomUUID().replace(/-/g, '');

/**
 * Shop orders. Status changes are compare-and-set (`moveStatus`): of two
 * people deciding the same order at once, exactly one wins.
 */
@Injectable()
export class OrderRepository {
  private readonly client = mongoClient;

  create(data: Omit<Prisma.OrderCreateInput, 'id' | 'createdAt' | 'updatedAt'>): Promise<Order> {
    return this.client.order.create({ data: { id: newId(), ...data } });
  }

  findById(hotelId: string, id: string): Promise<Order | null> {
    return this.client.order.findFirst({ where: { hotelId, id } });
  }

  findByKey(hotelId: string, idempotencyKey: string): Promise<Order | null> {
    return this.client.order.findFirst({ where: { hotelId, idempotencyKey } });
  }

  /** The highest order number this shop has used, to number the next one. */
  async lastNumber(hotelId: string): Promise<number | null> {
    const last = await this.client.order.findFirst({
      where: { hotelId },
      orderBy: { number: 'desc' },
      select: { number: true },
    });
    return last?.number ?? null;
  }

  list(hotelId: string, statuses: string[] | null, take = 100): Promise<Order[]> {
    return this.client.order.findMany({
      where: { hotelId, ...(statuses ? { status: { in: statuses } } : {}) },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  forConversation(hotelId: string, conversationId: string, take = 5): Promise<Order[]> {
    return this.client.order.findMany({
      where: { hotelId, conversationId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  async counts(hotelId: string): Promise<Record<string, number>> {
    const rows = await this.client.order.groupBy({
      by: ['status'],
      where: { hotelId },
      _count: { _all: true },
    });
    return Object.fromEntries(
      rows.map((row: { status: string; _count: { _all: number } }) => [
        row.status,
        row._count._all,
      ]),
    );
  }

  /** Requests past their deadline, for every shop. */
  listExpired(now: Date, take = 50): Promise<Order[]> {
    return this.client.order.findMany({
      where: { status: 'requested', holdExpiresAt: { lte: now } },
      orderBy: { holdExpiresAt: 'asc' },
      take,
    });
  }

  /** Requests waiting longer than their shop's reminder time, not yet reminded. */
  listUnreminded(createdBefore: Date, take = 50): Promise<Order[]> {
    return this.client.order.findMany({
      where: { status: 'requested', remindedAt: null, createdAt: { lte: createdBefore } },
      orderBy: { createdAt: 'asc' },
      take,
    });
  }

  async markReminded(hotelId: string, id: string, at: Date): Promise<boolean> {
    const { count } = await this.client.order.updateMany({
      where: { hotelId, id, remindedAt: null },
      data: { remindedAt: at },
    });
    return count === 1;
  }

  /** Moves `from` → `to` only if the status is still `from`. False when someone got there first. */
  async moveStatus(
    hotelId: string,
    id: string,
    from: string,
    data: Prisma.OrderUpdateManyMutationInput & { status: string },
  ): Promise<boolean> {
    const { count } = await this.client.order.updateMany({
      where: { hotelId, id, status: from },
      data,
    });
    return count === 1;
  }

  update(hotelId: string, id: string, data: Prisma.OrderUpdateManyMutationInput) {
    return this.client.order.updateMany({ where: { hotelId, id }, data });
  }

  addEvent(data: {
    hotelId: string;
    orderId: string;
    fromStatus: string | null;
    toStatus: string;
    actorType: string;
    actorId?: string | null;
    note?: string | null;
  }): Promise<OrderEvent> {
    return this.client.orderEvent.create({ data: { id: newId(), ...data } });
  }

  listEvents(orderId: string): Promise<OrderEvent[]> {
    return this.client.orderEvent.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
  }
}
