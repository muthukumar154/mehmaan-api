/**
 * Real estate: listings kept in step with a client's own Supabase table.
 * Run: pnpm test:unit
 */
/* eslint-disable @typescript-eslint/require-await -- in-memory fakes of async stores */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Hotel, Listing } from '../../src/generated/prisma-mongo';
import type { ListingInput } from '../../src/realty/listings/listing-types';
import { isFetchablePhotoUrl } from '../../src/realty/photo-copy';
import { ListingSyncService } from '../../src/realty/supabase/listing-sync.service';
import {
  guessMapping,
  listOf,
  mappingSchema,
  moneyOf,
  rowToInput,
  type Mapping,
  type Row,
} from '../../src/realty/supabase/mapping';
import { checkName, checkProjectUrl } from '../../src/realty/supabase/supabase-source';
import { connectionSchema } from '../../src/realty/supabase/supabase.controller';

const RUPEE = 100;
const LAKH = 1_00_000 * RUPEE;

const COLUMNS = [
  'id',
  'property_name',
  'listing_type',
  'property_type',
  'price',
  'bedrooms',
  'area_sqft',
  'locality',
  'city',
  'latitude',
  'longitude',
  'images',
  'status',
  'created_at',
];
const SAMPLE: Row[] = [
  {
    id: 1,
    property_name: 'Sea-facing 3BHK in Besant Nagar',
    listing_type: 'Sale',
    property_type: 'Apartment',
    price: 145,
    bedrooms: 3,
    area_sqft: 1650,
    locality: 'Besant Nagar',
    city: 'Chennai',
    latitude: 13.0,
    longitude: 80.27,
    images: ['https://cdn.example.com/1a.jpg', 'https://cdn.example.com/1b.jpg'],
    status: 'Active',
    created_at: '2026-12-01',
  },
  {
    id: 2,
    property_name: 'Office in Guindy',
    listing_type: 'Lease',
    property_type: 'Office Space',
    price: 60,
    bedrooms: null,
    area_sqft: 2400,
    locality: 'Guindy',
    city: 'Chennai',
    latitude: null,
    longitude: null,
    images: '{https://cdn.example.com/2.jpg}',
    status: 'Sold',
    created_at: '2026-12-02',
  },
];

void test('guessMapping matches columns by name and values by meaning', () => {
  const { mapping, idColumn } = guessMapping(COLUMNS, SAMPLE);
  assert.equal(idColumn, 'id');
  assert.equal(mapping.title?.column, 'property_name');
  assert.equal(mapping.deal?.column, 'listing_type');
  assert.equal(mapping.kind?.column, 'property_type');
  assert.equal(mapping.price?.column, 'price');
  assert.equal(mapping.price?.unit, 'lakh', 'prices under 1,000 read as lakh');
  assert.equal(mapping.bhk?.column, 'bedrooms');
  assert.equal(mapping.builtUp?.column, 'area_sqft');
  assert.equal(mapping.locality?.column, 'locality');
  assert.equal(mapping.lat?.column, 'latitude');
  assert.equal(mapping.lng?.column, 'longitude');
  assert.equal(mapping.photos?.column, 'images');
  assert.deepEqual(mapping.deal?.values, { sale: 'sale', lease: 'rent' });
  assert.deepEqual(mapping.kind?.values, { apartment: 'flat', officespace: 'commercial' });
  assert.deepEqual(mapping.status?.values, { active: 'available', sold: 'sold' });
  assert.ok(mappingSchema.safeParse(mapping).success);
});

void test('money, lists and value rules', () => {
  assert.equal(moneyOf(4_500_000), 45 * LAKH);
  assert.equal(moneyOf(45, 'lakh'), 45 * LAKH);
  assert.equal(moneyOf('1.2', 'crore'), 120 * LAKH);
  assert.equal(moneyOf('₹45,00,000'), 45 * LAKH);
  assert.equal(moneyOf('45 lakh'), 45 * LAKH);
  assert.equal(moneyOf('25k'), 25_000 * RUPEE);
  assert.equal(moneyOf(''), null);
  assert.equal(moneyOf(0), null);
  assert.deepEqual(listOf(['a', ' b ']), ['a', 'b']);
  assert.deepEqual(listOf('{"x y",z}'), ['x y', 'z']);
  assert.deepEqual(listOf('["https://a/1.jpg","https://a/2.jpg"]'), [
    'https://a/1.jpg',
    'https://a/2.jpg',
  ]);
  assert.deepEqual(listOf('Lift, Gym; Pool'), ['Lift', 'Gym', 'Pool']);
  assert.deepEqual(listOf([{ url: 'https://a/1.jpg' }]), ['https://a/1.jpg']);
  assert.ok(!mappingSchema.safeParse({ deal: { column: 'x', values: { foo: 'lease' } } }).success);
});

