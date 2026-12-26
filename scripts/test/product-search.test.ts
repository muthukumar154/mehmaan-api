import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browse } from '../../src/retail/browse';
import { fakeEmbedding } from '../../src/llm/embeddings.service';
import {
  productText,
  ProductSearchService,
  similarity,
  textHash,
} from '../../src/retail/product-search';
import type { StoredVector } from '../../src/prisma/mongo/repositories/product-vector.repository';
import { fakeCatalogue, productInput } from './support/fake-catalogue';
import { business } from './support/flow-harness';

async function shop() {
  const owner = business({ industry: 'retail', name: 'Meena Fashions' });
  const { service } = fakeCatalogue();
  const add = (name: string, extra: Parameters<typeof productInput>[0] = {}) =>
    service.create(
      owner,
      productInput({ name, variants: [{ colour: 'Red', size: 'M' }], ...extra }),
    );
  await add('Chanderi Kurti', { description: 'Light and airy, for long summer days.' });
  await add('Velvet Kurti', { description: 'Rich velvet with zari, for cold winter evenings.' });
  await add('Cotton Kurti', { attributes: { fabric: 'Cotton', occasion: 'Office' } });
  return { owner, service, catalogue: await service.visible(owner.id) };
}

function searchWith(
  catalogue: Awaited<ReturnType<typeof shop>>['catalogue'],
  overrides: { embedQuery?: (text: string) => Promise<number[]>; stored?: StoredVector[] } = {},
) {
  const saved: StoredVector[] = overrides.stored ?? [];
  const queued: string[] = [];
  const embedded: string[] = [];
  const service = new ProductSearchService(
    { visible: () => Promise.resolve(catalogue) } as never,
    {
      provider: 'fake',
      model: 'fake-hashing-v2',
      embedQuery: overrides.embedQuery ?? ((text: string) => Promise.resolve(fakeEmbedding(text))),
      embedDocuments: (texts: string[]) => {
        embedded.push(...texts);
        return Promise.resolve(texts.map(fakeEmbedding));
      },
    } as never,
    {
      forShop: () => Promise.resolve(saved),
      hashes: () => Promise.resolve(saved),
      save: (_shop: string, rows: StoredVector[]) => {
        for (const row of rows) {
          const index = saved.findIndex((item) => item.id === row.id);
          if (index >= 0) saved[index] = row;
          else saved.push(row);
        }
        return Promise.resolve();
      },
      remove: (_shop: string, ids: string[]) => {
        for (const id of ids)
          saved.splice(
            saved.findIndex((item) => item.id === id),
            1,
          );
        return Promise.resolve();
      },
    } as never,
    { changed: (id: string) => Promise.resolve(void queued.push(id)) } as never,
  );
  return { service, saved, queued, embedded };
}

void test('a product is searched by its name, type, description, details and colours', async () => {
  const { catalogue } = await shop();
  const text = productText(catalogue.find((item) => item.name === 'Cotton Kurti')!);
  for (const part of ['Cotton Kurti', 'Kurti', 'fabric: Cotton', 'occasion: Office', 'Red']) {
    assert.ok(text.includes(part), `${part} in "${text}"`);
  }
  assert.ok(
    productText(catalogue.find((item) => item.name === 'Chanderi Kurti')!).includes('summer'),
  );
});

void test('words decide first, and meaning orders what words cannot tell apart', async () => {
  const { catalogue } = await shop();
  const id = (name: string) => catalogue.find((item) => item.name === name)!.id;
  // The velvet kurti is the most like the message by meaning.
  const meaning = {
    floor: 0.3,
    scores: new Map([
      [id('Chanderi Kurti'), 0.2],
      [id('Velvet Kurti'), 0.6],
      [id('Cotton Kurti'), 0.4],
    ]),
  };
  const names = (text: string) =>
    browse(text, catalogue, null, null, meaning)?.items.map((item) => item.name);
  // "kurti" fits all three alike: by meaning, not by the order they were added.
  assert.deepEqual(names('show me kurtis'), ['Velvet Kurti', 'Cotton Kurti', 'Chanderi Kurti']);
  // A word only the cotton one has beats meaning.
  assert.equal(names('cotton kurti')?.[0], 'Cotton Kurti');
  assert.ok(Math.abs(similarity([1, 0], [1, 0]) - 1) < 1e-9);
});

