import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Hotel, InstagramPublish } from '../../src/generated/prisma-mongo';
import { REQUIRE_PERMISSION_KEY } from '../../src/auth/decorators';
import { permissionsForRole } from '../../src/auth/policy';
import type { PublishStatus } from '../../src/prisma/mongo/repositories/instagram-publish.repository';
import {
  audioTrack,
  containerForm,
  PublishError,
  publishFailure,
  type AudioTrack,
  type ContainerInput,
  type ContainerStatus,
  type InstagramPublisher,
} from '../../src/retail/instagram/instagram-publish.client';
import {
  captionSchema,
  createSchema,
  InstagramPublishController,
  productSchema,
} from '../../src/retail/instagram/publish.controller';
import {
  captionFacts,
  captionProblem,
  captionPrompt,
  finishCaption,
  HASHTAG_MAX,
  jpegSize,
  photoProblem,
  reelProblem,
  RETRY_DELAYS_MS,
  scheduleProblem,
  shopLanguage,
  withoutPrices,
} from '../../src/retail/instagram/publish-rules';
import { InstagramPublishService, isMetaCdn } from '../../src/retail/instagram/publish.service';

/** A JPEG header with a frame of this size; enough for jpegSize. */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([
    0xff,
    0xe0,
    0x00,
    0x10,
    ...Buffer.from('JFIF\0'),
    1,
    1,
    0,
    0,
    1,
    0,
    1,
    0,
    0,
  ]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.set([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

// ── Rules ─────────────────────────────────────────────────────────────

void test('jpegSize reads the frame size; photoProblem keeps to what Instagram takes', () => {
  assert.deepEqual(jpegSize(jpeg(1080, 1350)), { width: 1080, height: 1350 });
  assert.equal(photoProblem(jpeg(1080, 1350)), null); // 4:5
  assert.equal(photoProblem(jpeg(1080, 1080)), null); // 1:1
  assert.equal(photoProblem(jpeg(1440, 754)), null); // 1.91:1
  assert.match(photoProblem(jpeg(1080, 1920)) ?? '', /4:5/); // a phone story shape
  assert.match(photoProblem(jpeg(300, 300)) ?? '', /too small/);
  assert.match(photoProblem(jpeg(2000, 2000)) ?? '', /too big/);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.match(photoProblem(png) ?? '', /JPEG/);
});

void test('captions keep to 2,200 characters and 30 hashtags', () => {
  assert.equal(captionProblem('New kurti! #kurti'), null);
  assert.match(captionProblem(' ') ?? '', /Write a caption/);
  assert.match(captionProblem('a'.repeat(2_201)) ?? '', /2,200/);
  const tags = Array.from({ length: HASHTAG_MAX + 1 }, (_, i) => `#tag${i}`).join(' ');
  assert.match(captionProblem(tags) ?? '', /30 hashtags/);
});

void test('a scheduled time is 5 minutes to 75 days ahead', () => {
  const now = new Date('2026-12-25T10:00:00Z');
  assert.match(scheduleProblem(new Date('2026-12-25T10:04:00Z'), now) ?? '', /5 minutes/);
  assert.equal(scheduleProblem(new Date('2026-12-25T10:06:00Z'), now), null);
  assert.match(scheduleProblem(new Date('2027-03-15T10:00:00Z'), now) ?? '', /75 days/);
});

void test('finishCaption adds the DM line, then shop hashtags before the model ones, without repeats', () => {
  const caption = finishCaption({
    text: 'Festive ready! ✨\nJust ₹1,299 only\nSizes S M L',
    code: 'KUR-102',
    lang: 'en',
    shopHashtags: ['#rebelstore', 'kurti'],
    suggested: ['#Kurti', '#ethnicwear', 'not a tag', '#festive'],
  });
  assert.equal(
    caption,
    'Festive ready! ✨\nSizes S M L\n\nDM "KUR-102" to order 📩\n\n#rebelstore #kurti #ethnicwear #festive',
  );
  const tanglish = finishCaption({
    text: 'Semma look!',
    code: 'KUR-1',
    lang: 'tanglish',
    shopHashtags: [],
    suggested: [],
  });
  assert.match(tanglish, /DM pannunga "KUR-1"/);
  const many = finishCaption({
    text: 'x',
    code: 'C',
    lang: 'en',
    shopHashtags: Array.from({ length: 40 }, (_, i) => `#t${i}`),
    suggested: [],
  });
  assert.equal(captionProblem(many), null);
});

void test("shopLanguage follows the customers' recent messages", () => {
  assert.equal(shopLanguage([]), 'en');
  assert.equal(shopLanguage(['price?', 'what sizes do you have', 'is this available']), 'en');
  assert.equal(shopLanguage(['evlo price', 'size iruka', 'what colours', 'KUR-1']), 'tanglish');
  assert.equal(
    shopLanguage(['kitna hai', 'what sizes', 'is this cotton', 'do you ship']),
    'hinglish',
  );
});

void test('publishFailure tells a fixable problem from one worth trying again', () => {
  assert.equal(publishFailure(400, { error: { code: 190 } }).kind, 'permanent');
  assert.match(publishFailure(400, { error: { code: 10 } }).message, /instagram_content_publish/);
  assert.equal(
    publishFailure(400, { error: { code: 9, error_subcode: 2207042 } }).kind,
    'permanent',
  );
  assert.equal(
    publishFailure(400, { error: { code: 36003, error_subcode: 2207009 } }).kind,
    'permanent',
  );
  assert.equal(publishFailure(500, {}).kind, 'temporary');
  assert.equal(publishFailure(400, { error: { code: 4 } }).kind, 'temporary');
  assert.equal(publishFailure(400, { error: { code: 1, is_transient: true } }).kind, 'temporary');
});

void test('only owners may use the Posts page', () => {
  assert.equal(permissionsForRole('staff').has('product:manage'), false);
  assert.equal(permissionsForRole('owner').has('product:manage'), true);
  const proto = InstagramPublishController.prototype as unknown as Record<string, object>;
  for (const route of [
    'list',
    'photo',
    'caption',
    'settings',
    'create',
    'update',
    'cancel',
    'retry',
  ]) {
    assert.equal(
      Reflect.getMetadata(REQUIRE_PERMISSION_KEY, proto[route]),
      'product:manage',
      route,
    );
  }
});

// ── The service ───────────────────────────────────────────────────────

const ACCOUNT = '17841400000000001';
const PRODUCT = {
  id: 'p1',
  hotelId: 's1',
  code: 'KUR-102',
  name: 'Blue Anarkali',
  description: null,
  price: 129_900,
  offerPrice: null,
  type: 'kurti',
};

interface Options {
  connected?: boolean;
  photo?: Buffer;
  /** Each call answers with the next one; the last repeats. */
  create?: Array<string | PublishError>;
  status?: ContainerStatus[];
  publish?: Array<string | PublishError>;
  quota?: number | null;
  whatsappAlert?: boolean;
  contactEmail?: string | null;
  /** The song Instagram offers for `audio()`; null: no longer offered. */
  track?: AudioTrack | null;
  renderFails?: boolean;
}

const TRACK: AudioTrack = {
  audioId: '467050304396237',
  title: 'Door Na Jana',
  artist: 'Some Artist',
  durationMs: 183_500,
  coverUrl: 'https://cdn.test/cover.jpg',
  previewUrl: null,
  instagramUrl: 'https://www.instagram.com/reels/audio/467050304396237/',
};

function setup(options: Options = {}) {
  let clock = new Date('2026-12-25T10:00:00Z');
  const rows: InstagramPublish[] = [];
  const jobs: Array<{ idempotencyKey: string; runAt?: Date }> = [];
  const links: Array<{ mediaId: string; productId: string }> = [];
  const unlinks: string[] = [];
  const mails: Array<{ key: string; data: { reason: string; code: string } }> = [];
  const templates: Array<{ to: string; name: string; bodyParams: string[] }> = [];
  const calls = { create: 0, status: 0, publish: 0, search: 0 };
  const containers: ContainerInput[] = [];
  const renders: number[] = [];
  const videos = new Map<string, Buffer>();
  const made = new Map<string, { kind: string; originalName: string }>();
  const modelRequests: Array<{ system: string; messages: Array<{ images?: unknown[] }> }> = [];
  const files = new Map<string, Buffer>();

  const shop = {
    id: 's1',
    slug: 'rebel',
    name: 'REBEL',
    contact: { email: options.contactEmail === undefined ? 'shop@test.dev' : options.contactEmail },
    channel: {
      instagramAccountId: options.connected === false ? null : ACCOUNT,
      instagramUsername: 'rebel',
      whatsappPhoneNumberId: 'wa1',
    },
    postSettings: options.whatsappAlert
      ? {
          hashtags: [],
          alertPhone: '919800000000',
          alertTemplate: 'post_failed',
          alertTemplateLanguage: 'en',
        }
      : null,
  } as unknown as Hotel;

  const next = <T>(list: T[] | undefined, count: number, fallback: T): T =>
    list?.length ? list[Math.min(count, list.length - 1)] : fallback;
  const publisher: InstagramPublisher = {
    quotaLeft: () => Promise.resolve(options.quota === undefined ? 50 : options.quota),
    createContainer: (_access, container) => {
      containers.push(container);
      const answer = next(options.create, calls.create++, 'c1');
      return answer instanceof PublishError ? Promise.reject(answer) : Promise.resolve(answer);
    },
    containerStatus: () => Promise.resolve(next(options.status, calls.status++, 'FINISHED')),
    publish: () => {
      const answer = next(options.publish, calls.publish++, '18000000000000009');
      return answer instanceof PublishError ? Promise.reject(answer) : Promise.resolve(answer);
    },
    permalink: () => Promise.resolve('https://www.instagram.com/p/new/'),
    searchAudio: () => (calls.search++, Promise.resolve([TRACK])),
    audio: () => Promise.resolve(options.track === undefined ? TRACK : options.track),
  };
  const renderer = {
    render: (_photo: Buffer, seconds: number) => {
      renders.push(seconds);
      return options.renderFails
        ? Promise.reject(new Error('ffmpeg exploded'))
        : Promise.resolve(Buffer.from('mp4-bytes'));
    },
  };

  const repo = {
    create: (input: Partial<InstagramPublish>) => {
      const row = {
        id: randomBytes(16).toString('hex'),
        status: 'scheduled',
        containerId: null,
        mediaId: null,
        permalink: null,
        publishedAt: null,
        attempts: 0,
        lastError: null,
        failureSeenAt: null,
        kind: 'photo',
        music: null,
        reelSeconds: null,
        videoFileId: null,
        createdAt: clock,
        updatedAt: clock,
        ...input,
      } as InstagramPublish;
      rows.push(row);
      return Promise.resolve({ ...row });
    },
    find: (hotelId: string, id: string) =>
      Promise.resolve(rows.find((r) => r.id === id && r.hotelId === hotelId) ?? null),
    findById: (id: string) => Promise.resolve(rows.find((r) => r.id === id) ?? null),
    list: (hotelId: string, statuses: PublishStatus[]) =>
      Promise.resolve(
        rows.filter((r) => r.hotelId === hotelId && statuses.includes(r.status as PublishStatus)),
      ),
    counts: (hotelId: string) => {
      const mine = rows.filter((r) => r.hotelId === hotelId);
      const count = (status: string) => mine.filter((r) => r.status === status).length;
      return Promise.resolve({
        scheduled: count('scheduled'),
        publishing: count('publishing'),
        published: count('published'),
        failed: count('failed'),
        cancelled: count('cancelled'),
        failedUnseen: mine.filter((r) => r.status === 'failed' && !r.failureSeenAt).length,
      });
    },
    move: (id: string, from: PublishStatus[], data: Partial<InstagramPublish>) => {
      const row = rows.find((r) => r.id === id);
      if (!row || !from.includes(row.status as PublishStatus)) return Promise.resolve(false);
      Object.assign(row, data, { updatedAt: clock });
      return Promise.resolve(true);
    },
    update: (id: string, data: Partial<InstagramPublish>) => {
      const row = rows.find((r) => r.id === id);
      if (!row) return Promise.reject(new Error('missing'));
      Object.assign(row, data, { updatedAt: clock });
      return Promise.resolve({ ...row });
    },
    markFailuresSeen: (hotelId: string) => {
      for (const row of rows) {
        if (row.hotelId === hotelId && row.status === 'failed' && !row.failureSeenAt)
          row.failureSeenAt = clock;
      }
      return Promise.resolve();
    },
  };
  const fileOf = (id: string) =>
    files.has(id)
      ? { id, kind: 'image', storageKey: `s1/${id}.jpg`, originalName: 'post.jpg' }
      : made.has(id) && videos.has(`s1/${id}.mp4`)
        ? { id, ...made.get(id), storageKey: `s1/${id}.mp4` }
        : null;
  const fileRepo = {
    listFiles: (_shop: string, ids: string[]) =>
      Promise.resolve(ids.flatMap((id) => fileOf(id) ?? [])),
    findFile: (id: string) => Promise.resolve(fileOf(id)),
    createFile: (input: { kind: string; originalName: string }) => {
      const id = randomBytes(16).toString('hex');
      made.set(id, { kind: input.kind, originalName: input.originalName });
      return Promise.resolve({ id });
    },
    setStorageKey: () => Promise.resolve(),
    deleteFile: () => Promise.resolve(),
    markLinked: () => Promise.resolve(),
  };
  const storage = {
    put: (key: string, bytes: Buffer) => (videos.set(key, bytes), Promise.resolve()),
    stream: (key: string) => {
      const bytes = files.get(key.replace(/^s1\//, '').replace(/\.jpg$/, ''));
      return Promise.resolve(bytes ? Readable.from([bytes]) : null);
    },
    remove: () => Promise.resolve(),
  };

  const service = new InstagramPublishService(
    repo as never,
    {
      link: (_h: string, post: { mediaId: string; productId: string }) => (
        links.push(post),
        Promise.resolve()
      ),
      unlink: (_h: string, mediaId: string) => (unlinks.push(mediaId), Promise.resolve()),
    } as never,
    {
      find: (_h: string, id: string) => Promise.resolve(id === PRODUCT.id ? PRODUCT : null),
      variants: () => Promise.resolve([{ size: 'M', colour: '', inStock: true }]),
    } as never,
    { types: () => Promise.resolve([{ id: 'kurti', label: 'Kurti' }]) } as never,
    fileRepo as never,
    { findById: () => Promise.resolve(shop) } as never,
    {
      enqueue: (job: { idempotencyKey: string; runAt?: Date }) => (
        jobs.push(job),
        Promise.resolve(job)
      ),
    } as never,
    {
      instagram: () => Promise.resolve({ token: 't' }),
      whatsApp: () => Promise.resolve({ token: 'wt', businessAccountId: null }),
    } as never,
    { add: () => Promise.resolve(1) } as never,
    {
      complete: (request: { system: string; messages: Array<{ images?: unknown[] }> }) => {
        modelRequests.push(request);
        return Promise.resolve({
          text: JSON.stringify({ caption: 'Fresh drop!', hashtags: ['#kurti'] }),
        });
      },
    } as never,
    { listForHotel: () => Promise.resolve({ conversations: [], total: 0 }) } as never,
    { mediaUrl: (id: string, name: string) => `https://api.test/media/${id}/${name}` } as never,
    publisher,
    storage,
    renderer,
    {
      notifyPostFailed: (input: { key: string; data: { reason: string; code: string } }) => {
        if (!shop.contact?.email) return Promise.resolve(null);
        mails.push(input);
        return Promise.resolve({});
      },
    } as never,
    {
      sendTemplate: (input: { to: string; name: string; bodyParams: string[] }) => {
        templates.push(input);
        return Promise.resolve({ providerMessageId: 'w1' });
      },
    } as never,
  );
  service.now = () => clock;
  service.sleep = () => Promise.resolve();

  const photo = (bytes = options.photo ?? jpeg(1080, 1350)) => {
    const id = randomBytes(16).toString('hex');
    files.set(id, bytes);
    return id;
  };
  return {
    service,
    shop,
    rows,
    jobs,
    links,
    unlinks,
    mails,
    templates,
    calls,
    containers,
    renders,
    modelRequests,
    photo,
    advance: (ms: number) => (clock = new Date(clock.getTime() + ms)),
    at: () => clock,
  };
}

const input = (imageFileId: string, scheduledFor: Date | null = null) => ({
  productId: PRODUCT.id,
  imageFileId,
  caption: 'Blue Anarkali ₹1,299\n\nDM "KUR-102" to order',
  scheduledFor,
});

void test('post now: container, publish, then comments on the post reach the product', async () => {
  const s = setup();
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  assert.equal(post.status, 'scheduled');
  assert.equal(s.jobs.length, 1);
  assert.equal(s.jobs[0].runAt?.getTime(), s.at().getTime());

  assert.equal(await s.service.run(post.id), 'published');
  const row = s.rows[0];
  assert.equal(row.status, 'published');
  assert.equal(row.mediaId, '18000000000000009');
  assert.equal(row.permalink, 'https://www.instagram.com/p/new/');
  assert.deepEqual(s.links, [
    { mediaId: '18000000000000009', productId: 'p1', permalink: row.permalink, mediaType: 'IMAGE' },
  ]);
});

void test('a scheduled post waits for its job; a later reschedule makes the old job a no-op', async () => {
  const s = setup();
  const at = new Date(s.at().getTime() + 60 * 60_000);
  const post = await s.service.create(s.shop, 'u1', input(s.photo(), at));
  assert.equal(s.jobs[0].runAt?.getTime(), at.getTime());

  const later = new Date(at.getTime() + 60 * 60_000);
  await s.service.update(s.shop, post.id, { scheduledFor: later });
  assert.equal(s.jobs.length, 2);
  s.advance(60 * 60_000); // the first job's time
  assert.equal(await s.service.run(post.id), 'skipped');
  assert.equal(s.calls.create, 0);
  s.advance(60 * 60_000);
  assert.equal(await s.service.run(post.id), 'published');
});

void test('a temporary error is tried again later, reusing the container', async () => {
  const s = setup({
    status: [
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'IN_PROGRESS',
      'FINISHED',
    ],
  });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  assert.equal(await s.service.run(post.id), 'retrying');
  assert.equal(s.rows[0].status, 'scheduled');
  assert.equal(s.rows[0].attempts, 1);
  assert.equal(s.rows[0].containerId, 'c1');
  assert.equal(s.jobs.at(-1)?.runAt?.getTime(), s.at().getTime() + RETRY_DELAYS_MS[0]);

  s.advance(RETRY_DELAYS_MS[0]);
  assert.equal(await s.service.run(post.id), 'published');
  assert.equal(s.calls.create, 1, 'no second container');
});

void test('a permanent error fails at once and tells the owner by email and WhatsApp', async () => {
  const expired = new PublishError(
    'permanent',
    'The Instagram connection has expired. Paste a new token in Channels.',
  );
  const s = setup({ create: [expired], whatsappAlert: true });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  assert.equal(await s.service.run(post.id), 'failed');
  assert.equal(s.rows[0].status, 'failed');
  assert.equal(s.rows[0].lastError, expired.message);
  assert.equal(s.mails.length, 1);
  assert.equal(s.mails[0].data.code, 'KUR-102');
  assert.deepEqual(s.templates, [
    {
      phoneNumberId: 'wa1',
      token: 'wt',
      to: '919800000000',
      name: 'post_failed',
      language: 'en',
      bodyParams: ['KUR-102', expired.message],
    },
  ]);

  const list = await s.service.list(s.shop, 'scheduled');
  assert.equal(list.counts.failedUnseen, 1, 'the menu badge shows it');
  await s.service.list(s.shop, 'failed');
  assert.equal((await s.service.list(s.shop, 'scheduled')).counts.failedUnseen, 0);
});

void test('temporary errors give up after the last retry, about half an hour', async () => {
  const busy = new PublishError('temporary', 'Instagram is busy.');
  const s = setup({ create: [busy] });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  for (const delay of RETRY_DELAYS_MS) {
    assert.equal(await s.service.run(post.id), 'retrying');
    s.advance(delay);
  }
  assert.equal(await s.service.run(post.id), 'failed');
  assert.equal(s.rows[0].attempts, RETRY_DELAYS_MS.length + 1);
  assert.equal(s.mails.length, 1);
  assert.equal(s.templates.length, 0, 'no WhatsApp alert unless set up');
  const total = RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  assert.equal(total, 31 * 60_000);
});

void test('a cancelled post is never posted; a published one is not posted twice', async () => {
  const s = setup();
  const later = new Date(s.at().getTime() + 30 * 60_000);
  const cancelled = await s.service.create(s.shop, 'u1', input(s.photo(), later));
  await s.service.cancel(s.shop, cancelled.id);
  s.advance(30 * 60_000);
  assert.equal(await s.service.run(cancelled.id), 'skipped');
  await assert.rejects(s.service.cancel(s.shop, cancelled.id), ConflictException);

  const now = await s.service.create(s.shop, 'u1', input(s.photo()));
  assert.equal(await s.service.run(now.id), 'published');
  assert.equal(await s.service.run(now.id), 'skipped');
  assert.equal(s.calls.publish, 1);
});

void test('an answer lost after publishing is not posted again', async () => {
  const s = setup({ status: ['PUBLISHED'] });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  s.rows[0].containerId = 'c-earlier';
  assert.equal(await s.service.run(post.id), 'published');
  assert.equal(s.calls.publish, 0);
});

void test("Instagram's daily limit fails the post without a container", async () => {
  const s = setup({ quota: 0 });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  assert.equal(await s.service.run(post.id), 'failed');
  assert.match(s.rows[0].lastError ?? '', /limit/);
  assert.equal(s.calls.create, 0);
});

void test('a failed post can be tried again', async () => {
  const s = setup({ create: [new PublishError('permanent', 'No permission.'), 'c2'] });
  const post = await s.service.create(s.shop, 'u1', input(s.photo()));
  await s.service.run(post.id);
  s.advance(60_000);
  const retried = await s.service.retry(s.shop, post.id);
  assert.equal(retried.status, 'scheduled');
  assert.equal(retried.attempts, 0);
  assert.equal(await s.service.run(post.id), 'published');
});

void test('a post needs Instagram, a fitting photo, a caption and a time ahead', async () => {
  const offline = setup({ connected: false });
  await assert.rejects(
    offline.service.create(offline.shop, 'u1', input(offline.photo())),
    ConflictException,
  );
  const s = setup();
  await assert.rejects(s.service.create(s.shop, 'u1', input(s.photo(jpeg(1080, 1920)))), /4:5/);
  await assert.rejects(
    s.service.create(s.shop, 'u1', { ...input(s.photo()), caption: '' }),
    BadRequestException,
  );
  await assert.rejects(
    s.service.create(s.shop, 'u1', input(s.photo(), new Date(s.at().getTime() + 60_000))),
    /5 minutes/,
  );
  assert.equal(s.rows.length, 0);
});

void test('a caption draft ends with the DM line and the shop hashtags', async () => {
  const s = setup();
  (s.shop as unknown as { postSettings: object }).postSettings = { hashtags: ['#rebel'] };
  const draft = await s.service.draftCaption(s.shop, { productId: PRODUCT.id }, null);
  assert.equal(draft.lang, 'en');
  assert.equal(draft.caption, 'Fresh drop!\n\nDM "KUR-102" to order 📩\n\n#rebel #kurti');
});

void test('a photo post with no product publishes without a product link', async () => {
  const s = setup();
  const post = await s.service.create(s.shop, 'u1', { ...input(s.photo()), productId: null });
  assert.equal(post.product, null);
  assert.equal(await s.service.run(post.id), 'published');
  assert.equal(s.rows[0].status, 'published');
  assert.deepEqual(s.links, [], 'comments on it go to the owner, not a product');
});

void test('a failed photo post is named as such in the alerts', async () => {
  const s = setup({
    create: [new PublishError('permanent', 'No permission.')],
    whatsappAlert: true,
  });
  const post = await s.service.create(s.shop, 'u1', { ...input(s.photo()), productId: null });
  assert.equal(await s.service.run(post.id), 'failed');
  assert.equal(s.mails[0].data.code, 'your photo post');
  assert.deepEqual(s.templates[0].bodyParams, ['your photo post', 'No permission.']);
});

void test('a caption from the photo sends the photo, with no DM line', async () => {
  const s = setup();
  (s.shop as unknown as { postSettings: object }).postSettings = { hashtags: ['#rebel'] };
  const draft = await s.service.draftCaption(s.shop, { imageFileId: s.photo() }, 'en');
  assert.equal(draft.caption, 'Fresh drop!\n\n#rebel #kurti');
  const request = s.modelRequests[0];
  assert.match(request.system, /one photo the shop will post/);
  assert.equal(request.messages[0].images?.length, 1);
  await assert.rejects(
    s.service.draftCaption(s.shop, { imageFileId: 'f'.repeat(32) }, 'en'),
    /missing/,
  );
});

void test('finishCaption without a product code has no DM line', () => {
  assert.equal(
    finishCaption({
      text: 'Diwali sale!',
      code: null,
      lang: 'en',
      shopHashtags: ['#rebel'],
      suggested: [],
    }),
    'Diwali sale!\n\n#rebel',
  );
});

void test('a caption is drafted from a product or a photo, not both or neither', () => {
  const photo = 'a'.repeat(32);
  assert.equal(captionSchema.safeParse({ productId: 'p1' }).success, true);
  assert.equal(captionSchema.safeParse({ imageFileId: photo, lang: 'en' }).success, true);
  assert.equal(captionSchema.safeParse({}).success, false);
  assert.equal(captionSchema.safeParse({ productId: 'p1', imageFileId: photo }).success, false);
});

// ── Photo with music: a Reel ─────────────────────────────────────────────

const reel = (seconds: 7 | 15 | 30 = 15) => ({ audioId: TRACK.audioId, seconds });

void test('Meta audio rows map to tracks; search uses …_uri and the lookup …_url', () => {
  assert.deepEqual(
    audioTrack({
      audio_id: '1',
      title: ' Saraswati ',
      duration_in_ms: 263267,
      cover_artwork_thumbnail_uri: 'https://cdn/u.jpg',
      download_url: null,
      on_platform_audio_preview_link: 'https://www.instagram.com/reels/audio/1/',
    }),
    {
      audioId: '1',
      title: 'Saraswati',
      artist: null,
      durationMs: 263267,
      coverUrl: 'https://cdn/u.jpg',
      previewUrl: null,
      instagramUrl: 'https://www.instagram.com/reels/audio/1/',
    },
  );
  assert.equal(
    audioTrack({ audio_id: '2', cover_artwork_thumbnail_url: 'https://cdn/l.jpg' })?.coverUrl,
    'https://cdn/l.jpg',
  );
  assert.equal(audioTrack({ title: 'no id' }), null);
});

void test('a Reel container carries the video, the song and share_to_feed; a photo is unchanged', () => {
  const form = containerForm({
    kind: 'reel',
    videoUrl: 'https://x/v.mp4',
    audioId: '42',
    caption: 'Hi',
  });
  assert.equal(form.media_type, 'REELS');
  assert.equal(form.video_url, 'https://x/v.mp4');
  assert.equal(form.share_to_feed, 'true');
  assert.deepEqual(JSON.parse(form.audio_configuration), {
    audio_id: '42',
    audio_volume: 100,
    video_volume: 1,
  });
  assert.deepEqual(containerForm({ kind: 'photo', imageUrl: 'https://x/p.jpg', caption: 'Hi' }), {
    image_url: 'https://x/p.jpg',
    caption: 'Hi',
  });
});

void test('reel rules: lengths, songs too short, 9:16 photos only for Reels', () => {
  assert.equal(reelProblem(15, 183_500), null);
  assert.match(reelProblem(30, 20_000) ?? '', /only 20 seconds/);
  assert.match(reelProblem(10, 183_500) ?? '', /7, 15 or 30/);
  assert.match(photoProblem(jpeg(1080, 1920)) ?? '', /4:5/);
  assert.equal(photoProblem(jpeg(1080, 1920), true), null);
  assert.equal(
    createSchema.safeParse({
      imageFileId: 'a'.repeat(32),
      caption: 'x',
      reel: { audioId: '1', seconds: 12 },
    }).success,
    false,
  );
  assert.equal(
    createSchema.safeParse({
      imageFileId: 'a'.repeat(32),
      caption: 'x',
      reel: { audioId: '1', seconds: 30 },
    }).success,
    true,
  );
  assert.equal(
    publishFailure(400, { error: { code: 100, message: 'The audio is not available' } }).kind,
    'permanent',
  );
  assert.equal(
    publishFailure(500, { error: { code: 2, message: 'audio service down' } }).kind,
    'temporary',
  );
});

void test('a Reel renders once, publishes as REELS with the song, and links comments as VIDEO', async () => {
  const s = setup();
  const post = await s.service.create(s.shop, 'u1', {
    ...input(s.photo(jpeg(1080, 1920))),
    reel: reel(15),
  });
  assert.equal(post.kind, 'reel');
  assert.deepEqual(post.music?.title, 'Door Na Jana');
  assert.equal(post.reelSeconds, 15);
  assert.ok(s.jobs.some((job) => job.idempotencyKey.startsWith('ig-render:')));

  assert.equal(await s.service.render(post.id), 'rendered');
  assert.deepEqual(s.renders, [15]);
  assert.equal(await s.service.run(post.id), 'published');
  assert.deepEqual(s.renders, [15], 'the stored video is reused');
  const sent = s.containers[0];
  assert.equal(sent.kind, 'reel');
  assert.ok(sent.kind === 'reel' && sent.videoUrl.endsWith('/instagram-reel-15s.mp4'));
  assert.ok(sent.kind === 'reel' && sent.audioId === TRACK.audioId);
  assert.equal(s.rows[0].status, 'published');
  assert.equal(s.links.length, 1);
});

void test('a Reel that Instagram is still reading retries later with the same container', async () => {
  const s = setup({ status: ['IN_PROGRESS'] });
  const post = await s.service.create(s.shop, 'u1', { ...input(s.photo()), reel: reel(7) });
  assert.equal(await s.service.run(post.id), 'retrying');
  assert.equal(s.calls.status, 40, 'the longer Reel wait');
  assert.equal(s.rows[0].containerId, 'c1');
  assert.deepEqual(s.renders, [7], 'rendered at posting time when the render job had not run');
});

void test('a song Instagram refuses fails for good; the alert names the Reel', async () => {
  const s = setup({
    create: [
      new PublishError(
        'permanent',
        'This song can no longer be used in posts. Edit the post and pick another.',
      ),
    ],
    whatsappAlert: true,
  });
  const post = await s.service.create(s.shop, 'u1', {
    ...input(s.photo()),
    productId: null,
    reel: reel(),
  });
  assert.equal(await s.service.run(post.id), 'failed');
  assert.equal(s.mails[0].data.code, 'your Reel');
  assert.match(s.rows[0].lastError ?? '', /song/);
});

void test('a Reel whose video cannot be made fails for good', async () => {
  const s = setup({ renderFails: true });
  const post = await s.service.create(s.shop, 'u1', { ...input(s.photo()), reel: reel() });
  assert.equal(await s.service.render(post.id), 'failed');
  assert.equal(await s.service.run(post.id), 'failed');
  assert.match(s.rows[0].lastError ?? '', /video could not be made/);
});

void test('create refuses a song Instagram no longer offers, or one shorter than the Reel', async () => {
  const gone = setup({ track: null });
  await assert.rejects(
    gone.service.create(gone.shop, 'u1', { ...input(gone.photo()), reel: reel() }),
    /no longer offers/,
  );
  const short = setup({ track: { ...TRACK, durationMs: 9_000 } });
  await assert.rejects(
    short.service.create(short.shop, 'u1', { ...input(short.photo()), reel: reel(15) }),
    /only 9 seconds/,
  );
});

void test('a new Reel length renders a new video; a photo post cannot take music', async () => {
  const s = setup();
  const later = new Date(s.at().getTime() + 3_600_000);
  const post = await s.service.create(s.shop, 'u1', { ...input(s.photo(), later), reel: reel(15) });
  await s.service.render(post.id);
  const updated = await s.service.update(s.shop, post.id, { reel: reel(30) });
  assert.equal(updated.reelSeconds, 30);
  assert.equal(s.rows[0].videoFileId, null);
  s.advance(3_600_000);
  assert.equal(await s.service.run(post.id), 'published');
  assert.deepEqual(s.renders, [15, 30]);

  const photoPost = await s.service.create(
    s.shop,
    'u1',
    input(s.photo(), new Date(s.at().getTime() + 3_600_000)),
  );
  await assert.rejects(s.service.update(s.shop, photoPost.id, { reel: reel() }), /Only a Reel/);
});

void test('music search is cached per shop and query', async () => {
  const s = setup();
  assert.equal((await s.service.searchMusic(s.shop, 'Diwali'))[0].title, 'Door Na Jana');
  await s.service.searchMusic(s.shop, ' diwali ');
  assert.equal(s.calls.search, 1);
  s.advance(11 * 60_000);
  await s.service.searchMusic(s.shop, 'diwali');
  assert.equal(s.calls.search, 2);
});

void test('song previews are fetched only from Meta CDNs', () => {
  assert.equal(isMetaCdn('https://scontent.fblr4-3.fna.fbcdn.net/o1/v/t2/x.mp4?oh=1'), true);
  assert.equal(isMetaCdn('https://scontent.cdninstagram.com/a.mp4'), true);
  assert.equal(isMetaCdn('http://scontent.fbcdn.net/a.mp4'), false);
  assert.equal(isMetaCdn('https://fbcdn.net.evil.com/a.mp4'), false);
  assert.equal(isMetaCdn('https://evilfbcdn.net/a.mp4'), false);
  assert.equal(isMetaCdn('not a url'), false);
});

void test('a product set on a published post links it; changing moves it; clearing unlinks it', async () => {
  const s = setup();
  const post = await s.service.create(s.shop, 'u1', {
    ...input(s.photo()),
    productId: null,
    caption: 'Navy kurti',
  });
  await s.service.run(post.id);
  assert.deepEqual(s.links, [], 'no product yet');

  const linked = await s.service.setProduct(s.shop, post.id, PRODUCT.id);
  assert.equal(linked.product?.id, PRODUCT.id);
  assert.deepEqual(s.links, [
    {
      mediaId: '18000000000000009',
      productId: PRODUCT.id,
      permalink: 'https://www.instagram.com/p/new/',
      mediaType: 'IMAGE',
    },
  ]);
  assert.equal(s.rows[0].caption, 'Navy kurti', 'the caption is never touched');

  const cleared = await s.service.setProduct(s.shop, post.id, null);
  assert.equal(cleared.product, null);
  assert.deepEqual(s.unlinks, ['18000000000000009']);
});

void test('a product set on a waiting post is saved and linked when it posts', async () => {
  const s = setup();
  const at = new Date(s.at().getTime() + 60 * 60_000);
  const post = await s.service.create(s.shop, 'u1', {
    ...input(s.photo(), at),
    productId: null,
    caption: 'x',
  });
  await s.service.setProduct(s.shop, post.id, PRODUCT.id);
  assert.equal(s.links.length, 0, 'nothing on Instagram yet');
  assert.equal(s.rows[0].productId, PRODUCT.id);
  s.advance(60 * 60_000);
  await s.service.run(post.id);
  assert.equal(s.links.length, 1);
  assert.deepEqual(
    s.links.map((link) => link.productId),
    [PRODUCT.id],
  );
});

void test('setProduct refuses an unknown product and a cancelled post', async () => {
  const s = setup();
  const at = new Date(s.at().getTime() + 60 * 60_000);
  const post = await s.service.create(s.shop, 'u1', input(s.photo(), at));
  await assert.rejects(
    s.service.setProduct(s.shop, post.id, 'someone-elses'),
    /product was not found/,
  );
  await s.service.cancel(s.shop, post.id);
  await assert.rejects(s.service.setProduct(s.shop, post.id, PRODUCT.id), /cancelled/);
});

void test('the product body is an id or null', () => {
  assert.equal(productSchema.safeParse({ productId: 'p1' }).success, true);
  assert.equal(productSchema.safeParse({ productId: null }).success, true);
  assert.equal(productSchema.safeParse({ productId: '' }).success, false);
  assert.equal(productSchema.safeParse({}).success, false);
});

void test('captions never tell a price: not in the facts, and price lines are dropped', () => {
  const facts = captionFacts({
    code: 'KUR-1',
    name: 'Navy Kurti',
    description: null,
    price: 129_900,
    offerPrice: 99_900,
    sizes: ['S', 'M'],
    colours: ['Navy'],
    typeLabel: 'Kurti',
  });
  assert.doesNotMatch(facts, /₹|price|1,299|999/i);
  assert.equal(
    withoutPrices(
      'Navy kurti vibes 💙\nPrice: ₹1,299\nRs. 999 only!\nFlat 20% off\nVilai 999 mattum\nSizes S, M',
    ),
    'Navy kurti vibes 💙\nSizes S, M',
  );
  assert.equal(
    withoutPrices('Sizes S M L\nGreat for festivals'),
    'Sizes S M L\nGreat for festivals',
  );
  assert.doesNotMatch(captionPrompt('en'), /then the price/);
});
