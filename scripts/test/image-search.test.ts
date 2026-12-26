/**
 * Search by photo: a customer's photo is matched against the shop's product
 * photos. The model is faked: these tests pin the decisions around it.
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { traceIdentity } from '../../src/observability/trace-identity';
import { installTracing, stopTracing } from '../../src/observability/tracing';
import {
  decidePhoto,
  ImageSearchService,
  PHOTO_SEARCHES_PER_DAY,
  scoreProducts,
  type PhotoSearch,
} from '../../src/retail/image-search';
import type { CatalogueProduct } from '../../src/retail/products/products.service';
import { isMetaMediaUrl } from '../../src/channels/media-download';
import { parseInstagramWebhook } from '../../src/instagram/payload';
import { parseWhatsappWebhook } from '../../src/whatsapp/payload';
import { lastReply, sampleShop } from './support/sample-shop';

const product = (id: string, photoFileIds: string[]) =>
  ({ id, name: id, photoFileIds }) as unknown as CatalogueProduct;
const unit = (...values: number[]) => {
  const length = Math.hypot(...values);
  return values.map((value) => value / length);
};

void test('a product scores as its closest photo; vectors of another model are ignored', () => {
  const vectors = new Map([
    ['a1', { id: 'a1', model: 'm', vector: unit(1, 0) }],
    ['a2', { id: 'a2', model: 'm', vector: unit(0, 1) }],
    ['b1', { id: 'b1', model: 'old', vector: unit(1, 0) }],
  ]);
  const ranked = scoreProducts(
    { model: 'm', vector: unit(0, 1) },
    [product('a', ['a1', 'a2']), product('b', ['b1'])],
    vectors,
  );
  assert.deepEqual(
    ranked.map((item) => [item.product.id, Math.round(item.score * 100) / 100]),
    [['a', 1]],
  );
});

void test('sure, similar or none', () => {
  const ranked = (...scores: number[]) =>
    scores.map((score, index) => ({ product: product(`p${index}`, []), score }));
  const sure = decidePhoto(ranked(0.95, 0.8, 0.75, 0.72));
  assert.equal(sure.kind, 'sure');
  assert.equal(sure.kind === 'sure' && sure.product.id, 'p0');
  // Two products about as close: the customer picks.
  const close = decidePhoto(ranked(0.96, 0.94, 0.6));
  assert.equal(close.kind, 'similar');
  assert.deepEqual(close.kind === 'similar' && close.items.map((item) => item.product.id), [
    'p0',
    'p1',
  ]);
  assert.equal(decidePhoto(ranked(0.78, 0.74, 0.71, 0.7, 0.7)).kind, 'similar');
  assert.equal(
    (decidePhoto(ranked(0.78, 0.74, 0.71, 0.7)) as { items: unknown[] }).items.length,
    3,
  );
  // Close, but not close enough to be sure: shown to pick from.
  assert.equal(decidePhoto(ranked(0.9)).kind, 'similar');
  assert.equal(decidePhoto(ranked(0.5)).kind, 'none');
  assert.equal(decidePhoto([]).kind, 'none');
});

// ── The photo vectors ───────────────────────────────────────────────────

function service(options: {
  products: CatalogueProduct[];
  model?: string;
  used?: number;
  online?: boolean;
}) {
  const rows = new Map<string, { id: string; model: string; vector: number[] }>();
  const embedded: string[] = [];
  let used = options.used ?? 0;
  const reads = { count: 0 };
  const queued: string[] = [];
  const embeddings = {
    enabled: true,
    online: () => Promise.resolve(options.online ?? true),
    model: () => Promise.resolve(options.model ?? 'm'),
    embed: (photo: { bytes: Buffer }) =>
      photo.bytes.toString() === 'down'
        ? Promise.reject(new Error('no answer'))
        : Promise.resolve({ model: options.model ?? 'm', vector: unit(1, 0) }),
    embedMany: (photos: Array<{ bytes: Buffer }>) => {
      embedded.push(...photos.map((photo) => photo.bytes.toString()));
      return Promise.resolve(
        photos.map(() => ({ model: options.model ?? 'm', vector: unit(1, 0) })),
      );
    },
  };
  const vectors = {
    models: () => Promise.resolve([...rows.values()].map(({ id, model }) => ({ id, model }))),
    forShop: () => {
      reads.count += 1;
      return Promise.resolve([...rows.values()]);
    },
    save: (_shop: string, saved: Array<{ id: string; model: string; vector: number[] }>) => {
      for (const row of saved) rows.set(row.id, row);
      return Promise.resolve();
    },
    remove: (_shop: string, ids: string[]) => {
      for (const id of ids) rows.delete(id);
      return Promise.resolve();
    },
  };
  const files = {
    listFiles: (_shop: string, ids: string[]) =>
      Promise.resolve(
        ids.map((id) => ({ id, kind: 'image', storageKey: id, mimeType: 'image/jpeg' })),
      ),
  };
  const search = new ImageSearchService(
    { visible: () => Promise.resolve(options.products) } as never,
    embeddings as never,
    vectors as never,
    files as never,
    { add: () => Promise.resolve(++used) } as never,
    {
      changed: () => Promise.resolve(),
      photosMissing: (shop: string) => {
        queued.push(shop);
        return Promise.resolve();
      },
    } as never,
    { stream: (key: string) => Promise.resolve(Readable.from([Buffer.from(key)])) } as never,
  );
  return { search, rows, embedded, reads, queued };
}

void test('the vectors are read once; a sync keeps the copy current instead of dropping it', async () => {
  const products = [product('a', ['f1']), product('b', ['f2'])];
  const { search, reads } = service({ products });
  await search.sync('s1');
  const photo = { bytes: Buffer.from('x'), mimeType: 'image/jpeg' };
  // Two photos at once share one read.
  const [first, second] = await Promise.all([search.find('s1', photo), search.find('s1', photo)]);
  assert.ok(first.ok && second.ok);
  assert.equal(reads.count, 1);
  assert.equal(first.timings?.cached, false);

  // A new product, and a removed one: the next search knows both without a read.
  products.push(product('c', ['f3']));
  products.splice(0, 1);
  await search.sync('s1');
  const after = await search.find('s1', photo);
  assert.equal(reads.count, 1, 'no second read');
  assert.ok(after.ok);
  assert.deepEqual(after.ranked.map((item) => item.product.id).sort(), ['b', 'c']);
  assert.equal(after.timings?.cached, true);
});

void test('status says when the photo service is offline, and asks again for missing photos once it is back', async () => {
  const products = [product('p1', ['a']), product('p2', ['b'])];
  const down = service({ products, online: false });
  assert.deepEqual(await down.search.status('s1'), {
    enabled: true,
    online: false,
    products: 2,
    ready: 0,
  });
  assert.equal(down.queued.length, 0, 'nothing is queued while the service is down');

  const up = service({ products });
  const first = await up.search.status('s1');
  assert.equal(first.online, true);
  await up.search.status('s1');
  assert.deepEqual(up.queued, ['s1'], 'one sync, not one per status check');

  await up.search.sync('s1');
  up.queued.length = 0;
  assert.equal((await up.search.status('s1')).ready, 2);
  assert.equal(up.queued.length, 0, 'all ready: nothing to ask for');
});

void test('each photo is made a vector once; removed photos are forgotten', async () => {
  const products = [product('a', ['f1', 'f2']), product('b', ['f3'])];
  const { search, rows, embedded } = service({ products });
  assert.equal(await search.sync('s1'), 3);
  assert.equal(await search.sync('s1'), 0, 'nothing new');
  products[1].photoFileIds = ['f4'];
  assert.equal(await search.sync('s1'), 1);
  assert.deepEqual(embedded, ['f1', 'f2', 'f3', 'f4']);
  assert.deepEqual([...rows.keys()].sort(), ['f1', 'f2', 'f4']);
  assert.deepEqual(await search.status('s1'), {
    enabled: true,
    online: true,
    products: 2,
    ready: 2,
  });
});

void test('a new photo model makes every vector again', async () => {
  const products = [product('a', ['f1'])];
  const first = service({ products });
  await first.search.sync('s1');
  const next = service({ products, model: 'm2' });
  for (const [id, row] of first.rows) next.rows.set(id, row);
  assert.equal(await next.search.sync('s1'), 1);
});

void test('the day limit, and a failing model, give no match instead of an error', async () => {
  const products = [product('a', ['f1'])];
  const photo = { bytes: Buffer.from('x'), mimeType: 'image/jpeg' };
  const tired = service({ products, used: PHOTO_SEARCHES_PER_DAY });
  assert.deepEqual(await tired.search.find('s1', photo), { ok: false, reason: 'limit' });
  const down = service({ products });
  assert.deepEqual(await down.search.find('s1', { ...photo, bytes: Buffer.from('down') }), {
    ok: false,
    reason: 'failed',
  });
  const fine = service({ products });
  await fine.search.sync('s1');
  const found = await fine.search.find('s1', photo);
  assert.ok(found.ok && found.match.kind === 'sure');
});

// ── In the chat ─────────────────────────────────────────────────────────

/** A shop whose photo search answers by the photo's name (its media id). */
async function photoShop() {
  // Filled in below: the search reads the shop it belongs to.
  const ready = {} as { shop: Awaited<ReturnType<typeof sampleShop>> };
  const visible = async (name: string) =>
    (await ready.shop.service.visible(ready.shop.shop.id)).find((item) => item.name === name)!;
  const answers: Record<string, () => Promise<PhotoSearch>> = {
    anarkali: async () => ({
      ok: true,
      match: { kind: 'sure', product: await visible('Blue Anarkali'), score: 0.93, others: [] },
      ranked: [],
    }),
    lookalike: async () => ({
      ok: true,
      match: {
        kind: 'similar',
        items: [
          { product: await visible('Blue Anarkali'), score: 0.8 },
          { product: await visible('Peacock Silk Saree'), score: 0.74 },
        ],
      },
      ranked: [],
    }),
    cat: () => Promise.resolve({ ok: true, match: { kind: 'none', best: 0.3 }, ranked: [] }),
    down: () => Promise.resolve({ ok: false, reason: 'failed' }),
  };
  const images = {
    enabled: true,
    find: (_shopId: string, photo: { bytes: Buffer }) => answers[photo.bytes.toString()](),
  };
  const shop = await sampleShop({ orders: true, images });
  ready.shop = shop;
  const photo = (name: string, caption: string | null = null) =>
    shop.flow.send(caption, { kind: 'media', mediaType: 'image', mediaId: name, rawType: 'image' });
  return { ...shop, photo };
}

