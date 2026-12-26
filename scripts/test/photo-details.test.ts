import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { ConfigService } from '../../src/config/config.service';
import type { FileStorage } from '../../src/content/storage/file-storage';
import { ModelService, type CompletionRequest } from '../../src/llm/model.service';
import type { AiUsageRepository } from '../../src/prisma/mongo/repositories/ai-usage.repository';
import type { ContentRepository } from '../../src/prisma/mongo/repositories/content.repository';
import { checkedDetails, photoPrompt } from '../../src/retail/products/photo-details';
import {
  indianDay,
  PHOTO_FILLS_PER_DAY,
  PhotoDetailsService,
} from '../../src/retail/products/photo-details.service';
import { typesOf } from '../../src/retail/products/product-types';
import { fakeCatalogue, PHOTO, PHOTO_2 } from './support/fake-catalogue';

const SHOP = { id: 's1' };
const TYPES = typesOf(null).filter((type) => type.enabled);
const ANSWER = {
  isProduct: true,
  type: 'kurti',
  name: 'Blue Floral Kurti',
  description: 'Blue kurti with white flowers.',
  colours: ['blue'],
  details: {},
};

function photoReader(answer: unknown, used = 0) {
  const requests: CompletionRequest[] = [];
  let count = used;
  const service = new PhotoDetailsService(
    fakeCatalogue().service,
    {
      listFiles: (shopId: string, ids: string[]) =>
        Promise.resolve(
          shopId === 's1'
            ? ids.map((id) => ({ id, kind: 'image', mimeType: 'image/jpeg', storageKey: id }))
            : [],
        ),
    } as unknown as ContentRepository,
    { add: () => Promise.resolve((count += 1)) } as unknown as AiUsageRepository,
    {
      complete: (request: CompletionRequest) => {
        requests.push(request);
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve({ text: JSON.stringify(answer) });
      },
    } as unknown as ModelService,
    {
      stream: (key: string) => Promise.resolve(Readable.from([Buffer.from(key)])),
    } as unknown as FileStorage,
  );
  return { service, requests };
}

void test('only what a photo can show is suggested', () => {
  const details = checkedDetails(
    {
      ...ANSWER,
      name: 'Pure Silk Blue Anarkali ₹1,450',
      description: 'Blue kurti with white flowers. Made from soft cotton. Only 999 rupees.',
      colours: ['navy blue', null],
      details: {
        fabric: 'Cotton',
        pattern: 'Floral silk print',
        sleeve: 'full',
        style: 'Something new',
        occasion: 'Wedding',
        price: '1450',
        neck: 5,
      },
    },
    TYPES,
    [PHOTO, PHOTO_2],
  );
  assert.deepEqual(details, {
    type: 'kurti',
    name: 'Blue Anarkali',
    description: 'Blue kurti with white flowers.',
    attributes: { pattern: 'Floral print', sleeve: 'Full' },
    photoColours: [{ fileId: PHOTO, colour: 'Navy blue' }],
  });
});

void test('no product, or a type the shop does not sell, suggests nothing', () => {
  assert.equal(checkedDetails({ ...ANSWER, isProduct: false }, TYPES, [PHOTO]), null);
  assert.equal(checkedDetails({ ...ANSWER, type: 'footwear' }, TYPES, [PHOTO]), null);
  assert.equal(checkedDetails({ ...ANSWER, type: null }, TYPES, [PHOTO]), null);
});

