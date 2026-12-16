/**
 * Hotel-only routes must not exist for a shop, and the retail permissions are
 * split between owners and staff.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';

import { permissionsForRole } from '../../src/auth/policy';
import { PermissionGuard } from '../../src/auth/guards/permission.guard';
import { BookingSetupController } from '../../src/booking/direct/setup.controller';
import { DjuboTestController } from '../../src/booking/djubo-test.controller';
import { ContentController } from '../../src/content/content.controller';
import { PlatformHotelsController } from '../../src/hotels/platform-hotels.controller';
import { InsightsController } from '../../src/insights/insights.controller';
import { ReservationsController } from '../../src/reservations/reservations.controller';

type Controller = { prototype: object };

function check(
  industry: string | null,
  controller: Controller,
  handler: string,
  user: { id: string; role: string } = { id: 'admin', role: 'admin' },
) {
  const guard = new PermissionGuard(
    new Reflector(),
    {
      findByOrganizationIds: () => Promise.resolve([]),
      findBySlug: () => Promise.resolve({ id: 'b1', slug: 'pilot', industry }),
    } as never,
    { findByUser: () => Promise.resolve([]) } as never,
  );
  const method = (controller.prototype as Record<string, unknown>)[handler];
  assert.equal(typeof method, 'function', `${handler} exists`);
  const request = { authUser: user, params: { slug: 'pilot' } };
  return guard.canActivate({
    getHandler: () => method,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as never);
}

const HOTEL_ONLY: Array<[Controller, string]> = [
  [ReservationsController, 'list'],
  [ReservationsController, 'decide'],
  [BookingSetupController, 'view'],
  [DjuboTestController, 'test'],
  [PlatformHotelsController, 'updateBooking'],
  [InsightsController, 'listInquiries'],
  [ContentController, 'createCategory'],
];

for (const [controller, handler] of HOTEL_ONLY) {
  const name = `${(controller as unknown as { name: string }).name}.${handler}`;
  void test(`${name}: open to hotels, 404 for shops`, async () => {
    assert.equal(await check(null, controller, handler), true, 'no industry means hotel');
    assert.equal(await check('hotel', controller, handler), true);
    await assert.rejects(check('retail', controller, handler), /Not available for this business/);
  });
}

void test('shared routes stay open to shops', async () => {
  assert.equal(await check('retail', InsightsController, 'overview'), true);
  assert.equal(await check('retail', PlatformHotelsController, 'updateChannels'), true);
});

void test('a stranger gets the permission error, not the industry', async () => {
  await assert.rejects(
    check('retail', ReservationsController, 'list', { id: 'x', role: 'user' }),
    /Missing permission/,
  );
});

void test('owners manage products; staff read them, change stock and handle orders', () => {
  const owner = permissionsForRole('owner');
  const staff = permissionsForRole('staff');
  for (const p of ['product:read', 'product:manage', 'order:read', 'order:decide'] as const) {
    assert.ok(owner.has(p), `owner ${p}`);
  }
  assert.ok(staff.has('product:read') && staff.has('order:read') && staff.has('order:decide'));
  assert.ok(owner.has('product:stock') && staff.has('product:stock'));
  assert.ok(!staff.has('product:manage'));
});