void test('rowToInput builds a listing, and a draft when something is missing', () => {
  const { mapping } = guessMapping(COLUMNS, SAMPLE);
  const first = rowToInput(SAMPLE[0], mapping);
  assert.deepEqual(first.problems, []);
  assert.equal(first.input?.status, 'available');
  assert.equal(first.input?.deal, 'sale');
  assert.equal(first.input?.kind, 'flat');
  assert.equal(first.input?.price, 145 * LAKH);
  assert.equal(first.input?.bhk, 3);
  assert.deepEqual(first.input?.areas.builtUp, { value: 1_650, unit: 'sqft' });
  assert.equal(first.input?.mapUrl, 'https://www.google.com/maps?q=13,80.27');
  assert.equal(first.photoUrls.length, 2);

  const office = rowToInput(SAMPLE[1], mapping);
  assert.equal(office.input?.deal, 'rent');
  assert.equal(office.input?.rent, 60_000 * RUPEE, 'a rental with no rent column uses price');
  assert.match(office.problems.join(' '), /read as ₹60,000 a month/);
  assert.equal(office.input?.kind, 'commercial');
  assert.equal(office.input?.status, 'sold');
  assert.deepEqual(office.photoUrls, ['https://cdn.example.com/2.jpg']);

  const bare = rowToInput(
    { id: 3, property_name: 'Hi', listing_type: 'Sale', price: null },
    mapping,
  );
  assert.equal(bare.input?.status, 'draft');
  assert.equal(bare.input?.address.locality, 'Not given');
  assert.match(bare.problems.join(' '), /No area, city, price: kept as a draft/);
  assert.equal(bare.input?.title, 'Flat for sale', 'a title too short is made from the facts');
});

void test('only a Supabase project URL and plain table names are accepted', () => {
  assert.equal(
    checkProjectUrl('https://abcdefghij1234.supabase.co/'),
    'https://abcdefghij1234.supabase.co',
  );
  for (const bad of [
    'http://abcdefghij1234.supabase.co',
    'https://evil.com',
    'https://abcdefghij1234.supabase.co.evil.com',
    'https://localhost',
  ]) {
    assert.throws(() => checkProjectUrl(bad), /project URL/, bad);
  }
  assert.equal(checkName('properties', 'The table'), 'properties');
  assert.throws(() => checkName('properties?select=*', 'The table'));
  assert.throws(() => checkName('a;drop', 'The table'));
  assert.ok(isFetchablePhotoUrl('https://cdn.example.com/a.jpg'));
  for (const bad of [
    'http://cdn.example.com/a.jpg',
    'https://localhost/a.jpg',
    'https://127.0.0.1/a.jpg',
    'https://10.0.0.5/a.jpg',
    'https://169.254.169.254/latest',
    'https://[::1]/a.jpg',
  ]) {
    assert.ok(!isFetchablePhotoUrl(bad), bad);
  }
  assert.ok(
    connectionSchema.safeParse({ url: 'https://abcdefghij1234.supabase.co', table: 't' }).success,
  );
});

// ── The sync, with fakes ──────────────────────────────────────────────

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]),
  Buffer.alloc(200),
]);

function harness(table: Row[], mapping?: Mapping) {
  const used = mapping ?? guessMapping(COLUMNS, SAMPLE).mapping;
  let shop = {
    id: 'h1',
    slug: 'green-home',
    status: 'active',
    industry: 'realty',
    realtySettings: {
      landmarks: [],
      supabase: {
        url: 'https://abcdefghij1234.supabase.co',
        table: 'properties',
        idColumn: 'id',
        mapping: used,
        enabled: true,
      },
    },
  } as unknown as Hotel;
  const listings: Listing[] = [];
  const downloads: string[] = [];
  let files = 0;
  let secret: string | null = 'service-role-secret-value';
  const listingsService = {
    changed: () => undefined,
    create: async (
      _s: Hotel,
      input: ListingInput,
      origin: { externalId: string; externalHash: string; photoSources: string[] },
    ) => {
      const row = {
        id: `l${listings.length + 1}`,
        code: `FL-${101 + listings.length}`,
        ...input,
        owner: { name: 'Owner', phone: '+91 90000 00000', notes: 'keep me' },
        nearby: ['Adyar'],
        source: 'supabase',
        externalId: origin.externalId,
        externalHash: origin.externalHash,
        photoSources: origin.photoSources,
      } as unknown as Listing;
      listings.push(row);
      return row;
    },
    applySync: async (
      _s: Hotel,
      current: Listing,
      input: ListingInput,
      fields: string[],
      sync: { externalHash: string; photoSources: string[] | null },
    ) => {
      const row = listings.find((item) => item.id === current.id) as Listing;
      Object.assign(row, {
        status: input.status,
        price: fields.includes('price') ? input.price : row.price,
        title: fields.includes('title') ? input.title : row.title,
        photoFileIds: input.photoFileIds,
        externalHash: sync.externalHash,
        ...(sync.photoSources ? { photoSources: sync.photoSources } : {}),
      });
      return row;
    },
  };
  const service = new ListingSyncService(
    {
      list: async () => [shop],
      update: async (
        _id: string,
        data: { realtySettings: { upsert: { update: { supabase: { set: object } | null } } } },
      ) => {
        shop = {
          ...shop,
          realtySettings: {
            ...shop.realtySettings,
            supabase: data.realtySettings.upsert.update.supabase?.set ?? null,
          },
        } as Hotel;
        return shop;
      },
    } as never,
    {
      reveal: async () => secret,
      setValue: async (_h: string, _k: string, value: string) => void (secret = value),
      clearValue: async () => void (secret = null),
    } as never,
    {
      synced: async () => listings.filter((item) => item.externalId),
      update: async (_h: string, id: string, data: Partial<Listing>) => {
        const row = listings.find((item) => item.id === id) as Listing;
        Object.assign(row, data);
        return row;
      },
    } as never,
    listingsService as never,
    {
      createFile: async () => ({ id: String(++files).padStart(32, '0') }),
      setStorageKey: async () => undefined,
      deleteFile: async () => undefined,
    } as never,
    {
      rows: async (_c: unknown, from: number, count: number) => table.slice(from, from + count),
    },
    { put: async () => undefined } as never,
  );
  service.download = async (url) => {
    downloads.push(url);
    return { bytes: JPEG };
  };
  return { service, listings, downloads, table, shop: () => shop, secret: () => secret };
}

