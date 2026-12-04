/**
 * Booking slot rules.
 *
 * Deliberately free of Nest and of the model: what counts as a usable date,
 * which details are still missing, and how a stay reads back to the prompt are
 * all pure functions, so they can be evaluated without a network call.
 *
 * The model extracts language ("12 se 14 Jan", "do log"); this module decides
 * whether the result is a valid stay. A field the model invented or mangled is
 * dropped, not repaired by guesswork.
 */

export const BOOKING_FIELDS = ['checkIn', 'checkOut', 'adults', 'rooms'] as const;
export type BookingField = (typeof BOOKING_FIELDS)[number];

export interface StaySlots {
  checkIn: string | null;
  checkOut: string | null;
  adults: number | null;
  children: number | null;
  rooms: number | null;
}

export const EMPTY_STAY: StaySlots = {
  checkIn: null,
  checkOut: null,
  adults: null,
  children: null,
  rooms: null,
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_GUESTS = 20;
const MAX_ROOMS = 20;

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Today's date at the hotel, as YYYY-MM-DD. */
export function todayIn(timezone: string, now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    if (map.year && map.month && map.day) return `${map.year}-${map.month}-${map.day}`;
    return now.toISOString().slice(0, 10);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export interface StayMerge {
  stay: StaySlots;
  /** Fields the model supplied that could not be used. */
  rejected: string[];
}

/**
 * Merges newly stated details into the stay already collected.
 *
 * Null means "the guest did not say", never "clear it": the model returns null
 * for unknown fields, so treating null as a deletion would erase progress on
 * every turn.
 */
export function mergeStay(
  previous: StaySlots | null | undefined,
  incoming: Partial<StaySlots> | null | undefined,
  today: string,
): StayMerge {
  const stay: StaySlots = { ...EMPTY_STAY, ...(previous ?? {}) };
  const rejected: string[] = [];

  const nextCheckIn = pickDate(incoming?.checkIn, today);
  if (nextCheckIn.rejected) rejected.push('checkIn');
  if (nextCheckIn.value) {
    stay.checkIn = nextCheckIn.value;
    // A checkout that no longer follows the new arrival is stale, not valid.
    if (stay.checkOut && stay.checkOut <= stay.checkIn) stay.checkOut = null;
  }

  const nextCheckOut = pickDate(incoming?.checkOut, today);
  if (nextCheckOut.rejected) rejected.push('checkOut');
  if (nextCheckOut.value) {
    if (stay.checkIn && nextCheckOut.value <= stay.checkIn) rejected.push('checkOut');
    else stay.checkOut = nextCheckOut.value;
  }

  stay.adults = pickCount(incoming?.adults, 1, MAX_GUESTS, 'adults', rejected, stay.adults);
  stay.children = pickCount(incoming?.children, 0, MAX_GUESTS, 'children', rejected, stay.children);
  stay.rooms = pickCount(incoming?.rooms, 1, MAX_ROOMS, 'rooms', rejected, stay.rooms);

  // Adults are meaningless without the date they apply to, but each slot stands
  // alone: an adult count is still useful progress while the dates are unknown.
  return { stay, rejected };
}

/** Required details, in the order the assistant should ask for them. */
export function missingBookingFields(stay: StaySlots | null | undefined): BookingField[] {
  if (!stay) return [...BOOKING_FIELDS];
  return BOOKING_FIELDS.filter((field) => {
    const value = stay[field];
    return value === null || value === undefined;
  });
}

export function hasAnySlot(stay: StaySlots | null | undefined): boolean {
  if (!stay) return false;
  return Boolean(stay.checkIn || stay.checkOut || stay.adults || stay.rooms || stay.children);
}

/** One line for the prompt, e.g. "12 Jan 2027 to 14 Jan 2027, 2 adults, 1 room". */
export function describeStay(stay: StaySlots | null | undefined): string | null {
  if (!stay) return null;
  const parts: string[] = [];
  if (stay.checkIn && stay.checkOut)
    parts.push(`${readableDate(stay.checkIn)} to ${readableDate(stay.checkOut)}`);
  else if (stay.checkIn) parts.push(`arriving ${readableDate(stay.checkIn)}`);
  else if (stay.checkOut) parts.push(`leaving ${readableDate(stay.checkOut)}`);
  if (stay.adults) parts.push(`${stay.adults} adult${stay.adults === 1 ? '' : 's'}`);
  if (stay.children) parts.push(`${stay.children} child${stay.children === 1 ? '' : 'ren'}`);
  if (stay.rooms) parts.push(`${stay.rooms} room${stay.rooms === 1 ? '' : 's'}`);
  return parts.length ? parts.join(', ') : null;
}

/** Nights between two valid dates, or null when either is missing. */
export function nightsBetween(stay: StaySlots | null | undefined): number | null {
  if (!stay?.checkIn || !stay?.checkOut) return null;
  const inDate = Date.parse(`${stay.checkIn}T00:00:00Z`);
  const outDate = Date.parse(`${stay.checkOut}T00:00:00Z`);
  if (Number.isNaN(inDate) || Number.isNaN(outDate)) return null;
  const nights = Math.round((outDate - inDate) / 86_400_000);
  return nights > 0 ? nights : null;
}

function pickDate(
  value: string | null | undefined,
  today: string,
): { value: string | null; rejected: boolean } {
  if (value === null || value === undefined) return { value: null, rejected: false };
  if (!isIsoDate(value)) return { value: null, rejected: true };
  if (value < today) return { value: null, rejected: true };
  return { value, rejected: false };
}

function pickCount(
  value: number | null | undefined,
  min: number,
  max: number,
  field: string,
  rejected: string[],
  fallback: number | null,
): number | null {
  if (value === null || value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    rejected.push(field);
    return fallback;
  }
  return value;
}

/** "12 Jan 2027" — the same wording the prompt and the email use. */
export function readableDate(iso: string): string {
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}
