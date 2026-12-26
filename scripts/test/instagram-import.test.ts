import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { Hotel, InstagramPost } from '../../src/generated/prisma-mongo';
import {
  mediaOf,
  type InstagramMedia,
  type InstagramMediaClient,
} from '../../src/retail/instagram/instagram-media';
import {
  InstagramPostImportService,
  type PostDraft,
  type PostLink,
} from '../../src/retail/instagram/post-import.service';
import type { ImportItem } from '../../src/retail/products/import.service';
import type { PhotoDetails } from '../../src/retail/products/photo-details';
import { parseInstagramWebhook } from '../../src/instagram/payload';
import {
  instagramInboundJobSchema,
  instagramToInboundTurn,
  toInstagramJobPayload,
} from '../../src/instagram/jobs';
import { postRow } from '../../src/prisma/mongo/repositories/instagram-post.repository';
import { fakeCatalogue, productInput } from './support/fake-catalogue';

const ACCOUNT = '17841400000000001';
const SHOP = { id: 's1', channel: { instagramAccountId: ACCOUNT } } as unknown as Hotel;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const POST: InstagramMedia = {
  id: '18000000000000001',
  caption:
    'New arrival 😍\nCode: KUR-501\nPure cotton kurti\nMRP ₹1999 Offer ₹1499\nSizes: S M L XL',
  mediaType: 'CAROUSEL_ALBUM',
  productType: 'FEED',
  permalink: 'https://www.instagram.com/p/abc/',
  postedAt: '2026-12-01T10:00:00+0000',
  photos: [
    { url: 'https://cdn.test/1.jpg', isVideo: false },
    { url: 'https://cdn.test/2.jpg', isVideo: false },
  ],
  ownerId: ACCOUNT,
};

const AI: PhotoDetails = {
  type: 'kurti',
  name: 'Floral Anarkali Kurti',
  description: 'Anarkali kurti with small flowers.',
  attributes: { fabric: 'Rayon', sleeve: '3/4' },
  photoColours: [],
};

function shop(
  options: {
    ai?: PhotoDetails | Error;
    posts?: InstagramMedia[];
    connected?: boolean;
    /** Linking this post breaks, as when the database is away. */
    breaks?: string;
  } = {},
) {
  const catalogue = fakeCatalogue();
  const media = new Map((options.posts ?? [POST]).map((post) => [post.id, post]));
  const links: InstagramPost[] = [];
  const aiCalls: string[][] = [];

  const client: InstagramMediaClient = {
    list: () => Promise.resolve({ media: [...media.values()], next: null }),
    get: (_access, id) => Promise.resolve(media.get(id) ?? null),
    download: (url) =>
      Promise.resolve(url.includes('gone') ? null : { bytes: JPEG, contentType: 'image/jpeg' }),
  };
  const postRepo = {
    find: (hotelId: string, mediaId: string) =>
      Promise.resolve(links.find((l) => l.hotelId === hotelId && l.mediaId === mediaId) ?? null),
    list: (hotelId: string, ids: string[]) =>
      Promise.resolve(links.filter((l) => l.hotelId === hotelId && ids.includes(l.mediaId))),
    forProduct: (hotelId: string, productId: string) =>
      Promise.resolve(links.filter((l) => l.hotelId === hotelId && l.productId === productId)),
    link: (hotelId: string, post: Omit<InstagramPost, 'id' | 'hotelId' | 'createdAt'>) => {
      if (post.mediaId === options.breaks) return Promise.reject(new Error('database details'));
      const found = links.find((l) => l.hotelId === hotelId && l.mediaId === post.mediaId);
      if (found) Object.assign(found, post);
      else
        links.push({ id: `${hotelId}:${post.mediaId}`, hotelId, createdAt: new Date(), ...post });
      return Promise.resolve();
    },
    unlink: (hotelId: string, mediaId: string) => {
      const index = links.findIndex((l) => l.hotelId === hotelId && l.mediaId === mediaId);
      if (index >= 0) links.splice(index, 1);
      return Promise.resolve();
    },
  };
  const files = {
    createFile: () => {
      const id = randomBytes(16).toString('hex');
      catalogue.stored.add(id);
      return Promise.resolve({ id });
    },
    setStorageKey: () => Promise.resolve(),
    deleteFile: () => Promise.resolve(),
  };
  const photoDetails = {
    read: (_shop: unknown, ids: string[]) => {
      aiCalls.push(ids);
      const answer = options.ai ?? AI;
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve({
        ...answer,
        photoColours: answer.photoColours.length
          ? answer.photoColours
          : ids.map((fileId) => ({ fileId, colour: 'Mustard' })),
      });
    },
  };
  const service = new InstagramPostImportService(
    {
      instagram: () => Promise.resolve(options.connected === false ? null : { token: 't' }),
    } as never,
    postRepo as never,
    catalogue.repo as never,
    catalogue.service,
    catalogue.imports,
    photoDetails as never,
    files as never,
    { mediaUrl: (id: string, name: string) => `https://shop.test/media/${id}/${name}` } as never,
    client,
    {
      put: () => Promise.resolve(),
      stream: () => Promise.resolve(null),
      remove: () => Promise.resolve(),
    },
  );
  return {
    service,
    links,
    aiCalls,
    imports: catalogue.imports,
    products: (id: string) => catalogue.service.get({ id: 's1' }, id),
    create: (input: Parameters<typeof catalogue.service.create>[1]) =>
      catalogue.service.create({ id: 's1' }, input),
  };
}

