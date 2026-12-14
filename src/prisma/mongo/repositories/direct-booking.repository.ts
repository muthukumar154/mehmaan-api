import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  InventoryDay,
  Prisma,
  RateDay,
  RatePlan,
  RoomType,
} from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const newId = () => randomUUID().replace(/-/g, '');

/** Statuses whose reservations still hold or use rooms. */
const LIVE_STATUSES = ['requested', 'confirmed'];

/**
 * Room types and rate plans of the direct booking engine. Every query is
 * scoped by hotelId so one hotel can never read or edit another's setup.
 */
@Injectable()
export class RoomSetupRepository {
  private readonly client = mongoClient;

  listRoomTypes(hotelId: string): Promise<RoomType[]> {
    return this.client.roomType.findMany({
      where: { hotelId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  findRoomType(hotelId: string, id: string): Promise<RoomType | null> {
    return this.client.roomType.findFirst({ where: { hotelId, id } });
  }

  findRoomTypeBySlug(hotelId: string, slug: string): Promise<RoomType | null> {
    return this.client.roomType.findFirst({ where: { hotelId, slug } });
  }

  createRoomType(
    data: Omit<Prisma.RoomTypeCreateInput, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<RoomType> {
    return this.client.roomType.create({ data: { id: newId(), ...data } });
  }

  updateRoomType(id: string, data: Prisma.RoomTypeUpdateInput): Promise<RoomType> {
    return this.client.roomType.update({ where: { id }, data });
  }

  /** Removes a room type with its plans, price overrides and inventory rows. */
  async deleteRoomType(hotelId: string, id: string): Promise<void> {
    const plans = await this.client.ratePlan.findMany({
      where: { hotelId, roomTypeId: id },
      select: { id: true },
    });
    const planIds = plans.map((p) => p.id);
    await this.client.rateDay.deleteMany({ where: { hotelId, ratePlanId: { in: planIds } } });
    await this.client.ratePlan.deleteMany({ where: { hotelId, roomTypeId: id } });
    await this.client.inventoryDay.deleteMany({ where: { hotelId, roomTypeId: id } });
    await this.client.roomType.deleteMany({ where: { hotelId, id } });
  }

  listRatePlans(hotelId: string): Promise<RatePlan[]> {
    return this.client.ratePlan.findMany({
      where: { hotelId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  findRatePlan(hotelId: string, id: string): Promise<RatePlan | null> {
    return this.client.ratePlan.findFirst({ where: { hotelId, id } });
  }

  createRatePlan(
    data: Omit<Prisma.RatePlanCreateInput, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<RatePlan> {
    return this.client.ratePlan.create({ data: { id: newId(), ...data } });
  }

  updateRatePlan(id: string, data: Prisma.RatePlanUpdateInput): Promise<RatePlan> {
    return this.client.ratePlan.update({ where: { id }, data });
  }

  async deleteRatePlan(hotelId: string, id: string): Promise<void> {
    await this.client.rateDay.deleteMany({ where: { hotelId, ratePlanId: id } });
    await this.client.ratePlan.deleteMany({ where: { hotelId, id } });
  }

  /** Live (requested or confirmed) reservations that use a room type or plan. */
  countLiveReservations(
    hotelId: string,
    ref: { roomTypeId: string } | { ratePlanId: string },
  ): Promise<number> {
    return this.client.reservation.count({
      where: { hotelId, status: { in: LIVE_STATUSES }, rooms: { some: ref } },
    });
  }
}

export interface InventoryCounts {
  held: number;
  booked: number;
  blocked: number;
}

/** Per-night price overrides and room inventory. */
@Injectable()
export class CalendarRepository {
  private readonly client = mongoClient;

  listRateDays(
    hotelId: string,
    ratePlanIds: string[],
    from: string,
    to: string,
  ): Promise<RateDay[]> {
    if (!ratePlanIds.length) return Promise.resolve([]);
    return this.client.rateDay.findMany({
      where: { hotelId, ratePlanId: { in: ratePlanIds }, date: { gte: from, lte: to } },
    });
  }

  /** Writes the given fields for each date; `null` clears an override. */
  async upsertRateDays(
    hotelId: string,
    ratePlanId: string,
    dates: string[],
    fields: {
      price?: number | null;
      extraAdultPrice?: number | null;
      childPrice?: number | null;
      closed?: boolean;
    },
  ): Promise<void> {
    for (const date of dates) {
      await this.client.rateDay.upsert({
        where: { ratePlanId_date: { ratePlanId, date } },
        create: { id: newId(), hotelId, ratePlanId, date, ...fields },
        update: fields,
      });
    }
    // Rows with no override left carry no information.
    await this.client.rateDay.deleteMany({
      where: {
        hotelId,
        ratePlanId,
        date: { in: dates },
        price: null,
        extraAdultPrice: null,
        childPrice: null,
        closed: false,
      },
    });
  }

  listInventory(
    hotelId: string,
    roomTypeIds: string[],
    from: string,
    to: string,
  ): Promise<InventoryDay[]> {
    if (!roomTypeIds.length) return Promise.resolve([]);
    return this.client.inventoryDay.findMany({
      where: { hotelId, roomTypeId: { in: roomTypeIds }, date: { gte: from, lte: to } },
    });
  }

  /** Inventory rows of a room type from `from` on. */
  listInventoryFrom(hotelId: string, roomTypeId: string, from: string): Promise<InventoryDay[]> {
    return this.client.inventoryDay.findMany({
      where: { hotelId, roomTypeId, date: { gte: from } },
    });
  }

  /** The row for one night, created at `total` when the night has none yet. */
  async ensureInventoryDay(
    hotelId: string,
    roomTypeId: string,
    date: string,
    total: number,
  ): Promise<InventoryDay> {
    const existing = await this.client.inventoryDay.findUnique({
      where: { roomTypeId_date: { roomTypeId, date } },
    });
    if (existing) return existing;
    try {
      return await this.client.inventoryDay.create({
        data: { id: newId(), hotelId, roomTypeId, date, total, available: total },
      });
    } catch {
      // Created concurrently: the unique index kept one row; read it.
      return this.client.inventoryDay.findUniqueOrThrow({
        where: { roomTypeId_date: { roomTypeId, date } },
      });
    }
  }

  /**
   * Moves `rooms` rooms of one night between the counters, atomically and
   * only if the counts allow it (one document, one conditional update):
   *   hold           available → held      (a new booking request)
   *   book           held → booked         (staff accepted)
   *   release_held   held → available      (rejected, expired, cancelled)
   *   release_booked booked → available    (a confirmed booking cancelled)
   * False when the night no longer has the rooms (sold out, or already moved).
   */
  async moveRooms(
    rowId: string,
    move: 'hold' | 'book' | 'release_held' | 'release_booked',
    rooms: number,
  ): Promise<boolean> {
    const n = rooms;
    const plan: Record<
      typeof move,
      { where: Prisma.InventoryDayWhereInput; data: Prisma.InventoryDayUpdateManyMutationInput }
    > = {
      hold: {
        where: { available: { gte: n } },
        data: { held: { increment: n }, available: { decrement: n } },
      },
      book: {
        where: { held: { gte: n } },
        data: { held: { decrement: n }, booked: { increment: n } },
      },
      release_held: {
        where: { held: { gte: n } },
        data: { held: { decrement: n }, available: { increment: n } },
      },
      release_booked: {
        where: { booked: { gte: n } },
        data: { booked: { decrement: n }, available: { increment: n } },
      },
    };
    const result = await this.client.inventoryDay.updateMany({
      where: { id: rowId, ...plan[move].where },
      data: plan[move].data,
    });
    return result.count === 1;
  }

  /**
   * Sets a row's total and blocked counts, recomputing `available`. Only
   * succeeds if held/booked/blocked are still what the caller read, so a
   * hold taken in between is never overwritten. Returns false on a race.
   */
  async setCounts(row: InventoryDay, next: { total: number; blocked: number }): Promise<boolean> {
    const available = next.total - row.held - row.booked - next.blocked;
    if (available < 0) return false;
    const result = await this.client.inventoryDay.updateMany({
      where: { id: row.id, held: row.held, booked: row.booked, blocked: row.blocked },
      data: { total: next.total, blocked: next.blocked, available },
    });
    return result.count === 1;
  }
}
