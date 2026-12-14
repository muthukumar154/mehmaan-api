/**
 * GST on hotel accommodation in India, chosen per room per night by that
 * night's value (room price + extra-guest charges).
 *
 * Rates are data, not logic: a future change is a new schedule with its own
 * `effectiveFrom`. The schedule in force on a night's date is used, so a stay
 * that spans a change is taxed correctly night by night.
 *
 * Rates are in basis points (500 = 5%); slab limits are in paise.
 *
 * - From 2022-07-18: the ≤ ₹1,000 exemption was withdrawn; ≤ ₹7,500 → 12%.
 * - From 2025-09-22 (GST rationalisation): ≤ ₹7,500 → 5% (without ITC).
 *
 * Confirm the current schedule with the hotel's accountant before go-live.
 */

export interface GstSlab {
  /** Inclusive upper limit of the night's value in paise; null = no limit. */
  upTo: number | null;
  rateBps: number;
}

export interface GstSchedule {
  effectiveFrom: string;
  slabs: GstSlab[];
}

export const GST_SCHEDULES: GstSchedule[] = [
  {
    effectiveFrom: '2022-07-18',
    slabs: [
      { upTo: 750_000, rateBps: 1200 },
      { upTo: null, rateBps: 1800 },
    ],
  },
  {
    effectiveFrom: '2025-09-22',
    slabs: [
      { upTo: 750_000, rateBps: 500 },
      { upTo: null, rateBps: 1800 },
    ],
  },
];

/** The GST rate (basis points) for one room-night worth `value` paise on `date`. */
export function gstRateFor(
  value: number,
  date: string,
  schedules: GstSchedule[] = GST_SCHEDULES,
): number {
  const schedule = [...schedules]
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))
    .find((s) => s.effectiveFrom <= date);
  if (!schedule) throw new Error(`No GST schedule in force on ${date}`);
  const slab = schedule.slabs.find((s) => s.upTo === null || value <= s.upTo);
  if (!slab) throw new Error(`GST schedule from ${schedule.effectiveFrom} has no open slab`);
  return slab.rateBps;
}

/** Tax in paise, rounded half up. */
export function taxOn(value: number, rateBps: number): number {
  return Math.round((value * rateBps) / 10_000);
}