const linkOf = (draft: PostDraft): PostLink => ({
  mediaId: draft.mediaId,
  permalink: draft.permalink,
  mediaType: draft.mediaType,
  photoFileIds: draft.photos.map((photo) => photo.fileId),
  photoColours: draft.photos.flatMap((photo) =>
    photo.colour ? [{ fileId: photo.fileId, colour: photo.colour }] : [],
  ),
});

/** What the review screen does: the draft through the Excel check. */
async function itemsFor(
  catalogue: ReturnType<typeof shop>,
  drafts: PostDraft[],
): Promise<ImportItem[]> {
  const plan = await catalogue.imports.check(
    { id: 's1' },
    {
      rows: drafts.map((draft, index) => ({
        row: index + 1,
        cells: draft.cells,
        details: draft.details,
      })),
      defaultType: null,
      typeNames: {},
    },
  );
  assert.deepEqual(plan.errors, []);
  return plan.products.map((product) => {
    const item: Partial<typeof product> = { ...product };
    delete item.rows;
    delete item.notes;
    return item as ImportItem;
  });
}

void test('instagram: a post is read from its caption and its photo', async () => {
  const draft = await shop().service.read(SHOP, POST.id, true);
  assert.equal(draft.ai, 'used');
  assert.equal(draft.photos.length, 2);
  assert.deepEqual(draft.cells, {
    code: 'KUR-501',
    price: '1999',
    offerPrice: '1499',
    size: 'S, M, L, XL',
    type: 'kurti',
    name: 'Floral Anarkali Kurti',
    description: 'Anarkali kurti with small flowers.',
    colour: 'Mustard',
  });
  // The owner's caption says cotton; the photo guess is dropped.
  assert.deepEqual(draft.details, { fabric: 'Pure Cotton', sleeve: '3/4' });
  assert.equal(draft.match, null);
  assert.deepEqual(draft.notes, []);
});

void test('instagram: past the daily limit the caption alone is used', async () => {
  const catalogue = shop({ ai: new HttpException('used up', 429) });
  const draft = await catalogue.service.read(SHOP, POST.id, true);
  assert.equal(draft.ai, 'limit');
  assert.equal(draft.cells.type, undefined);
  assert.equal(draft.cells.price, '1999');
  assert.match(draft.notes.join(' '), /used up/);
});

void test('instagram: without AI nothing is sent to the model', async () => {
  const catalogue = shop();
  const draft = await catalogue.service.read(SHOP, POST.id, false);
  assert.equal(draft.ai, 'off');
  assert.equal(catalogue.aiCalls.length, 0);
});

