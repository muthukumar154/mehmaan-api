/**
 * Real estate, phase 4: Instagram. A listing's post caption, and draft
 * listings made from the business's new Instagram posts.
 * Run: pnpm test:unit
 */
/* eslint-disable @typescript-eslint/require-await -- in-memory fakes of async stores */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Hotel, Listing } from '../../src/generated/prisma-mongo';
import type { ListingInput } from '../../src/realty/listings/listing-types';
import {
  cleanCaption,
  draftFromCaption,
  NOT_GIVEN,
} from '../../src/realty/instagram/caption-draft';
import { ListingImportService } from '../../src/realty/instagram/listing-import.service';
import { finishCaption } from '../../src/retail/instagram/publish-rules';
import type { InstagramMedia } from '../../src/retail/instagram/instagram-media';
import { captionSchema, createSchema } from '../../src/retail/instagram/publish.controller';

const RUPEE = 100;
const LAKH = 1_00_000 * RUPEE;

void test('a rental caption becomes a filled-in draft', () => {
  const draft = draftFromCaption(
    '🏡 2BHK flat for rent in Anna Nagar\nRent 25k/month · 950 sqft, semi furnished\nDM FL-110 for a visit\n#chennairentals #annanagar @greenhome',
    { places: ['Anna Nagar', 'Velachery'], city: 'Chennai', photoFileIds: [] },
  );
  assert.equal(draft.status, 'draft');
  assert.equal(draft.deal, 'rent');
  assert.equal(draft.kind, 'flat');
  assert.equal(draft.bhk, 2);
  assert.equal(draft.rent, 25_000 * RUPEE);
  assert.equal(draft.price, null);
  assert.deepEqual(draft.areas.builtUp, { value: 950, unit: 'sqft' });
  assert.equal(draft.address.locality, 'Anna Nagar');
  assert.equal(draft.address.city, 'Chennai');
  assert.equal(draft.code, 'FL-110');
  assert.equal(draft.title, '2BHK flat for rent in Anna Nagar');
  assert.ok(!draft.description?.includes('#'), 'hashtags are not part of the description');
  assert.ok(!draft.description?.includes('@greenhome'));
});

void test('a plot for sale: price in crore, plot area, no BHK', () => {
  const draft = draftFromCaption(
    'Residential plot near Siruseri, 1.2 cr, 2400 sqft, DTCP approved',
    { places: ['Siruseri'], city: null, photoFileIds: [] },
  );
  assert.equal(draft.deal, 'sale');
  assert.equal(draft.kind, 'plot');
  assert.equal(draft.price, 120 * LAKH);
  assert.equal(draft.bhk, null);
  assert.deepEqual(draft.areas.plot, { value: 2_400, unit: 'sqft' });
  assert.equal(draft.address.locality, 'Siruseri');
  assert.equal(draft.address.city, NOT_GIVEN);
});

void test('a caption that says nothing still makes a valid draft', () => {
  const draft = draftFromCaption(null, { places: [], city: 'Bengaluru', photoFileIds: [] });
  assert.equal(draft.title, 'Flat for sale');
  assert.equal(draft.address.locality, NOT_GIVEN);
  assert.equal(draft.price, null);
  assert.equal(draft.description, null);
  const emoji = draftFromCaption('✨✨✨\n🏠', { places: [], city: null, photoFileIds: [] });
  assert.equal(emoji.title, 'Flat for sale');
  // A price no form would take is left out rather than refused.
  const odd = draftFromCaption('Flat for 50 rupees', { places: [], city: null, photoFileIds: [] });
  assert.equal(odd.price, null);
});

void test('cleanCaption drops hashtags and mentions, keeps the words', () => {
  assert.equal(
    cleanCaption('Sea view villa #ecr #chennai\n\n\n\nCall @us'),
    'Sea view villa\n\nCall',
  );
});

void test("a listing's caption keeps its price and asks for a DM about the code", () => {
  const caption = finishCaption({
    text: '2BHK in Anna Nagar 🏡\nRent ₹24,000/month',
    code: 'FL-102',
    lang: 'en',
    shopHashtags: ['#greenhome'],
    suggested: ['chennairentals'],
    listing: true,
  });
  assert.match(caption, /₹24,000\/month/);
  assert.match(caption, /DM "FL-102" for details and a site visit/);
  assert.match(caption, /#greenhome #chennairentals/);
  // A shop's caption still loses its price line.
  const shop = finishCaption({
    text: 'New kurti\nPrice ₹999',
    code: 'K-1',
    lang: 'en',
    shopHashtags: [],
    suggested: [],
  });
  assert.doesNotMatch(shop, /₹999/);
  assert.match(shop, /to order/);
});

void test('the Posts API takes a listing, never with a product', () => {
  const fileId = 'a'.repeat(32);
  assert.ok(captionSchema.safeParse({ listingId: 'l1' }).success);
  assert.ok(!captionSchema.safeParse({ listingId: 'l1', productId: 'p1' }).success);
  assert.ok(!captionSchema.safeParse({}).success);
  assert.ok(
    createSchema.safeParse({ listingId: 'l1', imageFileId: fileId, caption: 'Hi' }).success,
  );
  assert.ok(
    !createSchema.safeParse({ listingId: 'l1', productId: 'p1', imageFileId: fileId, caption: 'x' })
      .success,
  );
});

// ── New Instagram posts become draft listings ─────────────────────────

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
  Buffer.alloc(200),
]);