void test('a photo of a product shows that product', async () => {
  const { flow, photo } = await photoShop();
  await photo('anarkali');
  const { text, payload } = lastReply(flow);
  assert.match(text, /Blue Anarkali/);
  assert.match(text, /₹1,299/);
  assert.ok(payload.options?.some((option) => option.value === 'Sizes KUR-101'));
  // It is now the product being discussed.
  await flow.send('XL available?');
  assert.match(lastReply(flow).text, /XL/);
});

void test('a photo with a question is answered for the product in it', async () => {
  const { flow, photo } = await photoShop();
  await photo('anarkali', 'M size iruka?');
  assert.match(lastReply(flow).text, /Iruku, M available/);
});

void test('a photo like several products shows them to pick from', async () => {
  const { flow, photo } = await photoShop();
  await photo('lookalike');
  const { text, payload } = lastReply(flow);
  assert.match(text, /These look similar to your photo:/);
  assert.match(text, /Blue Anarkali[\s\S]*Peacock Silk Saree/);
  assert.equal(payload.content?.cards.length, 2);
});

void test('a photo like nothing is left for the owner; the assistant stays on', async () => {
  const { flow, photo } = await photoShop();
  await photo('cat');
  assert.match(lastReply(flow).text, /couldn't find this in our list/);
  assert.equal(lastReply(flow).payload.handoffReason, null);
  assert.equal(flow.attention.length, 1);
});

void test('a photo without words keeps the language of the chat', async () => {
  const { flow, photo } = await photoShop();
  await flow.send('KUR-101 evlo?');
  await flow.send('Sizes KUR-101');
  await photo('cat');
  assert.match(lastReply(flow).text, /list la kidaikala/);
  await photo('lookalike');
  assert.match(lastReply(flow).text, /Unga photo maadhiri/);
});

void test('a photo that cannot be read gets the old answer: send the code', async () => {
  const { flow, photo } = await photoShop();
  await photo('down');
  assert.match(lastReply(flow).text, /product code/);
});

void test("Instagram keeps a photo's link; only Meta's own hosts are fetched", () => {
  const event = (type: string, url: string) => ({
    object: 'instagram',
    entry: [
      {
        id: 'shop',
        messaging: [
          {
            sender: { id: 'cust' },
            recipient: { id: 'shop' },
            timestamp: 1,
            message: { mid: `m-${type}`, attachments: [{ type, payload: { url } }] },
          },
        ],
      },
    ],
  });
  const photo = parseInstagramWebhook(
    event('image', 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1'),
  );
  assert.equal(
    photo.messages[0].mediaUrl,
    'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1',
  );
  const video = parseInstagramWebhook(event('video', 'https://lookaside.fbsbx.com/v'));
  assert.equal(video.messages[0].mediaUrl, null);

  assert.ok(isMetaMediaUrl('https://scontent.cdninstagram.com/v/t51/1.jpg'));
  assert.ok(!isMetaMediaUrl('https://evil.example/fbsbx.com.jpg'));
  assert.ok(!isMetaMediaUrl('http://lookaside.fbsbx.com/x'));
  assert.ok(!isMetaMediaUrl('https://fbsbx.com.evil.example/x'));
});

void test('a WhatsApp photo keeps its caption as the question', () => {
  const photo = (image: Record<string, string>) =>
    parseWhatsappWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'p1', display_phone_number: '91000' },
                contacts: [{ wa_id: '919800000000', profile: { name: 'Asha' } }],
                messages: [
                  { from: '919800000000', id: 'wamid.1', timestamp: '1', type: 'image', image },
                ],
              },
            },
          ],
        },
      ],
    }).messages[0];
  const captioned = photo({ id: 'm1', mime_type: 'image/jpeg', caption: ' M size iruka? ' });
  assert.equal(captioned.kind, 'media');
  assert.equal(captioned.mediaId, 'm1');
  assert.equal(captioned.text, 'M size iruka?');
  assert.equal(photo({ id: 'm2', mime_type: 'image/jpeg' }).text, null);
});

