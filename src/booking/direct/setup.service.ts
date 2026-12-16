import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Hotel, InventoryDay, RatePlan, RoomType } from '../../generated/prisma-mongo';
import { ConfigService } from '../../config/config.service';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import {
  CalendarRepository,
  RoomSetupRepository,
} from '../../prisma/mongo/repositories/direct-booking.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { todayIn } from '../stay';
import { addDays, daysBetween, nightsOf, weekdayOf } from './dates';
import { readPolicy, type BookingPolicy } from './policy';

export const SETUP_LIMITS = {
  roomTypes: 30,
  ratePlansPerRoomType: 8,
  photos: 12,
  amenities: 30,
  /** Nights shown by one calendar request. */
  calendarNights: 62,
  /** Nights changed by one bulk edit. */
  bulkNights: 366,
} as const;

export interface RoomTypeInput {
  name: string;
  description: string | null;
  photoFileIds: string[];
  baseOccupancy: number;
  maxAdults: number;
  maxChildren: number;
  maxOccupancy: number;
  totalUnits: number;
  bedType: string | null;
  sizeSqft: number | null;
  amenities: string[];
  active: boolean;
}

export interface CancellationInput {
  nonRefundable: boolean;
  tiers: Array<{ daysBefore: number; chargeType: 'percent' | 'nights'; value: number }>;
}

export interface RatePlanInput {
  roomTypeId: string;
  name: string;
  mealPlan: 'EP' | 'CP' | 'MAP' | 'AP';
  basePrice: number;
  weekendPrice: number | null;
  weekendDays: number[];
  extraAdultPrice: number;
  childPrice: number;
  cancellation: CancellationInput;
  active: boolean;
}

export interface DateRange {
  from: string;
  to: string;
  /** Only these weekdays (0 = Sunday); all when empty or missing. */
  weekdays?: number[];
}

export interface RateEdit extends DateRange {
  ratePlanIds: string[];
  price?: number | null;
  extraAdultPrice?: number | null;
  childPrice?: number | null;
  closed?: boolean;
}

export interface InventoryEdit extends DateRange {
  roomTypeId: string;
  /** Rooms taken out of sale on each night. */
  blocked: number;
}

function slugify(name: string): string {
  return (
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'room'
  );
}

/**
 * Setting up the direct booking engine: room types (photos, capacity, how
 * many rooms), rate plans, nightly prices and availability, and the hotel's
 * booking settings. Prices are integer paise.
 */
@Injectable()
export class BookingSetupService {
  constructor(
    private readonly rooms: RoomSetupRepository,
    private readonly calendar: CalendarRepository,
    private readonly files: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly config: ConfigService,
  ) {}

  // ── Overview ──────────────────────────────────────────────────────────

  async view(hotel: Hotel) {
    const [roomTypes, ratePlans] = await Promise.all([
      this.rooms.listRoomTypes(hotel.id),
      this.rooms.listRatePlans(hotel.id),
    ]);
    const photos = await this.photoViews(
      hotel.id,
      roomTypes.flatMap((r) => r.photoFileIds),
    );
    return {
      provider: hotel.provider.type,
      today: todayIn(hotel.timezone),
      policy: readPolicy(hotel),
      roomTypes: roomTypes.map((r) => this.roomTypeView(r, photos)),
      ratePlans: ratePlans.map((p) => this.ratePlanView(p)),
      limits: SETUP_LIMITS,
    };
  }

  // ── Room types ────────────────────────────────────────────────────────

  async createRoomType(hotel: Hotel, input: RoomTypeInput) {
    checkCapacity(input);
    const existing = await this.rooms.listRoomTypes(hotel.id);
    if (existing.length >= SETUP_LIMITS.roomTypes) {
      throw new BadRequestException(
        `A hotel can have at most ${SETUP_LIMITS.roomTypes} room types.`,
      );
    }
    await this.checkPhotos(hotel.id, input.photoFileIds);
    const taken = new Set(existing.map((r) => r.slug));
    const base = slugify(input.name);
    let slug = base;
    for (let i = 2; taken.has(slug); i++) slug = `${base}-${i}`;

    const roomType = await this.rooms.createRoomType({
      hotelId: hotel.id,
      slug,
      sortOrder: existing.length,
      ...input,
    });
    await this.files.markLinked(input.photoFileIds);
    return roomType;
  }

  async updateRoomType(hotel: Hotel, id: string, patch: Partial<RoomTypeInput>) {
    const current = await this.requireRoomType(hotel.id, id);
    const next = { ...current, ...patch };
    checkCapacity(next);
    if (patch.photoFileIds) await this.checkPhotos(hotel.id, patch.photoFileIds);
    if (patch.totalUnits !== undefined && patch.totalUnits !== current.totalUnits) {
      await this.applyTotal(hotel, current, patch.totalUnits);
    }
    const updated = await this.rooms.updateRoomType(id, patch);
    if (patch.photoFileIds) await this.files.markLinked(patch.photoFileIds);
    return updated;
  }

