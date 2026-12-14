/**
 * Unit tests for booking-engine setup rules and permissions.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { actorCan, buildActor } from '../../src/auth/policy';
import { DEFAULT_BOOKING_POLICY, GSTIN_PATTERN, readPolicy } from '../../src/booking/direct/policy';
import { rangeDates } from '../../src/booking/direct/setup.service';

void test('rangeDates: inclusive range, weekday filter and limits', () => {
  assert.deepEqual(rangeDates({ from: '2027-01-08', to: '2027-01-10' }, 30), [
    '2027-01-08',
    '2027-01-09',
    '2027-01-10',
  ]);
  // Fridays and Saturdays only (8 Jan 2027 is a Friday).
  assert.deepEqual(rangeDates({ from: '2027-01-08', to: '2027-01-16', weekdays: [5, 6] }, 30), [
    '2027-01-08',
    '2027-01-09',
    '2027-01-15',
    '2027-01-16',
  ]);
  assert.throws(() => rangeDates({ from: '2027-01-10', to: '2027-01-08' }, 30), /before the start/);
  assert.throws(() => rangeDates({ from: '2027-01-01', to: '2027-03-01' }, 30), /at most 30/);
});

void test('readPolicy: defaults for hotels without settings, copies otherwise', () => {
  const policy = readPolicy({ bookingPolicy: null });
  assert.deepEqual(policy, DEFAULT_BOOKING_POLICY);
  policy.child.freeUnderAge = 1;
  assert.equal(DEFAULT_BOOKING_POLICY.child.freeUnderAge, 6, 'defaults must not be shared');
});

void test('GSTIN format', () => {
  assert.ok(GSTIN_PATTERN.test('22AAAAA0000A1Z5'));
  assert.ok(!GSTIN_PATTERN.test('22AAAAA0000A1X5'));
  assert.ok(!GSTIN_PATTERN.test('22aaaaa0000a1z5'));
});

void test('permissions: owners manage rooms and rates; staff decide requests only', () => {
  const owner = buildActor({
    userId: 'o',
    userRole: 'user',
    memberships: [{ hotelId: 'h1', role: 'owner' }],
  });
  const staff = buildActor({
    userId: 's',
    userRole: 'user',
    memberships: [{ hotelId: 'h1', role: 'staff' }],
  });
  const admin = buildActor({ userId: 'a', userRole: 'admin', memberships: [] });

  for (const p of [
    'rooms:manage',
    'rates:manage',
    'reservation:read',
    'reservation:decide',
  ] as const) {
    assert.ok(actorCan(owner, p, 'h1'), `owner ${p}`);
    assert.ok(!actorCan(owner, p, 'h2'), `owner ${p} on another hotel`);
  }
  assert.ok(!actorCan(owner, 'platform:manage', 'h1'), 'owner cannot add room types');
  assert.ok(!actorCan(staff, 'rooms:manage', 'h1'));
  assert.ok(!actorCan(staff, 'rates:manage', 'h1'));
  assert.ok(actorCan(staff, 'reservation:decide', 'h1'));
  assert.ok(actorCan(admin, 'platform:manage', 'h1'));
});