void test('instagram: a price missing from the caption is flagged', async () => {
  const post = { ...POST, caption: 'Restocked 🔁' };
  const draft = await shop({ posts: [post] }).service.read(SHOP, post.id, true);
  assert.equal(draft.cells.price, undefined);
  assert.match(draft.notes.join(' '), /No price/);
});

void test("instagram: another account's post and a missing connection are refused", async () => {
  const other = { ...POST, ownerId: '999' };
  await assert.rejects(shop({ posts: [other] }).service.read(SHOP, POST.id, true), /not found/);
  await assert.rejects(shop({ connected: false }).service.list(SHOP, null), /Connect Instagram/);
  await assert.rejects(
    shop({
      posts: [{ ...POST, photos: [{ url: 'https://cdn.test/gone.jpg', isVideo: false }] }],
    }).service.read(SHOP, POST.id, true),
    /could not be copied/,
  );
});

void test('instagram: a new product is saved hidden with the photos and the link', async () => {
  const catalogue = shop();
  const draft = await catalogue.service.read(SHOP, POST.id, true);
  const [item] = await itemsFor(catalogue, [draft]);
  const results = await catalogue.service.save(SHOP, {
    create: [{ item, post: linkOf(draft) }],
    link: [],
  });
  assert.equal(results[0].status, 'created');
  const product = await catalogue.service.forProduct(SHOP, results[0].productId as string);
  assert.equal(product.length, 1);

  const saved = await catalogue.products(results[0].productId as string);
  assert.equal(saved.active, false);
  assert.equal(saved.code, 'KUR-501');
  assert.equal(saved.price, 199_900);
  assert.equal(saved.offerPrice, 149_900);
  assert.equal(saved.photos.length, 2);
  assert.deepEqual(
    saved.photos.map((photo) => photo.colour),
    ['Mustard', 'Mustard'],
  );
  assert.deepEqual(
    saved.variants.map((variant) => `${variant.colour} ${variant.size}`),
    ['Mustard S', 'Mustard M', 'Mustard L', 'Mustard XL'],
  );

  // The grid shows it as imported, and the same save again changes nothing.
  const { posts } = await catalogue.service.list(SHOP, null);
  assert.equal(posts[0].linked?.code, 'KUR-501');
  const again = await catalogue.service.save(SHOP, {
    create: [{ item, post: linkOf(draft) }],
    link: [],
  });
  assert.equal(again[0].status, 'created');
  assert.equal((await catalogue.products(results[0].productId as string)).photos.length, 2);
});

void test('instagram: a code the shop has links the post and adds only its photos', async () => {
  const catalogue = shop();
  const existing = await catalogue.create(productInput({ code: 'KUR-501', price: 120_000 }));
  const draft = await catalogue.service.read(SHOP, POST.id, true);
  assert.deepEqual(draft.match, {
    productId: existing.id,
    code: 'KUR-501',
    name: 'Blue Anarkali',
    linked: false,
  });
  const results = await catalogue.service.save(SHOP, {
    create: [],
    link: [{ productId: existing.id, post: linkOf(draft) }],
  });
  assert.equal(results[0].status, 'linked');
  const after = await catalogue.products(existing.id);
  assert.equal(after.price, 120_000, "the owner's price is kept");
  assert.equal(after.photos.length, 2);

  // Read again: now it is the linked product, and saving adds no second copy.
  const second = await catalogue.service.read(SHOP, POST.id, true);
  assert.equal(second.match?.linked, true);
  await catalogue.service.save(SHOP, {
    create: [],
    link: [{ productId: existing.id, post: linkOf(second) }],
  });
  assert.equal((await catalogue.products(existing.id)).photos.length, 2);

  await catalogue.service.unlink(SHOP, POST.id);
  assert.equal(catalogue.links.length, 0);
});