void test('a photo with a caption answers the caption for the product in it', async () => {
  const { flow, photo } = await photoShop();
  await photo('anarkali', 'XL iruka?');
  assert.match(lastReply(flow).text, /XL/);
  assert.doesNotMatch(lastReply(flow).text, /product code/);
});

void test('Langfuse: a photo turn shows the download, the search and the reply, never the photo', async () => {
  const spans = new InMemorySpanExporter();
  installTracing({ processor: new SimpleSpanProcessor(spans), environment: 'test' });
  try {
    const { flow, photo } = await photoShop();
    await photo('lookalike');
    const finished = spans.getFinishedSpans();
    const span = (name: string) => {
      const found = finished.find((item) => item.name === name);
      assert.ok(found, `span ${name} in ${finished.map((item) => item.name).join(', ')}`);
      return found;
    };
    const attr = (name: string, key: string) =>
      String(span(name).attributes[`langfuse.observation.${key}`] ?? '');
    const root = span('answer-guest');
    // Inside the turn's trace.
    for (const name of ['read-photo', 'find-by-photo']) {
      assert.equal(span(name).spanContext().traceId, root.spanContext().traceId);
    }
    assert.equal(attr('answer-guest', 'input'), '[photo]');
    assert.match(attr('answer-guest', 'output'), /These look similar to your photo/);
    assert.match(attr('read-photo', 'output'), /"bytes":9/);
    assert.match(attr('find-by-photo', 'output'), /"match":"similar"/);
    assert.match(lastReply(flow).text, /These look similar/);
    // The photo's bytes ("lookalike") never reach a span.
    for (const item of finished) assert.doesNotMatch(JSON.stringify(item.attributes), /lookalike/);
  } finally {
    await stopTracing();
  }
});