void test('only products whose text changed are embedded again; deleted ones are forgotten', async () => {
  const { owner, service: products, catalogue } = await shop();
  const { service, saved, embedded } = searchWith(catalogue);
  assert.equal(await service.sync(owner.id), 3);
  assert.equal(embedded.length, 3);
  assert.equal(await service.sync(owner.id), 0, 'nothing changed');
  assert.deepEqual(await service.status(owner.id), { products: 3, ready: 3 });

  const [first] = catalogue;
  await products.update(owner, first.id, { description: 'Now for weddings.' });
  const changed = await products.visible(owner.id);
  const again = searchWith(changed, { stored: saved });
  assert.deepEqual(await again.service.status(owner.id), { products: 3, ready: 2 });
  assert.equal(await again.service.sync(owner.id), 1);

  const fewer = searchWith(changed.slice(1), { stored: again.saved });
  await fewer.service.sync(owner.id);
  assert.equal(fewer.saved.length, 2);
});

void test('without an answer from the embedder, words alone decide', async () => {
  const { catalogue } = await shop();
  const { service } = searchWith(catalogue, {
    embedQuery: () => Promise.reject(new Error('no key')),
  });
  assert.equal(await service.meaning('shop', 'something warm', catalogue), null);
  // And the search still answers, from the descriptions.
  const found = browse('kurti for winter', catalogue, null);
  assert.deepEqual(
    found?.items.map((item) => item.name),
    ['Velvet Kurti'],
  );
});

void test('a product not embedded yet is left out of meaning, and its update is asked for', async () => {
  const { catalogue } = await shop();
  const { service, queued } = searchWith(catalogue);
  const meaning = await service.meaning('shop', 'kurti', catalogue);
  assert.equal(meaning?.scores.size, 0);
  assert.deepEqual(queued, ['shop']);
});

void test('meaning ranks what words cannot: "something for winter" finds velvet', async () => {
  const { owner, catalogue } = await shop();
  const { service } = searchWith(catalogue);
  await service.sync(owner.id);
  const meaning = await service.meaning(owner.id, 'kurti for winter evenings', catalogue);
  assert.ok(meaning);
  const words = browse('kurti for winter evenings', catalogue, null);
  const ranked = browse('kurti for winter evenings', catalogue, null, null, meaning);
  assert.ok(words && ranked);
  assert.equal(ranked.items[0].name, 'Velvet Kurti');
  // Meaning only orders: the same products, none added.
  assert.deepEqual(
    ranked.items.map((item) => item.id).sort(),
    words.items.map((item) => item.id).sort(),
  );
});

void test('meaning never shows what a rule leaves out', async () => {
  const { owner, catalogue } = await shop();
  const { service } = searchWith(catalogue);
  await service.sync(owner.id);
  const meaning = await service.meaning(owner.id, 'velvet kurti XL', catalogue);
  const found = browse('velvet kurti XL', catalogue, null, null, meaning);
  assert.equal(found?.missing?.rule, 'size');
  assert.equal(found?.items.length, 0);
  assert.equal(textHash('a'), textHash('a'));
});

void test('the assistant gets the search and orders, whatever order the app loads its files in', () => {
  // A circular import once left this undefined, and the search by meaning was
  // silently off. Loading the app first is the order that showed it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../src/app.module');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { RetailTurnService } = require('../../src/retail/retail-turn.service') as {
    RetailTurnService: object;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { OrdersService } = require('../../src/retail/orders/orders.service') as {
    OrdersService: object;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ImageSearchService } = require('../../src/retail/image-search') as {
    ImageSearchService: object;
  };
  const types = Reflect.getMetadata('design:paramtypes', RetailTurnService) as unknown[];
  assert.equal(types.at(-3), ProductSearchService);
  // The same holds for taking orders, and for finding a photo.
  assert.equal(types.at(-2), OrdersService);
  assert.equal(types.at(-1), ImageSearchService);
});