void test('instagram: Graph media becomes photos in order, a video by its cover', () => {
  const media = mediaOf({
    id: '1',
    media_type: 'CAROUSEL_ALBUM',
    caption: '  hi ',
    children: {
      data: [
        { media_type: 'IMAGE', media_url: 'https://cdn/1.jpg' },
        { media_type: 'VIDEO', media_url: 'https://cdn/2.mp4', thumbnail_url: 'https://cdn/2.jpg' },
        { media_type: 'IMAGE' },
      ],
    },
  });
  assert.equal(media?.caption, 'hi');
  assert.deepEqual(media?.photos, [
    { url: 'https://cdn/1.jpg', isVideo: false },
    { url: 'https://cdn/2.jpg', isVideo: true },
  ]);
  assert.deepEqual(
    mediaOf({
      id: '2',
      media_type: 'VIDEO',
      media_product_type: 'REELS',
      thumbnail_url: 'https://cdn/r.jpg',
    })?.photos,
    [{ url: 'https://cdn/r.jpg', isVideo: true }],
  );
  assert.equal(mediaOf({}), null);
});

void test('instagram: a shared post or reel keeps its id; a plain share and an echo do not', () => {
  const event = (attachments: unknown[], echo = false) =>
    parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: ACCOUNT,
          messaging: [
            {
              sender: { id: echo ? ACCOUNT : '555' },
              recipient: { id: echo ? '555' : ACCOUNT },
              timestamp: 1_765_000_000_000,
              message: { mid: 'm1', attachments, ...(echo ? { is_echo: true } : {}) },
            },
          ],
        },
      ],
    }).messages[0];
  const post = event([
    { type: 'ig_post', payload: { ig_post_media_id: '1801', title: 'x', url: 'u' } },
  ]);
  assert.equal(post.kind, 'media');
  assert.equal(post.sharedPostId, '1801');
  assert.equal(
    event([{ type: 'ig_reel', payload: { reel_video_id: '1802' } }]).sharedPostId,
    '1802',
  );
  assert.equal(event([{ type: 'share', payload: { url: 'https://x' } }]).sharedPostId, null);
  assert.equal(
    event([{ type: 'ig_post', payload: { ig_post_media_id: '1801' } }], true).sharedPostId,
    null,
  );

  const job = toInstagramJobPayload('s1', post);
  assert.equal(instagramToInboundTurn(instagramInboundJobSchema.parse(job)).sharedPostId, '1801');
});

void test('instagram: the card Instagram makes from a typed phone number is not a message', () => {
  // The number itself arrives as its own text message; answering the card
  // too would say "can't tell which product" in the middle of an order.
  const parsed = parseInstagramWebhook({
    object: 'instagram',
    entry: [
      {
        id: ACCOUNT,
        messaging: [
          {
            sender: { id: '555' },
            recipient: { id: ACCOUNT },
            timestamp: 1_765_000_000_000,
            message: { mid: 'm2', attachments: [{ type: 'template', payload: {} }] },
          },
        ],
      },
    ],
  });
  assert.equal(parsed.messages.length, 0);
});

void test('instagram: only the stored fields reach the database', () => {
  const post = {
    mediaId: '1',
    productId: 'p1',
    permalink: null,
    mediaType: 'IMAGE',
    photoFileIds: ['a'],
    photoColours: [],
  };
  assert.deepEqual(postRow('s1', post), {
    id: 's1:1',
    hotelId: 's1',
    mediaId: '1',
    productId: 'p1',
    permalink: null,
    mediaType: 'IMAGE',
  });
});

void test('instagram: a post that cannot be linked does not stop the others', async () => {
  const second = {
    ...POST,
    id: '18000000000000002',
    caption: 'Code: KUR-502\nPrice ₹999\nSize: M',
  };
  const catalogue = shop({ posts: [POST, second], breaks: POST.id });
  const drafts = [
    await catalogue.service.read(SHOP, POST.id, true),
    await catalogue.service.read(SHOP, second.id, true),
  ];
  const items = await itemsFor(catalogue, drafts);
  const results = await catalogue.service.save(SHOP, {
    create: items.map((item, index) => ({ item, post: linkOf(drafts[index]) })),
    link: [],
  });
  assert.deepEqual(
    results.map((result) => result.status),
    ['failed', 'created'],
  );
  assert.match(results[0].reason ?? '', /choose KUR-501/);
  assert.doesNotMatch(results[0].reason ?? '', /database/);
});
