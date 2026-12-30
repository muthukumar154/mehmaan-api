/**
 * Real estate, phase 1: the industry, map links, areas and money, listing
 * rules, and who may reach the listing routes.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';

import { permissionsForRole } from '../../src/auth/policy';
import { PermissionGuard } from '../../src/auth/guards/permission.guard';
import { industryOf } from '../../src/hotels/industry';
import { ProductsController } from '../../src/retail/products/products.controller';
import { ReservationsController } from '../../src/reservations/reservations.controller';
import { ListingsController } from '../../src/realty/listings/listings.controller';
import {
  listingInputSchema,
  nextCode,
  publicListing,
} from '../../src/realty/listings/listing-types';
import { distanceKm, pointFromLink, resolvePoint } from '../../src/realty/maps-link';
import { areaText, rupeesText, toSqft } from '../../src/realty/units';

void test('realty is its own industry; unknown values are still hotels', () => {
  assert.equal(industryOf({ industry: 'realty' }), 'realty');
  assert.equal(industryOf({ industry: 'retail' }), 'retail');
  assert.equal(industryOf({ industry: null }), 'hotel');
  assert.equal(industryOf({ industry: 'bank' }), 'hotel');
});

void test('map points come from every common Google Maps link shape', () => {
  const pin =
    'https://www.google.com/maps/place/Anna+Nagar/@13.0850,80.2101,15z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d13.0878!4d80.2085';
  assert.deepEqual(
    pointFromLink(pin),
    { lat: 13.0878, lng: 80.2085 },
    'the dropped pin wins over the view',
  );
  assert.deepEqual(pointFromLink('https://maps.google.com/?q=12.9716,77.5946'), {
    lat: 12.9716,
    lng: 77.5946,
  });
  assert.deepEqual(pointFromLink('https://www.google.com/maps/search/?api=1&query=12.97%2C77.59'), {
    lat: 12.97,
    lng: 77.59,
  });
  assert.deepEqual(pointFromLink('https://www.google.com/maps/@11.0168,76.9558,14z'), {
    lat: 11.0168,
    lng: 76.9558,
  });
  assert.deepEqual(pointFromLink(' 13.05, 80.25 '), { lat: 13.05, lng: 80.25 });
  assert.equal(pointFromLink('https://www.google.com/maps/place/Anna+Nagar'), null);
  assert.equal(pointFromLink('91.5, 80'), null, 'latitude out of range');
});

void test('short links are followed, but only to Google', async () => {
  const hops: string[] = [];
  const fake = (location: string) =>
    ((url: string) => {
      hops.push(url);
      return Promise.resolve(new Response(null, { status: 302, headers: { location } }));
    }) as unknown as typeof fetch;
  assert.deepEqual(
    await resolvePoint(
      'https://maps.app.goo.gl/abc123',
      fake('https://www.google.com/maps/place/@13.1,80.2,17z'),
    ),
    { lat: 13.1, lng: 80.2 },
  );
  hops.length = 0;
  assert.equal(
    await resolvePoint('https://maps.app.goo.gl/abc', fake('https://evil.example/next')),
    null,
  );
  assert.equal(hops.length, 1, 'stops at a host that is not Google');
  assert.equal(
    await resolvePoint('https://evil.example/maps', fake('x')),
    null,
    'other hosts are never fetched',
  );
});

void test('distance is straight-line kilometres', () => {
  const annaNagar = { lat: 13.085, lng: 80.2101 };
  const tNagar = { lat: 13.0418, lng: 80.2341 };
  const km = distanceKm(annaNagar, tNagar);
  assert.ok(km > 5 && km < 6, `${km}`);
  assert.equal(distanceKm(annaNagar, annaNagar), 0);
});

void test('areas and money read the Indian way', () => {
  assert.equal(toSqft(10, 'cent'), 4356);
  assert.equal(toSqft(1, 'ground'), 2400);
  assert.equal(toSqft(200, 'sqyd'), 1800);
  assert.equal(areaText(1200), '1,200 sq ft');
  assert.equal(areaText(4356, true), '10 cents (4,356 sq ft)');
  assert.equal(areaText(87_120, true), '2 acres (87,120 sq ft)');
  assert.equal(rupeesText(45_00_000_00), '₹45 lakh');
  assert.equal(rupeesText(1_20_00_000_00), '₹1.2 crore');
  assert.equal(rupeesText(18_000_00), '₹18,000');
});

const base = {
  deal: 'sale',
  kind: 'flat',
  title: '2BHK in Anna Nagar',
  price: 85_00_000_00,
  address: { locality: 'Anna Nagar', city: 'Chennai' },
};

void test('a listing needs a price for sale and a rent for rent, except drafts', () => {
  assert.ok(listingInputSchema.safeParse(base).success);
  const noPrice = listingInputSchema.safeParse({ ...base, price: null });
  assert.ok(!noPrice.success && /needs a price/.test(noPrice.error.issues[0].message));
  const noRent = listingInputSchema.safeParse({ ...base, deal: 'rent', price: null });
  assert.ok(!noRent.success && /monthly rent/.test(noRent.error.issues[0].message));
  assert.ok(listingInputSchema.safeParse({ ...base, price: null, status: 'draft' }).success);
  assert.ok(!listingInputSchema.safeParse({ ...base, floor: 9, totalFloors: 4 }).success);
  assert.ok(!listingInputSchema.safeParse({ ...base, possession: 'soon' }).success);
  assert.ok(listingInputSchema.safeParse({ ...base, possession: '2027-06' }).success);
  const pin = listingInputSchema.safeParse({
    ...base,
    address: { ...base.address, pincode: '6000' },
  });
  assert.ok(!pin.success);
});

void test("the owner's details never reach the public view", () => {
  const listing = {
    id: 'l1',
    hotelId: 'h1',
    code: 'FL-101',
    codeKey: 'FL101',
    owner: { name: 'Ravi', phone: '9800000000', notes: null },
    instagramMediaId: null,
    title: 'x',
  } as never;
  const view = publicListing(listing) as Record<string, unknown>;
  assert.equal(view.owner, undefined);
  assert.equal(view.hotelId, undefined);
  assert.ok(!JSON.stringify(view).includes('9800000000'));
  assert.equal(view.code, 'FL-101');
});

void test('codes count up per kind', () => {
  assert.equal(nextCode('FL', []), 'FL-101');
  assert.equal(nextCode('FL', ['FL101', 'FL107', 'PL120', 'FLAT9']), 'FL-108');
});

function check(industry: string | null, controller: { prototype: object }, handler: string) {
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
  const request = { authUser: { id: 'admin', role: 'admin' }, params: { slug: 'pilot' } };
  return guard.canActivate({
    getHandler: () => method,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as never);
}

void test('listing routes are for real estate only, and shop and hotel routes are not for it', async () => {
  for (const handler of ['list', 'create', 'update', 'saveLandmarks']) {
    assert.equal(await check('realty', ListingsController, handler), true);
    await assert.rejects(check('retail', ListingsController, handler), /Not available/);
    await assert.rejects(check(null, ListingsController, handler), /Not available/);
  }
  await assert.rejects(check('realty', ProductsController, 'list'), /Not available/);
  await assert.rejects(check('realty', ReservationsController, 'list'), /Not available/);
});

void test('owners manage listings; staff (agents) only read them', () => {
  assert.ok(permissionsForRole('owner').has('listing:manage'));
  assert.ok(permissionsForRole('staff').has('listing:read'));
  assert.ok(!permissionsForRole('staff').has('listing:manage'));
});
