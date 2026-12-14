/**
 * Prices one room on one rate plan for a stay. Pure: the caller loads the
 * plan, its per-night overrides and the hotel's child policy.
 *
 * Per night:
 *   base   = the night's override price, else the weekend price on a weekend
 *            night, else the plan's base price;
 *   extras = extra adults above the room's base occupancy × extra-adult price
 *          + paying children × child price (overrides apply per night);
 *   tax    = GST on (base + extras), by that night's slab.
 * Every amount is integer paise and tax is rounded per night, so the nightly
 * lines always add up to the totals shown.
 */

import { nightsOf, weekdayOf } from './dates';
import { gstRateFor, taxOn, type GstSchedule, GST_SCHEDULES } from './gst-slabs';
import { guestMix, type ChildPolicy, type RoomGuests } from './guests';

export interface PlanPrices {
  basePrice: number;
  weekendPrice?: number | null;
  /** 0 = Sunday … 6 = Saturday. */
  weekendDays: number[];
  extraAdultPrice: number;
  childPrice: number;
}

export interface NightOverride {
  price?: number | null;
  extraAdultPrice?: number | null;
  childPrice?: number | null;
  closed?: boolean | null;
}

export interface PricedNight {
  date: string;
  base: number;
  extras: number;
  /** Basis points. */
  gstRate: number;
  tax: number;
}

export interface PricedRoom {
  nights: PricedNight[];
  subtotal: number;
  tax: number;
  total: number;
}

export type PriceResult =
  | { ok: true; room: PricedRoom }
  | { ok: false; reason: 'no_nights' | 'closed'; closedDates?: string[] };

export interface PriceInput {
  plan: PlanPrices;
  /** Overrides keyed by night date. */
  overrides: ReadonlyMap<string, NightOverride>;
  baseOccupancy: number;
  childPolicy: ChildPolicy;
  guests: RoomGuests;
  checkIn: string;
  checkOut: string;
  gstSchedules?: GstSchedule[];
}

export function priceRoom(input: PriceInput): PriceResult {
  const nights = nightsOf(input.checkIn, input.checkOut);
  if (nights.length === 0) return { ok: false, reason: 'no_nights' };

  const closedDates = nights.filter((d) => input.overrides.get(d)?.closed);
  if (closedDates.length) return { ok: false, reason: 'closed', closedDates };

  const mix = guestMix(input.guests, input.childPolicy);
  const extraAdults = Math.max(0, mix.adults - input.baseOccupancy);
  const { plan } = input;

  const priced = nights.map((date): PricedNight => {
    const o = input.overrides.get(date);
    const isWeekend = plan.weekendDays.includes(weekdayOf(date));
    const base =
      o?.price ?? (isWeekend && plan.weekendPrice != null ? plan.weekendPrice : plan.basePrice);
    const extras =
      extraAdults * (o?.extraAdultPrice ?? plan.extraAdultPrice) +
      mix.payingChildren * (o?.childPrice ?? plan.childPrice);
    const value = base + extras;
    const gstRate = gstRateFor(value, date, input.gstSchedules ?? GST_SCHEDULES);
    return { date, base, extras, gstRate, tax: taxOn(value, gstRate) };
  });

  const subtotal = priced.reduce((s, n) => s + n.base + n.extras, 0);
  const tax = priced.reduce((s, n) => s + n.tax, 0);
  return { ok: true, room: { nights: priced, subtotal, tax, total: subtotal + tax } };
}

/** Sums priced rooms into a booking total. */
export function sumRooms(rooms: PricedRoom[]): { subtotal: number; tax: number; total: number } {
  return rooms.reduce(
    (acc, r) => ({
      subtotal: acc.subtotal + r.subtotal,
      tax: acc.tax + r.tax,
      total: acc.total + r.total,
    }),
    { subtotal: 0, tax: 0, total: 0 },
  );
}