  async deleteRoomType(hotel: Hotel, id: string) {
    const roomType = await this.requireRoomType(hotel.id, id);
    const live = await this.rooms.countLiveReservations(hotel.id, { roomTypeId: id });
    if (live > 0) {
      throw new ConflictException({
        code: 'room_type_in_use',
        message: `${roomType.name} has ${live} open or confirmed booking${live === 1 ? '' : 's'}. Switch it off instead of deleting it.`,
      });
    }
    await this.rooms.deleteRoomType(hotel.id, id);
    return { name: roomType.name };
  }

  async reorderRoomTypes(hotel: Hotel, ids: string[]) {
    const roomTypes = await this.rooms.listRoomTypes(hotel.id);
    const known = new Set(roomTypes.map((r) => r.id));
    if (ids.some((id) => !known.has(id))) throw new BadRequestException('Unknown room type.');
    for (const [index, id] of ids.entries()) {
      await this.rooms.updateRoomType(id, { sortOrder: index });
    }
  }

  /**
   * Changes how many rooms of a type exist from today on. Refused when a
   * night already has more rooms held, booked or blocked than the new count.
   */
  private async applyTotal(hotel: Hotel, roomType: RoomType, total: number) {
    const today = todayIn(hotel.timezone);
    for (let attempt = 0; attempt < 3; attempt++) {
      const rows = await this.calendar.listInventoryFrom(hotel.id, roomType.id, today);
      const short = rows
        .filter((r) => r.held + r.booked + r.blocked > total)
        .map((r) => r.date)
        .sort();
      if (short.length) {
        throw new ConflictException({
          code: 'inventory_in_use',
          message: `Some nights already have more than ${total} room${total === 1 ? '' : 's'} held, booked or blocked: ${listDates(short)}.`,
          dates: short,
        });
      }
      let raced = false;
      for (const row of rows) {
        if (row.total === total) continue;
        if (!(await this.calendar.setCounts(row, { total, blocked: row.blocked }))) raced = true;
      }
      if (!raced) return;
    }
    throw new ConflictException({
      code: 'inventory_busy',
      message: 'Bookings are coming in for this room type right now. Try again in a moment.',
    });
  }

  // ── Rate plans ────────────────────────────────────────────────────────

  async createRatePlan(hotel: Hotel, input: RatePlanInput) {
    await this.requireRoomType(hotel.id, input.roomTypeId);
    const plans = await this.rooms.listRatePlans(hotel.id);
    const siblings = plans.filter((p) => p.roomTypeId === input.roomTypeId);
    if (siblings.length >= SETUP_LIMITS.ratePlansPerRoomType) {
      throw new BadRequestException(
        `A room type can have at most ${SETUP_LIMITS.ratePlansPerRoomType} rate plans.`,
      );
    }
    return this.rooms.createRatePlan({
      hotelId: hotel.id,
      sortOrder: siblings.length,
      ...input,
      cancellation: normaliseCancellation(input.cancellation),
    });
  }

  async updateRatePlan(hotel: Hotel, id: string, patch: Partial<RatePlanInput>) {
    const plan = await this.requireRatePlan(hotel.id, id);
    if (patch.roomTypeId && patch.roomTypeId !== plan.roomTypeId) {
      throw new BadRequestException('A rate plan cannot move to another room type.');
    }
    const { cancellation, ...rest } = patch;
    return this.rooms.updateRatePlan(id, {
      ...rest,
      ...(cancellation ? { cancellation: normaliseCancellation(cancellation) } : {}),
    });
  }

  async deleteRatePlan(hotel: Hotel, id: string) {
    const plan = await this.requireRatePlan(hotel.id, id);
    const live = await this.rooms.countLiveReservations(hotel.id, { ratePlanId: id });
    if (live > 0) {
      throw new ConflictException({
        code: 'rate_plan_in_use',
        message: `${plan.name} has ${live} open or confirmed booking${live === 1 ? '' : 's'}. Switch it off instead of deleting it.`,
      });
    }
    await this.rooms.deleteRatePlan(hotel.id, id);
    return { name: plan.name };
  }

  // ── Calendar ──────────────────────────────────────────────────────────