void test('first sync creates listings with their photos; unchanged rows are skipped', async () => {
  const h = harness(structuredClone(SAMPLE));
  const first = await h.service.sync(h.shop());
  assert.equal(first.created, 2);
  assert.equal(h.listings[0].externalId, '1');
  assert.equal(h.listings[0].photoFileIds.length, 2);
  assert.equal(h.downloads.length, 3);
  assert.equal((h.shop().realtySettings?.supabase?.lastResult as { created: number }).created, 2);

  const again = await h.service.sync(h.shop());
  assert.deepEqual([again.created, again.updated, again.unchanged], [0, 0, 2]);
  assert.equal(h.downloads.length, 3, 'photos are not fetched again');
});

void test('a changed row updates mapped fields only; photos refetch only when the links change', async () => {
  const h = harness(structuredClone(SAMPLE));
  await h.service.sync(h.shop());
  h.table[0].price = 150;
  const priced = await h.service.sync(h.shop());
  assert.equal(priced.updated, 1);
  assert.equal(h.listings[0].price, 150 * LAKH);
  assert.equal(h.listings[0].owner?.notes, 'keep me', "the owner's private box stays");
  assert.deepEqual(h.listings[0].nearby, ['Adyar']);
  assert.equal(h.downloads.length, 3);

  h.table[0].images = ['https://cdn.example.com/1c.jpg'];
  await h.service.sync(h.shop());
  assert.equal(h.downloads.at(-1), 'https://cdn.example.com/1c.jpg');
  assert.deepEqual(h.listings[0].photoSources, ['https://cdn.example.com/1c.jpg']);
});

void test('a row removed in Supabase is hidden as a draft, and shown again when it returns', async () => {
  const h = harness(structuredClone(SAMPLE));
  await h.service.sync(h.shop());
  const removed = h.table.shift() as Row;
  const hidden = await h.service.sync(h.shop());
  assert.equal(hidden.hidden, 1);
  assert.equal(h.listings[0].status, 'draft');
  assert.equal(h.listings[0].externalHash, 'gone:available');
  // Hidden once, not again.
  assert.equal((await h.service.sync(h.shop())).hidden, 0);

  h.table.unshift(removed);
  const back = await h.service.sync(h.shop());
  assert.equal(back.restored, 1);
  assert.equal(h.listings[0].status, 'available');
});

void test('a bad row is reported and the rest still sync', async () => {
  const rows = structuredClone(SAMPLE);
  rows.push({ property_name: 'No id here' });
  rows.push({
    id: 9,
    property_name: 'Tiny',
    listing_type: 'Sale',
    price: 145,
    bedrooms: 99,
    locality: 'Adyar',
    city: 'Chennai',
  });
  const h = harness(rows);
  const result = await h.service.sync(h.shop());
  assert.equal(result.created, 3, 'row 9 still imports; its odd BHK is left out');
  assert.equal(result.failed, 1);
  assert.match(result.problems.join('\n'), /A row has no id/);
  assert.equal(h.listings[2].bhk, null);
});

void test('the key is never part of the status, and disconnecting forgets it', async () => {
  const h = harness(structuredClone(SAMPLE));
  const status = await h.service.statusOf(h.shop());
  assert.equal(status.keySaved, true);
  assert.ok(!JSON.stringify(status).includes('service-role-secret-value'));
  await h.service.disconnect(h.shop());
  assert.equal(h.secret(), null);
});
