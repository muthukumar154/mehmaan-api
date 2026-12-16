/**
 * Unit tests for the direct booking engine's pure logic.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addDays, daysBetween, isValidDate, nightsOf } from '../../src/booking/direct/dates';
import { gstRateFor } from '../../src/booking/direct/gst-slabs';
import { capacityProblem, guestMix } from '../../src/booking/direct/guests';
import {
  priceRoom,
  sumRooms,
  type NightOverride,
  type PriceInput,
} from '../../src/booking/direct/pricing';
import { cancellationCharge, nightTotals } from '../../src/booking/direct/cancellation';
import { transitionFor } from '../../src/booking/direct/reservation-state';

const RUPEE = 100;
const childPolicy = { freeUnderAge: 6, childMaxAge: 12 };

function input(overrides: Partial<PriceInput> = {}): PriceInput {
  return {
    plan: {
      basePrice: 5000 * RUPEE,
      weekendPrice: 6000 * RUPEE,
      weekendDays: [5, 6], // Friday and Saturday nights
      extraAdultPrice: 1000 * RUPEE,
      childPrice: 500 * RUPEE,
    },
    overrides: new Map(),
    baseOccupancy: 2,
    childPolicy,
    guests: { adults: 2, childAges: [] },
    checkIn: '2027-01-08', // Friday
    checkOut: '2027-01-11', // Monday
    ...overrides,
  };
}

function priced(i: PriceInput) {
  const r = priceRoom(i);
  assert.ok(r.ok, `expected a price, got ${JSON.stringify(r)}`);
  return r.room;
}

void test('dates: nights exclude check-out; leap day and month ends', () => {
  assert.deepEqual(nightsOf('2027-01-08', '2027-01-11'), [
    '2027-01-08',
    '2027-01-09',
    '2027-01-10',
  ]);
  assert.deepEqual(nightsOf('2028-02-28', '2028-03-01'), ['2028-02-28', '2028-02-29']);
  assert.deepEqual(nightsOf('2027-01-11', '2027-01-11'), []);
  assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1);
  assert.equal(addDays('2027-01-31', 1), '2027-02-01');
  assert.equal(isValidDate('2027-02-29'), false);
  assert.equal(isValidDate('2027-13-01'), false);
});

void test('pricing: weekend nights use the weekend price; GST 5% under ₹7,500', () => {
  const room = priced(input());
  assert.deepEqual(
    room.nights.map((n) => [n.date, n.base, n.extras, n.gstRate, n.tax]),
    [
      ['2027-01-08', 600_000, 0, 500, 30_000],
      ['2027-01-09', 600_000, 0, 500, 30_000],
      ['2027-01-10', 500_000, 0, 500, 25_000],
    ],
  );
  assert.equal(room.subtotal, 1_700_000);
  assert.equal(room.tax, 85_000);
  assert.equal(room.total, 1_785_000);
});

void test('pricing: a night override wins and can move the night into the 18% slab', () => {
  const overrides = new Map<string, NightOverride>([['2027-01-10', { price: 8000 * RUPEE }]]);
  const room = priced(input({ overrides }));
  const sunday = room.nights[2];
  assert.equal(sunday.base, 800_000);
  assert.equal(sunday.gstRate, 1800);
  assert.equal(sunday.tax, 144_000);
});

void test('pricing: slab boundary is ₹7,500 inclusive', () => {
  const at = (price: number) =>
    priced(
      input({
        plan: { ...input().plan, basePrice: price, weekendPrice: null },
        checkIn: '2027-01-11',
        checkOut: '2027-01-12',
      }),
    ).nights[0];
  assert.equal(at(750_000).gstRate, 500);
  assert.equal(at(750_000).tax, 37_500);
  assert.equal(at(750_100).gstRate, 1800);
});

void test('pricing: extras count older children as adults and skip infants', () => {
  const room = priced(
    input({
      guests: { adults: 3, childAges: [3, 8, 14] },
      checkIn: '2027-01-11',
      checkOut: '2027-01-12',
    }),
  );
  // 3 adults + the 14-year-old = 4 adult-equivalents → 2 extra adults; the
  // 8-year-old pays the child rate; the 3-year-old is free.
  const n = room.nights[0];
  assert.equal(n.base, 500_000);
  assert.equal(n.extras, 2 * 100_000 + 50_000);
  // The slab follows the night's full value: ₹5,000 + ₹2,500 = ₹7,500 → 5%.
  assert.equal(n.gstRate, 500);
  assert.equal(n.tax, 37_500);
});

void test('pricing: closed nights make the plan unavailable', () => {
  const overrides = new Map<string, NightOverride>([['2027-01-09', { closed: true }]]);
  const r = priceRoom(input({ overrides }));
  assert.deepEqual(r, { ok: false, reason: 'closed', closedDates: ['2027-01-09'] });
  assert.deepEqual(priceRoom(input({ checkOut: '2027-01-08' })), {
    ok: false,
    reason: 'no_nights',
  });
});

void test('pricing: a stay across a GST change is taxed night by night', () => {
  const room = priced(
    input({
      plan: { ...input().plan, basePrice: 5000 * RUPEE, weekendDays: [] },
      checkIn: '2025-09-21',
      checkOut: '2025-09-23',
    }),
  );
  assert.deepEqual(
    room.nights.map((n) => n.gstRate),
    [1200, 500],
  );
  assert.equal(gstRateFor(100_000, '2023-01-01'), 1200);
});

void test('pricing: multi-room totals add up', () => {
  const a = priced(input());
  const b = priced(input({ guests: { adults: 1, childAges: [7] } }));
  const sum = sumRooms([a, b]);
  assert.equal(sum.total, a.total + b.total);
  assert.equal(sum.subtotal + sum.tax, sum.total);
});

void test('guests: capacity checks', () => {
  const room = { baseOccupancy: 2, maxAdults: 3, maxChildren: 2, maxOccupancy: 4 };
  assert.equal(capacityProblem({ adults: 2, childAges: [4, 10] }, room, childPolicy), null);
  assert.equal(capacityProblem({ adults: 0, childAges: [] }, room, childPolicy), 'no_adult');
  assert.equal(capacityProblem({ adults: 2, childAges: [18] }, room, childPolicy), 'bad_child_age');
  assert.equal(
    capacityProblem({ adults: 3, childAges: [15] }, room, childPolicy),
    'too_many_adults',
  );
  assert.equal(
    capacityProblem({ adults: 1, childAges: [1, 2, 3] }, room, childPolicy),
    'too_many_children',
  );
  assert.equal(
    capacityProblem({ adults: 3, childAges: [1, 2] }, room, childPolicy),
    'too_many_guests',
  );
  assert.deepEqual(guestMix({ adults: 2, childAges: [5, 6, 12, 13] }, childPolicy), {
    adults: 3,
    payingChildren: 2,
    freeChildren: 1,
  });
});

void test('cancellation: tiers, nights and non-refundable', () => {
  const nights = [
    { date: '2027-01-10', total: 100 },
    { date: '2027-01-08', total: 120 },
    { date: '2027-01-09', total: 80 },
  ];
  const rules = {
    nonRefundable: false,
    tiers: [
      { daysBefore: 7, chargeType: 'percent', value: 50 },
      { daysBefore: 2, chargeType: 'nights', value: 1 },
    ],
  };
  assert.equal(cancellationCharge(rules, '2027-01-08', '2026-12-29', nights).charge, 0);
  assert.equal(cancellationCharge(rules, '2027-01-08', '2027-01-03', nights).charge, 150);
  // Fewer than 2 days: the first night (by date) is charged.
  assert.equal(cancellationCharge(rules, '2027-01-08', '2027-01-07', nights).charge, 120);
  assert.equal(
    cancellationCharge({ nonRefundable: true, tiers: [] }, '2027-01-08', '2026-01-01', nights)
      .charge,
    300,
  );
  assert.deepEqual(
    nightTotals([
      { nights: [{ date: 'd1', base: 10, extras: 2, tax: 1 }] },
      { nights: [{ date: 'd1', base: 5, extras: 0, tax: 1 }] },
    ]),
    [{ date: 'd1', total: 19 }],
  );
});

void test('reservation state: who may do what, and when', () => {
  const before = { today: '2027-01-01', checkIn: '2027-01-08' };
  const onDay = { today: '2027-01-08', checkIn: '2027-01-08' };
  assert.deepEqual(transitionFor('accept', 'requested', 'staff', before), {
    ok: true,
    to: 'confirmed',
    inventory: 'book',
  });
  assert.deepEqual(transitionFor('accept', 'requested', 'guest', before), {
    ok: false,
    reason: 'not_allowed',
  });
  assert.deepEqual(transitionFor('accept', 'expired', 'staff', before), {
    ok: false,
    reason: 'not_allowed',
  });
  assert.equal(
    (transitionFor('cancel', 'confirmed', 'guest', before) as { to: string }).to,
    'cancelled_guest',
  );
  assert.deepEqual(transitionFor('cancel', 'confirmed', 'guest', onDay), {
    ok: false,
    reason: 'too_late',
  });
  assert.equal(
    (transitionFor('cancel', 'confirmed', 'staff', onDay) as { to: string }).to,
    'cancelled_hotel',
  );
  assert.deepEqual(transitionFor('no_show', 'confirmed', 'staff', before), {
    ok: false,
    reason: 'too_early',
  });
  assert.equal(
    (transitionFor('no_show', 'confirmed', 'staff', onDay) as { to: string }).to,
    'no_show',
  );
  assert.deepEqual(transitionFor('expire', 'confirmed', 'system', before), {
    ok: false,
    reason: 'not_allowed',
  });
});