  async calendarView(hotel: Hotel, from: string, to: string) {
    const dates = rangeDates({ from, to }, SETUP_LIMITS.calendarNights);
    const [roomTypes, plans] = await Promise.all([
      this.rooms.listRoomTypes(hotel.id),
      this.rooms.listRatePlans(hotel.id),
    ]);
    const [inventory, rateDays] = await Promise.all([
      this.calendar.listInventory(
        hotel.id,
        roomTypes.map((r) => r.id),
        from,
        to,
      ),
      this.calendar.listRateDays(
        hotel.id,
        plans.map((p) => p.id),
        from,
        to,
      ),
    ]);
    const inv = new Map(inventory.map((d) => [`${d.roomTypeId}|${d.date}`, d]));
    const rates = new Map(rateDays.map((d) => [`${d.ratePlanId}|${d.date}`, d]));

    return {
      from,
      to,
      today: todayIn(hotel.timezone),
      dates,
      roomTypes: roomTypes.map((r) => ({
        id: r.id,
        name: r.name,
        active: r.active,
        totalUnits: r.totalUnits,
        days: dates.map((date) => {
          const d = inv.get(`${r.id}|${date}`);
          return d
            ? pickCounts(d)
            : {
                date,
                total: r.totalUnits,
                held: 0,
                booked: 0,
                blocked: 0,
                available: r.totalUnits,
              };
        }),
      })),
      ratePlans: plans.map((p) => ({
        id: p.id,
        roomTypeId: p.roomTypeId,
        name: p.name,
        mealPlan: p.mealPlan,
        active: p.active,
        days: dates.map((date) => {
          const o = rates.get(`${p.id}|${date}`);
          const weekend = p.weekendPrice != null && p.weekendDays.includes(weekdayOf(date));
          return {
            date,
            price: o?.price ?? (weekend ? (p.weekendPrice as number) : p.basePrice),
            overridden: o?.price != null,
            extraAdultPrice: o?.extraAdultPrice ?? p.extraAdultPrice,
            childPrice: o?.childPrice ?? p.childPrice,
            closed: o?.closed ?? false,
          };
        }),
      })),
    };
  }

  async editRates(hotel: Hotel, edit: RateEdit) {
    const dates = this.writableDates(hotel, edit);
    const plans = await this.rooms.listRatePlans(hotel.id);
    const known = new Set(plans.map((p) => p.id));
    if (!edit.ratePlanIds.length || edit.ratePlanIds.some((id) => !known.has(id))) {
      throw new BadRequestException('Pick at least one of this hotel’s rate plans.');
    }
    const fields = {
      ...(edit.price !== undefined ? { price: edit.price } : {}),
      ...(edit.extraAdultPrice !== undefined ? { extraAdultPrice: edit.extraAdultPrice } : {}),
      ...(edit.childPrice !== undefined ? { childPrice: edit.childPrice } : {}),
      ...(edit.closed !== undefined ? { closed: edit.closed } : {}),
    };
    if (!Object.keys(fields).length) throw new BadRequestException('Nothing to change.');
    for (const id of edit.ratePlanIds)
      await this.calendar.upsertRateDays(hotel.id, id, dates, fields);
    return { nights: dates.length, ratePlans: edit.ratePlanIds.length };
  }

