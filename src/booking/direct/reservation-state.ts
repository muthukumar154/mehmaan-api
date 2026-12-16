/**
 * Reservation statuses and who may move a reservation between them. Every
 * change of status goes through `transitionFor`; anything not listed here is
 * refused.
 *
 * Inventory effect of each move (see inventory.service):
 *   hold→book     requested → confirmed
 *   release-held  requested → rejected | expired | cancelled_guest | cancelled_hotel
 *   release-booked confirmed → cancelled_guest | cancelled_hotel
 *   none          confirmed → no_show | completed
 */

export const RESERVATION_STATUSES = [
  'requested',
  'confirmed',
  'rejected',
  'expired',
  'cancelled_guest',
  'cancelled_hotel',
  'no_show',
  'completed',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export type ReservationActor = 'system' | 'guest' | 'staff';
export type InventoryEffect = 'book' | 'release_held' | 'release_booked' | 'none';

export type ReservationAction = 'accept' | 'reject' | 'expire' | 'cancel' | 'no_show' | 'complete';

interface Transition {
  from: ReservationStatus;
  to: ReservationStatus;
  actors: ReservationActor[];
  inventory: InventoryEffect;
  /** Only allowed on or after the check-in date. */
  afterCheckIn?: boolean;
  /** Only allowed before the check-in date. */
  beforeCheckIn?: boolean;
}

const TRANSITIONS: Record<ReservationAction, Transition[]> = {
  accept: [{ from: 'requested', to: 'confirmed', actors: ['staff'], inventory: 'book' }],
  reject: [{ from: 'requested', to: 'rejected', actors: ['staff'], inventory: 'release_held' }],
  expire: [{ from: 'requested', to: 'expired', actors: ['system'], inventory: 'release_held' }],
  cancel: [
    {
      from: 'requested',
      to: 'cancelled_guest',
      actors: ['guest'],
      inventory: 'release_held',
      beforeCheckIn: true,
    },
    {
      from: 'confirmed',
      to: 'cancelled_guest',
      actors: ['guest'],
      inventory: 'release_booked',
      beforeCheckIn: true,
    },
    { from: 'requested', to: 'cancelled_hotel', actors: ['staff'], inventory: 'release_held' },
    { from: 'confirmed', to: 'cancelled_hotel', actors: ['staff'], inventory: 'release_booked' },
  ],
  no_show: [
    { from: 'confirmed', to: 'no_show', actors: ['staff'], inventory: 'none', afterCheckIn: true },
  ],
  complete: [
    {
      from: 'confirmed',
      to: 'completed',
      actors: ['staff'],
      inventory: 'none',
      afterCheckIn: true,
    },
  ],
};

export type TransitionResult =
  | { ok: true; to: ReservationStatus; inventory: InventoryEffect }
  | { ok: false; reason: 'not_allowed' | 'too_early' | 'too_late' };

export function transitionFor(
  action: ReservationAction,
  from: string,
  actor: ReservationActor,
  dates: { today: string; checkIn: string },
): TransitionResult {
  const t = TRANSITIONS[action].find((x) => x.from === from && x.actors.includes(actor));
  if (!t) return { ok: false, reason: 'not_allowed' };
  if (t.afterCheckIn && dates.today < dates.checkIn) return { ok: false, reason: 'too_early' };
  if (t.beforeCheckIn && dates.today >= dates.checkIn) return { ok: false, reason: 'too_late' };
  return { ok: true, to: t.to, inventory: t.inventory };
}

/** Statuses that still hold or use rooms. */
export function occupiesInventory(status: string): boolean {
  return status === 'requested' || status === 'confirmed';
}
