/**
 * What a guest would be charged for cancelling. Payment is at the hotel in
 * v1, so this amount is shown to the guest and the hotel, never collected.
 *
 * Tiers say "cancelling fewer than `daysBefore` days before check-in costs
 * X". The tightest tier that applies wins (smallest `daysBefore` still above
 * the days left). With no tier applying, cancellation is free. A
 * non-refundable plan always charges the full total.
 */

import { daysBetween } from './dates';

export interface CancellationTier {
  daysBefore: number;
  /** percent | nights (stored as text; anything else is read as percent). */
  chargeType: string;
  value: number;
}

export interface CancellationRules {
  nonRefundable: boolean;
  tiers: CancellationTier[];
}

export interface StayNightTotal {
  date: string;
  /** All rooms' totals for that night, including tax. */
  total: number;
}

export interface CancellationQuote {
  charge: number;
  /** Days from today to check-in (0 = check-in day). */
  daysLeft: number;
  tier: CancellationTier | null;
}

export function cancellationCharge(
  rules: CancellationRules,
  checkIn: string,
  today: string,
  nights: StayNightTotal[],
): CancellationQuote {
  const stayTotal = nights.reduce((s, n) => s + n.total, 0);
  const daysLeft = daysBetween(today, checkIn);
  if (rules.nonRefundable) return { charge: stayTotal, daysLeft, tier: null };

  const tier =
    [...rules.tiers]
      .sort((a, b) => a.daysBefore - b.daysBefore)
      .find((t) => daysLeft < t.daysBefore) ?? null;
  if (!tier) return { charge: 0, daysLeft, tier: null };

  let charge: number;
  if (tier.chargeType === 'nights') {
    const ordered = [...nights].sort((a, b) => a.date.localeCompare(b.date));
    charge = ordered.slice(0, Math.max(0, tier.value)).reduce((s, n) => s + n.total, 0);
  } else {
    const pct = Math.min(100, Math.max(0, tier.value));
    charge = Math.round((stayTotal * pct) / 100);
  }
  return { charge: Math.min(charge, stayTotal), daysLeft, tier };
}

/** Totals per night across all rooms of a reservation. */
export function nightTotals(
  rooms: Array<{ nights: Array<{ date: string; base: number; extras: number; tax: number }> }>,
): StayNightTotal[] {
  const byDate = new Map<string, number>();
  for (const room of rooms) {
    for (const n of room.nights) {
      byDate.set(n.date, (byDate.get(n.date) ?? 0) + n.base + n.extras + n.tax);
    }
  }
  return [...byDate.entries()].map(([date, total]) => ({ date, total }));
}