void test('the model is offered only visible details of types the shop sells', () => {
  const prompt = photoPrompt(TYPES);
  assert.match(prompt, /- kurti: .*sleeve \[Sleeveless \|/);
  assert.doesNotMatch(prompt.slice(prompt.indexOf('\nTYPES')), /fabric|occasion|footwear|blouse/i);
});

void test('a field name repeated as its answer is left out', () => {
  const details = checkedDetails(
    { ...ANSWER, details: { pattern: 'Pattern or work', neck: 'neck', length: 'Knee length' } },
    TYPES,
    [PHOTO],
  );
  assert.deepEqual(details?.attributes, { length: 'Knee length' });
});

void test('photos are sent as bytes, and a picked type is kept', async () => {
  const { service, requests } = photoReader({ ...ANSWER, type: 'lehenga' });
  const details = await service.read(SHOP, [PHOTO, PHOTO_2], 'saree');
  assert.equal(details.type, 'saree');
  assert.deepEqual(
    requests[0].messages[0].images?.map((image) => image.bytes.toString()),
    [PHOTO, PHOTO_2],
  );
  assert.equal((await service.read(SHOP, [PHOTO], null)).type, 'lehenga');
});

void test('a failed model or a strange photo asks the owner to type', async () => {
  for (const answer of [new Error('down'), 'not json', { ...ANSWER, isProduct: false }]) {
    await assert.rejects(photoReader(answer).service.read(SHOP, [PHOTO], null), /type the details/);
  }
});

void test('the daily limit stops the paid call', async () => {
  const { service, requests } = photoReader(ANSWER, PHOTO_FILLS_PER_DAY - 1);
  const results = await Promise.allSettled([1, 2, 3].map(() => service.read(SHOP, [PHOTO], null)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(requests.length, 1);
  assert.equal(indianDay(new Date('2026-12-16T20:00:00Z')), '2026-12-17');
});

void test("another shop's photo is refused before any paid call", async () => {
  const { service, requests } = photoReader(ANSWER);
  await assert.rejects(service.read({ id: 's2' }, [PHOTO], null), /missing/);
  assert.equal(requests.length, 0);
});

void test('OpenAI and Gemini both get the photo', async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    bodies.push(init.body as string);
    return Promise.resolve(
      Response.json(
        url.includes('openai')
          ? { choices: [{ message: { content: 'ok' } }] }
          : { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
      ),
    );
  });
  const image = { mimeType: 'image/png', bytes: Buffer.from('photo') };
  for (const llmProvider of ['openai', 'gemini']) {
    const config = { llmProvider, openAiApiKey: 'k', geminiApiKey: 'k', llmTemperature: 0 };
    await new ModelService(config as unknown as ConfigService).complete({
      system: 's',
      messages: [{ role: 'user', content: 'look', images: [image] }],
    });
  }
  const data = image.bytes.toString('base64');
  assert.ok(bodies[0].includes(`"url":"data:image/png;base64,${data}"`));
  assert.ok(bodies[1].includes(`"inlineData":{"mimeType":"image/png","data":"${data}"}`));
});

void test('the owner is told why the photo filled nothing', async () => {
  const read = (answer: unknown, type: string | null = null) =>
    photoReader(answer).service.read(SHOP, [PHOTO], type);
  await assert.rejects(
    read({ ...ANSWER, type: 'null', name: 'Grey Paisley Shawl' }),
    /“Grey Paisley Shawl”.*none of your product types/,
  );
  await assert.rejects(read({ ...ANSWER, isProduct: false }, 'kurti'), /doesn't look like “Kurti/);
  await assert.rejects(read({ ...ANSWER, isProduct: false }), /No product was found/);
  await assert.rejects(read(new Error('timeout')), /did not answer. Try again/);
});

void test('photo reading asks for low image detail, and reuses bytes it was given', async () => {
  const { service, requests } = photoReader(ANSWER);
  const loaded = new Map([
    [PHOTO, { mimeType: 'image/jpeg', bytes: Buffer.from('from-instagram') }],
  ]);
  await service.read(SHOP, [PHOTO, PHOTO_2], null, loaded);
  assert.equal(requests[0].imageDetail, 'low');
  assert.deepEqual(
    requests[0].messages[0].images?.map((image) => image.bytes.toString()),
    ['from-instagram', PHOTO_2],
    'the given bytes are used; the other photo comes from storage',
  );
});

void test('low image detail reaches OpenAI and Gemini; it is left out by default', async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    bodies.push(init.body as string);
    return Promise.resolve(
      Response.json(
        url.includes('openai')
          ? { choices: [{ message: { content: 'ok' } }] }
          : { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
      ),
    );
  });
  const image = { mimeType: 'image/png', bytes: Buffer.from('photo') };
  for (const imageDetail of ['low', undefined] as const) {
    for (const llmProvider of ['openai', 'gemini']) {
      const config = { llmProvider, openAiApiKey: 'k', geminiApiKey: 'k', llmTemperature: 0 };
      await new ModelService(config as unknown as ConfigService).complete({
        system: 's',
        messages: [{ role: 'user', content: 'look', images: [image] }],
        ...(imageDetail ? { imageDetail } : {}),
      });
    }
  }
  assert.match(bodies[0], /"detail":"low"/);
  assert.match(bodies[1], /"mediaResolution":"MEDIA_RESOLUTION_LOW"/);
  assert.match(bodies[2], /"detail":"auto"/);
  assert.doesNotMatch(bodies[3], /mediaResolution/);
});
