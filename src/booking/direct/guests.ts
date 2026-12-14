/**
 * Who is in a room, as pricing and capacity see it. Children are sorted by
 * the hotel's child policy: under `freeUnderAge` stay free, up to
 * `childMaxAge` pay the child rate, and older children count as adults.
 */

export interface ChildPolicy {
  freeUnderAge: number;
  childMaxAge: number;
}

export interface RoomCapacity {
  baseOccupancy: number;
  maxAdults: number;
  maxChildren: number;
  maxOccupancy: number;
}

export interface RoomGuests {
  adults: number;
  /** One age per child, 0–17. */
  childAges: number[];
}

export interface GuestMix {
  /** Adults plus children old enough to count as adults. */
  adults: number;
  payingChildren: number;
  freeChildren: number;
}

export const MAX_CHILD_AGE = 17;

export function guestMix(guests: RoomGuests, policy: ChildPolicy): GuestMix {
  let adults = guests.adults;
  let payingChildren = 0;
  let freeChildren = 0;
  for (const age of guests.childAges) {
    if (age < policy.freeUnderAge) freeChildren++;
    else if (age <= policy.childMaxAge) payingChildren++;
    else adults++;
  }
  return { adults, payingChildren, freeChildren };
}

export type CapacityProblem =
  'no_adult' | 'bad_child_age' | 'too_many_adults' | 'too_many_children' | 'too_many_guests';

/** Why these guests cannot share one room of this type, or null when they can. */
export function capacityProblem(
  guests: RoomGuests,
  room: RoomCapacity,
  policy: ChildPolicy,
): CapacityProblem | null {
  if (!Number.isInteger(guests.adults) || guests.adults < 1) return 'no_adult';
  if (guests.childAges.some((a) => !Number.isInteger(a) || a < 0 || a > MAX_CHILD_AGE)) {
    return 'bad_child_age';
  }
  const mix = guestMix(guests, policy);
  const children = mix.payingChildren + mix.freeChildren;
  if (mix.adults > room.maxAdults) return 'too_many_adults';
  if (children > room.maxChildren) return 'too_many_children';
  if (mix.adults + children > room.maxOccupancy) return 'too_many_guests';
  return null;
}
