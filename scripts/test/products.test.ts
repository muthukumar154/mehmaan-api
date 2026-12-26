/**
 * A shop's catalogue: codes, stock, prices and who may touch what.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { REQUIRE_PERMISSION_KEY } from '../../src/auth/decorators';
import { permissionsForRole, type Permission } from '../../src/auth/policy';
import {
  codeKeyOf,
  codeProblem,
  DEFAULT_TYPES,
  normaliseSize,
  PRODUCT_TYPES,
  prefixProblem,
} from '../../src/retail/products/product-types';
import { ProductsController } from '../../src/retail/products/products.controller';
import { stockOf } from '../../src/retail/products/products.service';
import {
  fakeCatalogue,
  PHOTO,
  PHOTO_2,
  productInput,
  sizeRow,
  sizes,
} from './support/fake-catalogue';

const SHOP = { id: 's1' };
const OTHER = { id: 's2' };

void test('codes are suggested by type, and can be replaced', async () => {
  const { service } = fakeCatalogue();
  assert.equal((await service.create(SHOP, productInput())).code, 'KUR-101');
  assert.equal((await service.create(SHOP, productInput())).code, 'KUR-102');
  assert.equal((await service.create(SHOP, productInput({ type: 'saree' }))).code, 'SAR-101');
  assert.equal((await service.create(SHOP, productInput({ code: 'mf-7a' }))).code, 'MF-7A');
  assert.equal((await service.create(OTHER, productInput())).code, 'KUR-101', 'per shop');
  const { types } = await service.setup(SHOP);
  assert.equal(types.find((type) => type.id === 'kurti')?.nextCode, 'KUR-103');
});

void test('a code is unique however it is written, also when changed later', async () => {
  const { service } = fakeCatalogue();
  const first = await service.create(SHOP, productInput());
  const second = await service.create(SHOP, productInput());
  await assert.rejects(service.create(SHOP, productInput({ code: 'kur 101' })), /already used/);
  await assert.rejects(service.update(SHOP, second.id, { code: 'KUR101' }), /already used/);
  assert.equal((await service.update(SHOP, first.id, { code: 'kur101' })).code, 'KUR101');
});

void test('codes that customers could mean as something else are refused', () => {
  assert.equal(codeKeyOf(' kur - 101 '), 'KUR101');
  for (const bad of ['1450', 'BLUE', 'A1', 'XL40', '2XL', 'M38']) assert.ok(codeProblem(bad), bad);
  for (const good of ['KUR-101', 'MF1042', 'A101']) assert.equal(codeProblem(good), null, good);
});

void test('sizes are stored under one name', () => {
  assert.deepEqual(
    ['xl', '2XL', 'xxl', 'XXXL', 'free size', 'm', '38', 'Kids 4-5'].map(normaliseSize),
    ['XL', 'XXL', 'XXL', '3XL', 'Free size', 'M', '38', 'Kids 4-5'],
  );
});

void test('the stock switch and the count always agree', () => {
  const on = { inStock: true, count: null };
  assert.deepEqual(stockOf({ count: 0 }, on), { inStock: false, count: 0 });
  assert.deepEqual(stockOf({ count: 4 }, { inStock: false, count: 0 }), {
    inStock: true,
    count: 4,
  });
  assert.deepEqual(stockOf({ inStock: true }, { inStock: false, count: 0 }), on);
  assert.deepEqual(stockOf({ inStock: false }, { inStock: true, count: 4 }), {
    inStock: false,
    count: 4,
  });
  assert.deepEqual(stockOf({ count: null }, { inStock: true, count: 4 }), on);
  assert.deepEqual(stockOf({ inStock: true, count: 0 }, on), { inStock: false, count: 0 });
});

void test('saving the form keeps stock that staff changed meanwhile', async () => {
  const { service } = fakeCatalogue();
  const product = await service.create(SHOP, productInput({ variants: sizes('M', 'L') }));
  const [medium] = product.variants;
  await service.setStock(SHOP, product.id, [{ variantId: medium.id, count: 2 }]);
  const saved = await service.update(SHOP, product.id, {
    name: 'New name',
    variants: sizes('XL', 'm'),
  });
  assert.deepEqual(
    saved.variants.map(({ size, inStock, count }) => ({ size, inStock, count })),
    [
      { size: 'XL', inStock: true, count: null },
      { size: 'M', inStock: true, count: 2 },
    ],
  );
  assert.equal(saved.variants[1].id, medium.id);
});

void test('one shop cannot read or change another shop’s product', async () => {
  const { service } = fakeCatalogue();
  const product = await service.create(SHOP, productInput());
  const variantId = product.variants[0].id;
  await assert.rejects(service.get(OTHER, product.id), /not found/);
  await assert.rejects(service.update(OTHER, product.id, { price: 100 }), /not found/);
  await assert.rejects(service.delete(OTHER, product.id), /not found/);
  await assert.rejects(
    service.setStock(OTHER, product.id, [{ variantId, inStock: false }]),
    /not found/,
  );
  const second = await service.create(SHOP, productInput());
  await assert.rejects(
    service.setStock(SHOP, second.id, [{ variantId, inStock: false }]),
    /no longer/,
  );
  assert.deepEqual(await service.visible(OTHER.id), []);
});

void test('bad input is refused with a reason', async () => {
  const { service } = fakeCatalogue();
  const create = (overrides: Parameters<typeof productInput>[0]) =>
    service.create(SHOP, productInput(overrides));
  await assert.rejects(create({ offerPrice: 145_000 }), /lower than the price/);
  await assert.rejects(create({ variants: [] }), /at least one size/);
  await assert.rejects(create({ variants: sizes('XL', 'xl') }), /listed twice/);
  await assert.rejects(
    create({ variants: [{ colour: 'Red', size: 'M' }, ...sizes('L')] }),
    /every size a colour/,
  );
  await assert.rejects(create({ photoFileIds: ['b'.repeat(32)] }), /photo is missing/);
  await assert.rejects(create({ attributes: { sleeve: 'Very long' } }), /from the list/);
  const product = await create({ price: 200_000, offerPrice: 150_000 });
  await assert.rejects(
    service.update(SHOP, product.id, { price: 150_000 }),
    /lower than the price/,
  );
  await assert.rejects(
    service.setSizeChart(SHOP, 'kurti', [sizeRow('M', 40, 36)]),
    /must not be more/,
  );
});

void test('photos are kept, and details the type does not have are dropped', async () => {
  const { service, linked } = fakeCatalogue();
  const product = await service.create(
    SHOP,
    productInput({ photoFileIds: [PHOTO], attributes: { fabric: 'Rayon', border: 'Zari' } }),
  );
  assert.deepEqual(linked, [PHOTO]);
  assert.equal(product.photos.length, 1);
  assert.deepEqual(product.attributes, { fabric: 'Rayon' });
});

void test('a photo can be marked with a colour', async () => {
  const { service } = fakeCatalogue();
  const product = await service.create(
    SHOP,
    productInput({
      photoFileIds: [PHOTO, PHOTO_2],
      photoColours: [
        { fileId: PHOTO_2, colour: ' Sky  Blue ' },
        { fileId: 'b'.repeat(32), colour: 'Red' },
      ],
    }),
  );
  const marks = (photos: Array<{ colour: string | null }>) => photos.map(({ colour }) => colour);
  assert.deepEqual(marks(product.photos), [null, 'Sky Blue']);
  // Not mentioned: kept. An empty list clears them.
  assert.deepEqual(marks((await service.update(SHOP, product.id, { name: 'New' })).photos), [
    null,
    'Sky Blue',
  ]);
  assert.deepEqual(marks((await service.update(SHOP, product.id, { photoColours: [] })).photos), [
    null,
    null,
  ]);
});

void test('the list finds by code, name, colour, type and stock', async () => {
  const { service } = fakeCatalogue();
  await service.create(SHOP, productInput({ variants: [{ colour: 'Red', size: 'M' }] }));
  await service.create(
    SHOP,
    productInput({
      type: 'saree',
      name: 'Silk',
      variants: [{ colour: '', size: 'Free size', inStock: false }],
    }),
  );
  const codes = async (query: Partial<Parameters<typeof service.list>[1]>) =>
    (await service.list(SHOP, { page: 1, ...query })).products.map((product) => product.code);
  assert.deepEqual(await codes({}), ['SAR-101', 'KUR-101'], 'newest first');
  assert.deepEqual(await codes({ q: 'kur 1' }), ['KUR-101']);
  assert.deepEqual(await codes({ q: 'red anarkali' }), ['KUR-101']);
  assert.deepEqual(await codes({ type: 'saree' }), ['SAR-101']);
  assert.deepEqual(await codes({ stock: 'out' }), ['SAR-101']);
  assert.equal((await service.list(SHOP, { page: 1, q: 'nothing' })).shopTotal, 2);
});

void test('staff can open products and change stock, and nothing else', () => {
  const staff = permissionsForRole('staff');
  const allowed = Object.getOwnPropertyNames(ProductsController.prototype).filter((name) => {
    const handler: unknown = Reflect.get(ProductsController.prototype, name);
    const needed = Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler as object) as
      Permission | undefined;
    return needed && staff.has(needed);
  });
  assert.deepEqual(allowed.sort(), [
    'get',
    'list',
    'searchByPhoto',
    'searchStatus',
    'setStock',
    'setup',
  ]);
});

const belt = { name: 'Belt', prefix: 'bel', sizes: ['28', 'free size', 'Free Size'], chart: false };
const enabledIds = async (service: ReturnType<typeof fakeCatalogue>['service'], shop = SHOP) =>
  (await service.setup(shop)).types.filter((type) => type.enabled).map((type) => type.id);

void test('the ready-made types are consistent', () => {
  for (const key of ['id', 'prefix'] as const) {
    assert.equal(new Set(PRODUCT_TYPES.map((type) => type[key])).size, PRODUCT_TYPES.length, key);
  }
  for (const type of PRODUCT_TYPES) {
    assert.equal(prefixProblem(type.prefix), null, type.id);
    assert.deepEqual(type.sizes.map(normaliseSize), [...type.sizes], type.id);
    assert.equal(new Set(type.fields.map((field) => field.key)).size, type.fields.length, type.id);
  }
});

void test('a shop that never chose sells the first four types', async () => {
  const { service } = fakeCatalogue();
  assert.deepEqual(await enabledIds(service), DEFAULT_TYPES);
  await assert.rejects(service.create(SHOP, productInput({ type: 'footwear' })), /switched off/);
  await assert.rejects(service.create(SHOP, productInput({ type: 'nothing' })), /from the list/);
});

void test('switching a type off keeps its products on sale and editable', async () => {
  const { service } = fakeCatalogue();
  const kurti = await service.create(SHOP, productInput());
  const saree = await service.create(SHOP, productInput({ type: 'saree' }));
  await service.switchType(SHOP, 'footwear', true);
  await service.switchType(SHOP, 'kurti', false);
  assert.deepEqual(await enabledIds(service), ['saree', 'lehenga', 'western', 'footwear']);
  assert.deepEqual(await enabledIds(service, OTHER), DEFAULT_TYPES, 'other shops keep theirs');

  assert.equal((await service.visible('s1')).length, 2);
  const saved = await service.update(SHOP, kurti.id, {
    type: 'kurti',
    name: 'New name',
    attributes: { fabric: 'Rayon' },
  });
  assert.equal(saved.name, 'New name');
  await assert.rejects(service.create(SHOP, productInput()), /switched off/);
  await assert.rejects(service.update(SHOP, saree.id, { type: 'kurti' }), /switched off/);
});

void test('one type always stays on', async () => {
  const { service } = fakeCatalogue();
  for (const id of ['kurti', 'saree', 'lehenga']) await service.switchType(SHOP, id, false);
  await assert.rejects(service.switchType(SHOP, 'western', false), /at least one/);
});

void test("a shop's own type works like the others", async () => {
  const { service } = fakeCatalogue();
  const { id, setup } = await service.createType(SHOP, belt);
  const type = setup.types.find((item) => item.id === id);
  assert.deepEqual(type?.sizes, ['28', 'Free size']);
  assert.equal(type?.nextCode, 'BEL-101');
  assert.ok(type?.enabled && type.custom);

  const product = await service.create(
    SHOP,
    productInput({ type: id, name: 'Leather belt', attributes: { fabric: 'Leather' } }),
  );
  assert.equal(product.code, 'BEL-101');
  assert.equal((await service.visible('s1'))[0].typeInfo.label, 'Belt');

  // New letters are for new products only.
  await service.updateType(SHOP, id, { ...belt, name: 'Belts', prefix: 'BLT' });
  assert.equal((await service.get(SHOP, product.id)).code, 'BEL-101');
  assert.equal((await service.create(SHOP, productInput({ type: id }))).code, 'BLT-101');

  await assert.rejects(service.setSizeChart(SHOP, id, [sizeRow('28', 30, 32)]), /measurements/);
  await assert.rejects(service.deleteType(SHOP, id), /still has 2 products/);
  for (const { id: productId } of await service.visible('s1'))
    await service.delete(SHOP, productId);
  await service.deleteType(SHOP, id);
  assert.deepEqual(await enabledIds(service), DEFAULT_TYPES);
});

void test('names and letters of types cannot clash or mislead', async () => {
  const { service } = fakeCatalogue();
  const { id } = await service.createType(SHOP, belt);
  await assert.rejects(service.createType(SHOP, { ...belt, prefix: 'BLT' }), /already a type/);
  await assert.rejects(service.createType(SHOP, { ...belt, name: 'Bell' }), /already used/);
  await assert.rejects(
    service.createType(SHOP, { ...belt, name: 'Bell', prefix: 'SAR' }),
    /already used/,
  );
  for (const bad of ['B', 'XL', 'RS', 'B2', 'TOOLONG']) assert.ok(prefixProblem(bad), bad);
  await service.createType(OTHER, belt);
  await assert.rejects(service.updateType(OTHER, id, belt), /not found/);
  await assert.rejects(service.deleteType(OTHER, id), /not found/);
  await assert.rejects(service.deleteType(SHOP, 'kurti'), /not found/);
});

void test('added photos keep a colour the product has; another colour is left for the form', async () => {
  const { service } = fakeCatalogue();
  const shop = { id: 's1' };
  const product = await service.create(
    shop,
    productInput({
      variants: [
        { colour: 'Maroon', size: 'M' },
        { colour: 'Mustard', size: 'M' },
      ],
    }),
  );
  await service.addPhotos(
    shop,
    product.id,
    [PHOTO, PHOTO_2],
    [
      { fileId: PHOTO, colour: ' maroon ' },
      { fileId: PHOTO_2, colour: 'Green' },
    ],
  );
  const saved = await service.get(shop, product.id);
  assert.deepEqual(
    saved.photos.map((photo) => photo.colour),
    ['Maroon', null],
  );
  const codes = await service.codes(shop);
  assert.deepEqual(codes[0].colours, ['Maroon', 'Mustard']);
});