void test('Langfuse scores: what each photo came to, and when the owner was asked', async () => {
  const scores: Array<{ name: string; value: unknown; dataType?: string }> = [];
  installTracing({
    processor: new SimpleSpanProcessor(new InMemorySpanExporter()),
    client: {
      score: { create: (data: (typeof scores)[number]) => void scores.push(data) },
      flush: () => Promise.resolve(),
    } as never,
    environment: 'test',
  });
  try {
    const { photo } = await photoShop();
    const scored = async (name: string) => {
      scores.length = 0;
      await photo(name);
      return Object.fromEntries(scores.map((item) => [item.name, [item.value, item.dataType]]));
    };
    const sure = await scored('anarkali');
    assert.deepEqual(sure.photo_match, ['sure', 'CATEGORICAL']);
    assert.deepEqual(sure.owner_attention, [0, 'BOOLEAN']);
    assert.deepEqual(sure.handoff, [0, 'BOOLEAN']);
    const none = await scored('cat');
    assert.deepEqual(none.photo_match, ['none', 'CATEGORICAL']);
    assert.deepEqual(none.owner_attention, [1, 'BOOLEAN']);
    assert.deepEqual((await scored('down')).photo_match, ['failed', 'CATEGORICAL']);
    assert.deepEqual((await scored('lookalike')).photo_match, ['similar', 'CATEGORICAL']);
  } finally {
    await stopTracing();
  }
});

void test('Langfuse ids, as langchainbot names them: business:channel:user, and the channel user', async () => {
  const spans = new InMemorySpanExporter();
  const processor = new LangfuseSpanProcessor({
    publicKey: 'pk',
    secretKey: 'sk',
    environment: 'test',
    exporter: spans,
    exportMode: 'immediate',
  });
  installTracing({ processor });
  try {
    const { shop, photo } = await photoShop();
    await photo('anarkali');
    await processor.forceFlush();
    const root = spans.getFinishedSpans().find((span) => span.name === 'answer-guest');
    assert.ok(root);
    assert.equal(root.attributes['session.id'], `${shop.id}:whatsapp:919800000000`);
    assert.equal(root.attributes['user.id'], '919800000000');
    assert.deepEqual(traceIdentity({ id: 'h1' }, { channel: 'instagram', channelUserId: '178' }), {
      sessionId: 'h1:instagram:178',
      userId: '178',
    });
  } finally {
    await stopTracing();
  }
});
