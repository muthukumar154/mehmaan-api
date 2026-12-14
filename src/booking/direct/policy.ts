import type { Hotel } from '../../generated/prisma-mongo';

/** The direct booking engine's settings, with defaults for hotels that have none yet. */
export interface BookingPolicy {
  enabled: boolean;
  holdHours: number;
  checkInTime: string;
  checkOutTime: string;
  child: { freeUnderAge: number; childMaxAge: number };
  gstin: string | null;
  legalName: string | null;
  maxRoomsPerBooking: number;
  maxNights: number;
  bookingWindowDays: number;
}

export const DEFAULT_BOOKING_POLICY: BookingPolicy = {
  enabled: false,
  holdHours: 24,
  checkInTime: '14:00',
  checkOutTime: '11:00',
  child: { freeUnderAge: 6, childMaxAge: 12 },
  gstin: null,
  legalName: null,
  maxRoomsPerBooking: 4,
  maxNights: 30,
  bookingWindowDays: 365,
};

export const POLICY_LIMITS = {
  holdHours: { min: 2, max: 72 },
  maxRoomsPerBooking: { min: 1, max: 4 },
  maxNights: { min: 1, max: 60 },
  bookingWindowDays: { min: 30, max: 730 },
} as const;

export function readPolicy(hotel: Pick<Hotel, 'bookingPolicy'>): BookingPolicy {
  const p = hotel.bookingPolicy;
  if (!p) return { ...DEFAULT_BOOKING_POLICY, child: { ...DEFAULT_BOOKING_POLICY.child } };
  return {
    enabled: p.enabled,
    holdHours: p.holdHours,
    checkInTime: p.checkInTime,
    checkOutTime: p.checkOutTime,
    child: { freeUnderAge: p.child.freeUnderAge, childMaxAge: p.child.childMaxAge },
    gstin: p.gstin ?? null,
    legalName: p.legalName ?? null,
    maxRoomsPerBooking: p.maxRoomsPerBooking,
    maxNights: p.maxNights,
    bookingWindowDays: p.bookingWindowDays,
  };
}

/** Indian GSTIN: 2-digit state code, PAN, entity number, 'Z', check character. */
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
