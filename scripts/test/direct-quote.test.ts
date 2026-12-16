/**
 * Unit tests for live quotes from the Mehmaan booking engine.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { InventoryDay, RateDay, RatePlan, RoomType } from '../../src/generated/prisma-mongo';
import {
  directOptions,
  splitGuests,
  type DirectQuoteInput,
} from '../../src/booking/direct/direct-quote';
import { DEFAULT_BOOKING_POLICY } from '../../src/booking/direct/policy';
import { optionLabel } from '../../src/booking/meal-plan';
import { cardDetails, money } from '../../src/booking/room-cards';

const RUPEE = 100;
const at = new Date('2026-12-14T00:00:00Z');

function room(id: string, extra: Partial<RoomType> = {}): RoomType {
  return {
    id,
    hotelId: 'h1',
    slug: id,
    name: id === 'r1' ? 'Terrace Room' : 'Pool Suite',
    description: `${id} description`,
    photoFileIds: [`${id}-photo`],
    baseOccupancy: 2,
    maxAdults: 3,
    maxChildren: 2,
    maxOccupancy: 4,
    totalUnits: 5,
    bedType: null,
    sizeSqft: null,
    amenities: [],
    sortOrder: 0,
    active: true,
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

function plan(id: string, roomTypeId: string, extra: Partial<RatePlan> = {}): RatePlan {
  return {
    id,
    hotelId: 'h1',
    roomTypeId,
    name: 'Best available rate',
    mealPlan: 'EP',
    basePrice: 5000 * RUPEE,
    weekendPrice: null,
    weekendDays: [],
    extraAdultPrice: 1000 * RUPEE,
    childPrice: 500 * RUPEE,
    cancellation: { nonRefundable: false, tiers: [] },
    sortOrder: 0,
    active: true,
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

function input(extra: Partial<DirectQuoteInput> = {}): DirectQuoteInput {
  return {
    request: {
      checkIn: '2026-12-16',
      checkOut: '2026-12-18',
      adults: 2,
      children: 0,
      rooms: 1,
      roomName: null,
    },
    policy: { ...DEFAULT_BOOKING_POLICY, enabled: true },
    today: '2026-12-14',
    roomTypes: [room('r1'), room('r2')],
    ratePlans: [plan('p1', 'r1'), plan('p2', 'r2', { basePrice: 8000 * RUPEE, mealPlan: 'CP' })],
    inventory: [],
    rateDays: [],
    photoUrls: new Map([['r1-photo', 'https://x.test/media/r1.jpg']]),
    now: at,
    ...extra,
  };
}

const inv = (roomTypeId: string, date: string, available: number) =>
  ({ roomTypeId, date, available }) as InventoryDay;

void test('quotes every bookable room, cheapest first, with photos and GST total', () => {
  const options = directOptions(input());
  assert.deepEqual(
    options.map((o) => o.roomName),
    ['Terrace Room', 'Pool Suite'],
  );
  const [terrace, suite] = options;
  assert.equal(terrace.provider, 'direct');
  assert.equal(terrace.providerRoomId, 'r1');
  assert.equal(terrace.ratePlanId, 'p1');
  assert.equal(terrace.nightlyRate, 5000);
  assert.equal(terrace.currency, 'INR');
  // ₹5,000 × 2 nights, 5% GST (≤ ₹7,500 a night).
  assert.equal(terrace.totalPrice, 10500);
  assert.deepEqual(terrace.photos, ['https://x.test/media/r1.jpg']);
  assert.equal(terrace.roomsRemaining, 5);
  // ₹8,000 a night is above the slab: 18%.
  assert.equal(suite.totalPrice, 18880);
  assert.equal(optionLabel(suite), 'Pool Suite · Best available rate');
  assert.equal(terrace.nightlyRateInclTax, 5250);
});

void test('nothing while booking requests are off, in the past or past the window', () => {
  assert.equal(directOptions(input({ policy: DEFAULT_BOOKING_POLICY })).length, 0);
  const past = input();
  past.request = { ...past.request, checkIn: '2026-12-10', checkOut: '2026-12-12' };
  assert.equal(directOptions(past).length, 0);
  const far = input();
  far.request = { ...far.request, checkIn: '2028-12-10', checkOut: '2028-12-12' };
  assert.equal(directOptions(far).length, 0);
  const noAdults = input();
  noAdults.request = { ...noAdults.request, adults: null };
  assert.equal(directOptions(noAdults).length, 0);
});

void test('a sold-out night or a closed plan drops that room', () => {
  const soldOut = directOptions(input({ inventory: [inv('r1', '2026-12-17', 0)] }));
  assert.deepEqual(
    soldOut.map((o) => o.roomName),
    ['Pool Suite'],
  );
  const closed = directOptions(
    input({ rateDays: [{ ratePlanId: 'p2', date: '2026-12-16', closed: true } as RateDay] }),
  );
  assert.deepEqual(
    closed.map((o) => o.roomName),
    ['Terrace Room'],
  );
});

void test('rooms left is the tightest night, and must cover the rooms asked for', () => {
  const tight = input({ inventory: [inv('r1', '2026-12-16', 3), inv('r1', '2026-12-17', 1)] });
  assert.equal(directOptions(tight)[0].roomsRemaining, 1);
  tight.request = { ...tight.request, adults: 4, rooms: 2 };
  assert.deepEqual(
    directOptions(tight).map((o) => o.roomName),
    ['Pool Suite'],
  );
});

void test('a party too big for the room is not offered', () => {
  const big = input();
  big.request = { ...big.request, adults: 4 };
  assert.equal(directOptions(big).length, 0);
});

void test('night overrides and child ages change the price', () => {
  const options = directOptions(
    input({
      request: {
        checkIn: '2026-12-16',
        checkOut: '2026-12-18',
        adults: 2,
        children: 1,
        rooms: 1,
        roomName: null,
      },
      childAges: [5],
      rateDays: [{ ratePlanId: 'p1', date: '2026-12-16', price: 6000 * RUPEE } as RateDay],
    }),
  );
  // A 5-year-old stays free; nights ₹6,000 + ₹5,000.
  assert.equal(options[0].nightlyRate, 5500);
  // Unknown age: priced at the child rate (₹500 a night).
  const unknown = input();
  unknown.request = { ...unknown.request, children: 1 };
  assert.equal(directOptions(unknown)[0].nightlyRate, 5500);
});

void test('splitGuests spreads adults and children over rooms', () => {
  assert.deepEqual(splitGuests(3, [8], 2), [
    { adults: 2, childAges: [] },
    { adults: 1, childAges: [8] },
  ]);
});

void test('room card shows price per night and total with GST, and rooms left', () => {
  const quote = directOptions(input())[0];
  assert.deepEqual(cardDetails(quote, true, 2), [
    '₹5,250 / night incl. GST',
    'Total ₹10,500 incl. GST · 2 nights',
    '5 rooms left',
  ]);
  assert.deepEqual(cardDetails(quote, false, 2), ['5 rooms left']);
  assert.equal(money(21577.5, 'INR'), '₹21,577.50');
});