function post(id: string, postedAt: string, caption: string | null): InstagramMedia {
  return {
    id,
    caption,
    mediaType: 'IMAGE',
    productType: 'FEED',
    permalink: `https://instagram.com/p/${id}`,
    postedAt,
    photos: [{ url: `https://cdn.example/${id}.jpg`, isVideo: false }],
    ownerId: 'ig1',
  };
}

function harness(feed: InstagramMedia[], madeHere: string[] = []) {
  let shop = {
    id: 'h1',
    slug: 'green-home',
    status: 'active',
    industry: 'realty',
    address: { city: 'Chennai' },
    channel: { instagramAccountId: 'ig1' },
    realtySettings: null,
  } as unknown as Hotel;
  const created: Array<{ input: ListingInput; origin?: { instagramMediaId: string } }> = [];
  const listings: Listing[] = [];
  const stored: string[] = [];
  let files = 0;
  const service = new ListingImportService(
    {
      list: async () => [shop],
      update: async (_id: string, data: { realtySettings: { upsert: { set: object } } }) => {
        shop = {
          ...shop,
          realtySettings: { ...shop.realtySettings, ...data.realtySettings.upsert.set },
        } as Hotel;
        return shop;
      },
    } as never,
    { instagram: async () => ({ token: 't' }) } as never,
    {
      list: async () => listings,
      byInstagramMedia: async (_h: string, mediaId: string) =>
        listings.find((row) => row.instagramMediaId === mediaId) ?? null,
      withInstagramMedia: async (_h: string, ids: string[]) =>
        listings.filter((row) => ids.includes(row.instagramMediaId as string)),
    } as never,
    {
      create: async (_shop: Hotel, input: ListingInput, origin?: { instagramMediaId: string }) => {
        created.push({ input, origin });
        const row = {
          id: `l${created.length}`,
          code: input.code ?? `FL-${100 + created.length}`,
          title: input.title,
          status: input.status,
          instagramMediaId: origin?.instagramMediaId ?? null,
        } as Listing;
        listings.push(row);
        return row;
      },
    } as never,
    {
      madeHere: async (_h: string, ids: string[]) =>
        new Set(ids.filter((id) => madeHere.includes(id))),
      listingsOf: async () => new Map(),
    } as never,
    {
      createFile: async () => ({ id: String(++files).padStart(32, '0') }),
      setStorageKey: async () => undefined,
      deleteFile: async () => undefined,
    } as never,
    {
      list: async () => ({ media: feed, next: null }),
      get: async (_a: unknown, id: string) => feed.find((item) => item.id === id) ?? null,
      download: async () => ({ bytes: JPEG, contentType: 'image/jpeg' }),
    },
    { put: async (key: string) => void stored.push(key) } as never,
  );
  return { service, created, stored, shop: () => shop, feed };
}

void test('the first check only notes the time: older posts are not imported', async () => {
  const h = harness([post('100', '2026-12-20T10:00:00Z', '2BHK flat for rent, 20k')]);
  const first = await h.service.check(h.shop());
  assert.deepEqual(first, { connected: true, first: true, created: [], failed: 0 });
  assert.equal(h.created.length, 0);
  assert.equal(
    h.shop().realtySettings?.instagramCheckedUntil?.toISOString(),
    '2026-12-20T10:00:00.000Z',
  );
});

void test('a new post becomes one draft listing with its photos, once', async () => {
  const h = harness([post('100', '2026-12-20T10:00:00Z', 'old post')], ['300']);
  await h.service.check(h.shop());
  // Two posts later: one made from a listing on the Posts page, one new.
  h.feed.unshift(post('300', '2026-12-27T09:00:00Z', 'FL-102 posted from the Posts page'));
  h.feed.unshift(post('200', '2026-12-27T10:00:00Z', '3BHK villa for sale in ECR, 2.5 cr'));
  const second = await h.service.check(h.shop());
  assert.equal(second.created.length, 1);
  assert.equal(h.created[0].origin?.instagramMediaId, '200');
  assert.equal(h.created[0].input.status, 'draft');
  assert.equal(h.created[0].input.kind, 'villa');
  assert.equal(h.created[0].input.price, 250 * LAKH);
  assert.deepEqual(h.created[0].input.photoFileIds, ['1'.padStart(32, '0')]);
  assert.equal(h.stored.length, 1);
  assert.match(h.created[0].input.owner?.notes ?? '', /instagram\.com\/p\/200/);

  // Checking again finds nothing new.
  const third = await h.service.check(h.shop());
  assert.equal(third.created.length, 0);
  assert.equal(h.created.length, 1);
});

void test('"Make a draft" on an old post works once, then says which listing it is', async () => {
  const h = harness([post('100', '2026-12-20T10:00:00Z', 'Office space for rent in Guindy, 60k')]);
  await h.service.draft(h.shop(), '100').catch(() => undefined); // listingsService.get is not faked
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].input.kind, 'commercial');
  await assert.rejects(h.service.draft(h.shop(), '100'), /already FL-101/);
  await assert.rejects(h.service.draft(h.shop(), '999'), /not found/);
});

void test('without Instagram connected, a check does nothing', async () => {
  const h = harness([]);
  const shop = { ...h.shop(), channel: { instagramAccountId: null } } as unknown as Hotel;
  assert.deepEqual(await h.service.check(shop), {
    connected: false,
    first: false,
    created: [],
    failed: 0,
  });
});