  /**
   * Sets how many rooms are blocked (out of sale) on each night. Nights where
   * that would leave fewer rooms than are already held or booked are skipped
   * and reported back.
   */
  async editInventory(hotel: Hotel, edit: InventoryEdit) {
    const dates = this.writableDates(hotel, edit);
    const roomType = await this.requireRoomType(hotel.id, edit.roomTypeId);
    if (edit.blocked > roomType.totalUnits) {
      throw new BadRequestException(
        `${roomType.name} has ${roomType.totalUnits} room${roomType.totalUnits === 1 ? '' : 's'}; you can block at most that many.`,
      );
    }
    const skipped: string[] = [];
    let updated = 0;
    for (const date of dates) {
      let done = false;
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        const row = await this.calendar.ensureInventoryDay(
          hotel.id,
          roomType.id,
          date,
          roomType.totalUnits,
        );
        if (row.blocked === edit.blocked) {
          done = true;
          break;
        }
        if (row.held + row.booked + edit.blocked > row.total) break;
        done = await this.calendar.setCounts(row, { total: row.total, blocked: edit.blocked });
      }
      if (done) updated++;
      else skipped.push(date);
    }
    return { nights: dates.length, updated, skipped };
  }

  // ── Booking settings ──────────────────────────────────────────────────

  async updatePolicy(hotel: Hotel, patch: Partial<BookingPolicy>) {
    const next: BookingPolicy = { ...readPolicy(hotel), ...patch };
    next.child = { ...readPolicy(hotel).child, ...patch.child };
    if (next.child.freeUnderAge > next.child.childMaxAge + 1) {
      throw new BadRequestException(
        'The free-stay age must not be above the oldest age that pays the child rate.',
      );
    }
    const updated = await this.hotels.update(hotel.id, { bookingPolicy: next });
    return readPolicy(updated);
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  private writableDates(hotel: Hotel, range: DateRange): string[] {
    const today = todayIn(hotel.timezone);
    if (range.from < today) throw new BadRequestException('Past nights cannot be changed.');
    return rangeDates(range, SETUP_LIMITS.bulkNights);
  }

  private async requireRoomType(hotelId: string, id: string): Promise<RoomType> {
    const roomType = await this.rooms.findRoomType(hotelId, id);
    if (!roomType) throw new NotFoundException('Room type not found.');
    return roomType;
  }

  private async requireRatePlan(hotelId: string, id: string): Promise<RatePlan> {
    const plan = await this.rooms.findRatePlan(hotelId, id);
    if (!plan) throw new NotFoundException('Rate plan not found.');
    return plan;
  }

  private async checkPhotos(hotelId: string, ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new BadRequestException('A photo is listed twice.');
    const found = await this.files.listFiles(hotelId, ids);
    if (found.length !== ids.length || found.some((f) => f.kind !== 'image')) {
      throw new BadRequestException('Some photos were not found. Upload them again.');
    }
  }

  private async photoViews(hotelId: string, ids: string[]) {
    const files = await this.files.listFiles(hotelId, [...new Set(ids)]);
    return new Map(
      files.map((f) => [f.id, { fileId: f.id, url: this.config.mediaUrl(f.id, f.originalName) }]),
    );
  }

  private roomTypeView(r: RoomType, photos: Map<string, { fileId: string; url: string }>) {
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description ?? null,
      photos: r.photoFileIds.flatMap((id) => photos.get(id) ?? []),
      baseOccupancy: r.baseOccupancy,
      maxAdults: r.maxAdults,
      maxChildren: r.maxChildren,
      maxOccupancy: r.maxOccupancy,
      totalUnits: r.totalUnits,
      bedType: r.bedType ?? null,
      sizeSqft: r.sizeSqft ?? null,
      amenities: r.amenities,
      active: r.active,
      sortOrder: r.sortOrder,
    };
  }

  private ratePlanView(p: RatePlan) {
    return {
      id: p.id,
      roomTypeId: p.roomTypeId,
      name: p.name,
      mealPlan: p.mealPlan,
      basePrice: p.basePrice,
      weekendPrice: p.weekendPrice ?? null,
      weekendDays: p.weekendDays,
      extraAdultPrice: p.extraAdultPrice,
      childPrice: p.childPrice,
      cancellation: p.cancellation,
      active: p.active,
      sortOrder: p.sortOrder,
    };
  }
}

function checkCapacity(r: {
  baseOccupancy: number;
  maxAdults: number;
  maxChildren: number;
  maxOccupancy: number;
}) {
  if (r.maxOccupancy < r.maxAdults) {
    throw new BadRequestException('Total guests must be at least the maximum number of adults.');
  }
  if (r.maxOccupancy > r.maxAdults + r.maxChildren) {
    throw new BadRequestException('Total guests can be at most adults plus children.');
  }
  if (r.baseOccupancy > r.maxAdults) {
    throw new BadRequestException(
      'Guests included in the price can be at most the maximum number of adults.',
    );
  }
}

/** Tiers sorted, one per `daysBefore`; percentages capped at 100. */
function normaliseCancellation(c: CancellationInput): CancellationInput {
  const byDays = new Map<number, CancellationInput['tiers'][number]>();
  for (const t of c.tiers) {
    byDays.set(t.daysBefore, {
      ...t,
      value: t.chargeType === 'percent' ? Math.min(100, t.value) : t.value,
    });
  }
  return {
    nonRefundable: c.nonRefundable,
    tiers: c.nonRefundable ? [] : [...byDays.values()].sort((a, b) => b.daysBefore - a.daysBefore),
  };
}

/** Every date from `from` to `to` inclusive, on the chosen weekdays. */
export function rangeDates(range: DateRange, maxNights: number): string[] {
  const span = daysBetween(range.from, range.to);
  if (span < 0) throw new BadRequestException('The end date is before the start date.');
  if (span + 1 > maxNights) {
    throw new BadRequestException(`Choose at most ${maxNights} nights at a time.`);
  }
  const all = nightsOf(range.from, addDays(range.to, 1));
  const days = range.weekdays?.length ? new Set(range.weekdays) : null;
  return days ? all.filter((d) => days.has(weekdayOf(d))) : all;
}

function pickCounts(d: InventoryDay) {
  return {
    date: d.date,
    total: d.total,
    held: d.held,
    booked: d.booked,
    blocked: d.blocked,
    available: d.available,
  };
}

function listDates(dates: string[]): string {
  return dates.length > 5
    ? `${dates.slice(0, 5).join(', ')} and ${dates.length - 5} more`
    : dates.join(', ');
}
