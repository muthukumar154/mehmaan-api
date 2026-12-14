/**
 * Booking requests of the Mehmaan booking engine: holds, decisions, expiry,
 * against in-memory repositories.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Hotel, InventoryDay, RatePlan, RoomType } from '../../src/generated/prisma-mongo';
import {
  ReservationService,
  type BookingRequestInput,
} from '../../src/booking/direct/reservation.service';
import { decisionText, requestReceivedText } from '../../src/reservations/reservation-messages';

const at = new Date();
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);
const plusDays = (n: number) => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const hotel = {
  id: 'h1',
  slug: 'pilot',
  name: 'Pilot Hotel',
  timezone: 'Asia/Kolkata',
  bookingPolicy: {
    enabled: true,
    holdHours: 24,
    checkInTime: '14:00',
    checkOutTime: '11:00',
    child: { freeUnderAge: 6, childMaxAge: 12 },
    gstin: null,
    legalName: null,
    maxRoomsPerBooking: 4,
    maxNights: 30,
    bookingWindowDays: 365,
  },
} as unknown as Hotel;

const roomType = {
  id: 'rt1',
  hotelId: 'h1',
  name: 'Deluxe',
  active: true,
  baseOccupancy: 2,
  maxAdults: 3,
  maxChildren: 2,
  maxOccupancy: 4,
  totalUnits: 2,
} as RoomType;

const plan = {
  id: 'p1',
  hotelId: 'h1',
  roomTypeId: 'rt1',
  name: 'Room only',
  mealPlan: 'EP',
  basePrice: 5000_00,
  weekendPrice: null,
  weekendDays: [],
  extraAdultPrice: 0,
  childPrice: 0,
  cancellation: { nonRefundable: false, tiers: [] },
  active: true,
} as unknown as RatePlan;

function setup() {
  const inventory = new Map<string, InventoryDay>();
  const reservations: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  let failMoveOn: string | null = null;

  const calendar = {
    listRateDays: () => Promise.resolve([]),
    ensureInventoryDay: (_h: string, roomTypeId: string, date: string, total: number) => {
      const key = `${roomTypeId}|${date}`;
      if (!inventory.has(key)) {
        inventory.set(key, {
          id: key,
          roomTypeId,
          date,
          total,
          held: 0,
          booked: 0,
          blocked: 0,
          available: total,
        } as InventoryDay);
      }
      return Promise.resolve(inventory.get(key)!);
    },
    moveRooms: (id: string, move: string, n: number) => {
      const row = inventory.get(id)!;
      if (failMoveOn === row.date) return Promise.resolve(false);
      const ok =
        move === 'hold'
          ? row.available >= n
          : move === 'release_booked'
            ? row.booked >= n
            : row.held >= n;
      if (!ok) return Promise.resolve(false);
      if (move === 'hold') Object.assign(row, { held: row.held + n, available: row.available - n });
      if (move === 'book') Object.assign(row, { held: row.held - n, booked: row.booked + n });
      if (move === 'release_held')
        Object.assign(row, { held: row.held - n, available: row.available + n });
      if (move === 'release_booked')
        Object.assign(row, { booked: row.booked - n, available: row.available + n });
      return Promise.resolve(true);
    },
  };
  const repo = {
    findByIdempotencyKey: (_h: string, key: string) =>
      Promise.resolve(reservations.find((r) => r.idempotencyKey === key) ?? null),
    create: (data: Record<string, unknown>) => {
      const row = { id: `r${reservations.length + 1}`, createdAt: new Date(), ...data };
      reservations.push(row);
      return Promise.resolve(row);
    },
    findById: (_h: string, id: string) =>
      Promise.resolve(reservations.find((r) => r.id === id) ?? null),
    moveStatus: (_h: string, id: string, from: string, data: Record<string, unknown>) => {
      const r = reservations.find((x) => x.id === id);
      if (!r || r.status !== from) return Promise.resolve(false);
      Object.assign(r, data);
      return Promise.resolve(true);
    },
    addEvent: (e: Record<string, unknown>) => {
      events.push(e);
      return Promise.resolve(e);
    },
    listExpired: (now: Date) =>
      Promise.resolve(
        reservations.filter(
          (r) => r.status === 'requested' && (r.holdExpiresAt as Date).getTime() <= now.getTime(),
        ),
      ),
  };
  const rooms = {
    findRoomType: () => Promise.resolve(roomType),
    findRatePlan: () => Promise.resolve(plan),
  };
  const hotels = { findById: () => Promise.resolve(hotel) };

  const service = new ReservationService(
    repo as never,
    rooms as never,
    calendar as never,
    hotels as never,
  );
  return {
    service,
    inventory,
    reservations,
    events,
    failOn: (date: string | null) => (failMoveOn = date),
  };
}

const request = (extra: Partial<BookingRequestInput> = {}): BookingRequestInput => ({
  roomTypeId: 'rt1',
  ratePlanId: 'p1',
  checkIn: plusDays(2),
  checkOut: plusDays(4),
  adults: 2,
  children: 0,
  childAges: null,
  rooms: 1,
  guest: { name: 'Kumar', phone: '917000000000', email: null },
  source: 'chat',
  conversationId: 'c1',
  idempotencyKey: 'chat:m1',
  ...extra,
});

const night = (s: ReturnType<typeof setup>, n: number) => s.inventory.get(`rt1|${plusDays(n)}`)!;

void test('a request holds every night and stores the priced stay', async () => {
  const s = setup();
  const result = await s.service.request(hotel, request());
  assert.ok(result.ok && result.created);
  assert.equal(result.reservation.status, 'requested');
  assert.match(result.reservation.code, /^MH-[A-Z0-9]{6}$/);
  // ₹5,000 × 2 nights + 5% GST.
  assert.equal(result.reservation.total, 10_500_00);
  assert.equal(night(s, 2).held, 1);
  assert.equal(night(s, 3).available, 1);
  assert.equal(s.inventory.has(`rt1|${plusDays(4)}`), false, 'check-out night is not held');
});

void test('the same Confirm twice is one request', async () => {
  const s = setup();
  await s.service.request(hotel, request());
  const again = await s.service.request(hotel, request());
  assert.ok(again.ok && !again.created);
  assert.equal(s.reservations.length, 1);
  assert.equal(night(s, 2).held, 1);
});

void test('a night that cannot be held releases the nights already held', async () => {
  const s = setup();
  s.failOn(plusDays(3));
  const result = await s.service.request(hotel, request());
  assert.deepEqual(result, { ok: false, reason: 'unavailable' });
  assert.equal(night(s, 2).held, 0);
  assert.equal(night(s, 2).available, 2);
  assert.equal(s.reservations.length, 0);
});

void test('the last room cannot be requested twice', async () => {
  const s = setup();
  assert.ok((await s.service.request(hotel, request({ rooms: 2, adults: 4 }))).ok);
  const second = await s.service.request(hotel, request({ idempotencyKey: 'chat:m2' }));
  assert.deepEqual(second, { ok: false, reason: 'unavailable' });
});

void test('accept books the held rooms; a second decision is refused', async () => {
  const s = setup();
  const created = await s.service.request(hotel, request());
  assert.ok(created.ok);
  const decision = await s.service.decide(hotel, created.reservation.id, 'accept', {
    type: 'staff',
    id: 'u1',
  });
  assert.equal(decision.to, 'confirmed');
  assert.equal(night(s, 2).held, 0);
  assert.equal(night(s, 2).booked, 1);
  assert.equal(night(s, 2).available, 1);
  await assert.rejects(
    s.service.decide(hotel, created.reservation.id, 'reject', { type: 'staff' }),
    /cannot be changed/,
  );
});

void test('reject and expiry free the rooms', async () => {
  const s = setup();
  const a = await s.service.request(hotel, request());
  assert.ok(a.ok);
  await s.service.decide(hotel, a.reservation.id, 'reject', { type: 'staff' }, 'Full');
  assert.equal(night(s, 2).available, 2);

  const b = await s.service.request(hotel, request({ idempotencyKey: 'chat:m2' }));
  assert.ok(b.ok);
  const expired = await s.service.expireDue(new Date(Date.now() + 25 * 60 * 60 * 1000));
  assert.equal(expired.length, 1);
  assert.equal(expired[0].to, 'expired');
  assert.equal(night(s, 2).available, 2);
  assert.equal(night(s, 2).held, 0);
});

void test('cancelling a confirmed booking releases the booked rooms', async () => {
  const s = setup();
  const a = await s.service.request(hotel, request());
  assert.ok(a.ok);
  await s.service.decide(hotel, a.reservation.id, 'accept', { type: 'staff' });
  await s.service.decide(hotel, a.reservation.id, 'cancel', { type: 'staff' });
  assert.equal(night(s, 2).booked, 0);
  assert.equal(night(s, 2).available, 2);
});

void test('requests are refused when switched off, too big or in the past', async () => {
  const s = setup();
  const off = { ...hotel, bookingPolicy: { ...hotel.bookingPolicy!, enabled: false } } as Hotel;
  assert.deepEqual(await s.service.request(off, request()), { ok: false, reason: 'disabled' });
  assert.deepEqual(await s.service.request(hotel, request({ adults: 4 })), {
    ok: false,
    reason: 'capacity',
  });
  assert.deepEqual(
    await s.service.request(hotel, request({ checkIn: plusDays(-2), checkOut: plusDays(-1) })),
    { ok: false, reason: 'invalid_stay' },
  );
});

void test('guest messages name the code, room, dates and total', async () => {
  const s = setup();
  const a = await s.service.request(hotel, request());
  assert.ok(a.ok);
  const received = requestReceivedText(a.reservation, 'Pilot Hotel', 'Asia/Kolkata');
  assert.match(received, new RegExp(a.reservation.code));
  assert.match(received, /Deluxe · Room only/);
  assert.match(received, /₹10,500 incl\. GST/);
  assert.match(received, /held until/);
  const { reservation } = await s.service.decide(hotel, a.reservation.id, 'accept', {
    type: 'staff',
  });
  assert.match(decisionText(reservation, 'Pilot Hotel', null)!, /has confirmed your booking/);
});
