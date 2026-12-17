import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATE_CELL, type ImportColumn, type ImportRow } from '../../src/retail/products/import';
import type { ImportItem } from '../../src/retail/products/import.service';
import { PHOTO, PHOTO_2, fakeCatalogue, productInput, sizes } from './support/fake-catalogue';

const SHOP = { id: 's1' };
type Cells = Partial<Record<ImportColumn, string>>;
/** Row 1 is the heading, as in Excel. */
const rowsOf = (...cells: Cells[]): ImportRow[] =>
  cells.map((cell, index) => ({ row: index + 2, cells: cell, details: {} }));
const BASE = { name: 'Red Kurti', price: '1450', size: 'M', type: 'Kurti' };

function shop() {
  const catalogue = fakeCatalogue();
  const check = (
    rows: ImportRow[],
    options: { defaultType?: string; typeNames?: Record<string, string> } = {},
  ) =>
    catalogue.imports.check(SHOP, {
      rows,
      defaultType: options.defaultType ?? null,
      typeNames: options.typeNames ?? {},
    });
  const save = (items: ImportItem[], existing: 'skip' | 'update' = 'skip', active = true) =>
    catalogue.imports.save(SHOP, { items, existing, active });
  return { ...catalogue, check, save };
}
const reason = async (cells: Cells) => {
  const plan = await shop().check(rowsOf({ ...BASE, ...cells }));
  assert.equal(plan.products.length, 0, JSON.stringify(cells));
  return plan.errors[0].reason;
};
const first = async (cells: Cells) => {
  const plan = await shop().check(rowsOf({ ...BASE, ...cells }));
  assert.deepEqual(plan.errors, []);
  return plan.products[0];
};
const shown = (variants: ImportItem['variants']) =>
  variants.map(({ colour, size, inStock, count }) =>
    [colour, size, inStock, count].filter((part) => part !== undefined && part !== '').join(' '),
  );

void test('prices as shops write them', async () => {
  for (const price of ['₹1,450', '1450/-', 'Rs 1450', 'Rs. 1,450.00', '1450', 'INR 1450']) {
    assert.equal((await first({ price })).price, 145_000, price);
  }
  assert.equal((await first({ offerPrice: '1299' })).offerPrice, 129_900);
  for (const none of ['', '0', '1450'])
    assert.equal((await first({ offerPrice: none })).offerPrice, null);
  assert.match(await reason({ price: '1200-1500' }), /not one price/);
  assert.match(await reason({ price: 'ask' }), /not one price/);
  assert.match(await reason({ price: '' }), /no price/);
  assert.match(await reason({ price: '-50' }), /not one price/);
  assert.match(await reason({ offerPrice: '1600' }), /lower than the price/);
});

void test('sizes and colours in one cell', async () => {
  assert.deepEqual(shown((await first({ size: 'S, M, 2XL' })).variants), ['S', 'M', 'XXL']);
  assert.deepEqual(shown((await first({ size: 'S/M/L' })).variants), ['S', 'M', 'L']);
  assert.deepEqual(shown((await first({ size: 'M-XXL' })).variants), ['M', 'L', 'XL', 'XXL']);
  assert.deepEqual(shown((await first({ size: 'S to L' })).variants), ['S', 'M', 'L']);
  assert.deepEqual(shown((await first({ size: 'S M L' })).variants), ['S', 'M', 'L']);
  assert.deepEqual(
    shown((await first({ size: 'M, L', colour: 'Red, White and Green' })).variants),
    ['Red M', 'Red L', 'White and Green M', 'White and Green L'],
  );
  assert.deepEqual(shown((await first({ type: 'Saree', size: '' })).variants), ['Free size']);
  assert.match(await reason({ size: '' }), /no size/);
  assert.match(await reason({ size: 'M, M' }), /twice/);
  for (const size of [DATE_CELL, '04-May']) {
    assert.match(await reason({ size }), /Excel changed this size to a date/);
  }
});

void test('stock: a number, yes or no, or nothing', async () => {
  assert.deepEqual(shown((await first({ stock: '5' })).variants), ['M 5']);
  assert.deepEqual(shown((await first({ stock: '5 pcs' })).variants), ['M 5']);
  assert.deepEqual(shown((await first({ stock: 'Yes' })).variants), ['M true']);
  assert.deepEqual(shown((await first({ stock: 'sold out' })).variants), ['M false']);
  assert.deepEqual(shown((await first({ stock: '' })).variants), ['M']);
  assert.deepEqual(shown((await first({ size: 'S,M', stock: '5, 0' })).variants), ['S 5', 'M 0']);
  const unclear = await first({ size: 'S,M', stock: '10' });
  assert.deepEqual(shown(unclear.variants), ['S true', 'M true']);
  assert.match(unclear.notes[0], /without a count/);
  assert.match(await reason({ stock: 'few' }), /not clear/);
});

void test('one row for each size becomes one product, also with merged cells', async () => {
  const { check } = shop();
  const plan = await check(
    rowsOf(
      { ...BASE, code: 'kur 7', size: 'S', colour: 'Red', stock: '2' },
      { ...BASE, code: 'KUR-7', size: 'M', colour: 'Red', stock: '0' },
      { size: 'L', colour: 'Red' },
      {},
      { ...BASE, name: 'Other', size: 'S' },
      { ...BASE, name: 'other', size: 'M' },
    ),
  );
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(
    plan.products.map(({ rows, variants }) => [rows, shown(variants)]),
    [
      [
        [2, 3, 4],
        ['Red S 2', 'Red M 0', 'Red L'],
      ],
      [
        [6, 7],
        ['S', 'M'],
      ],
    ],
  );
});

void test('rows of one product must agree; the good products still go in', async () => {
  const { check } = shop();
  const plan = await check(
    rowsOf(
      { ...BASE, code: 'KUR-7' },
      { ...BASE, code: 'KUR-7', size: 'L', price: '1500' },
      { ...BASE, code: 'KUR-8', name: 'A' },
      { ...BASE, code: 'KUR-9' },
      { ...BASE, code: 'KUR-9', name: 'Another', size: 'L' },
      { price: '100' },
      { ...BASE, name: 'Good one' },
    ),
  );
  assert.deepEqual(
    plan.products.map((product) => product.name),
    ['Good one'],
  );
  assert.deepEqual(
    plan.errors.map(({ rows }) => rows),
    [[2, 3], [4], [5, 6], [7]],
  );
  assert.match(plan.errors[0].reason, /different prices: 1450, 1500/);
});

void test('types: words, the default, the owner’s answer, and switched off', async () => {
  const { check, service } = shop();
  for (const [type, id] of [
    ['kurtis', 'kurti'],
    ['Kurta Set', 'kurti'],
    ['GOWN', 'lehenga'],
    ['sarees', 'saree'],
  ]) {
    assert.equal((await first({ type })).type, id, type);
  }
  assert.match(await reason({ type: 'Shirt' }), /Shirt is switched off/);
  assert.match(await reason({ type: '' }), /no product type/);
  const ethnic = rowsOf({ ...BASE, type: 'Ethnic' });
  assert.deepEqual((await check(ethnic)).unknownTypes, ['Ethnic']);
  assert.equal((await check(ethnic, { typeNames: { ethnic: 'kurti' } })).products[0].type, 'kurti');
  const none = rowsOf({ ...BASE, type: '' });
  assert.equal((await check(none, { defaultType: 'saree' })).products[0].type, 'saree');
  await service.switchType(SHOP, 'mens_shirt', true);
  assert.equal(
    (await check(rowsOf({ ...BASE, type: "Men's Shirts" }))).products[0].type,
    'mens_shirt',
  );
});

void test('codes: kept, completed, numbered around each other, never doubled', async () => {
  const { check, service } = shop();
  await service.create(SHOP, productInput());
  const plan = await check(
    rowsOf(
      { ...BASE, name: 'One' },
      { ...BASE, name: 'Two', code: '205' },
      { ...BASE, name: 'Three', code: 'KUR-205' },
      { ...BASE, name: 'Four', code: 'XL' },
      { ...BASE, name: 'Five' },
    ),
  );
  assert.deepEqual(
    plan.products.map(({ name, code }) => [name, code]),
    [
      ['One', 'KUR-206'],
      ['Two', 'KUR-205'],
      ['Five', 'KUR-207'],
    ],
  );
  assert.match(plan.products[1].notes[0], /205 is saved as KUR-205/);
  assert.match(plan.errors[0].reason, /also used in row 3/);
  assert.match(plan.errors[1].reason, /Use 3 to 16/);
});

void test('a batch sent twice, or the same file again, doubles nothing', async () => {
  const { check, save, service } = shop();
  const rows = rowsOf({ ...BASE, stock: '3' }, { ...BASE, name: 'Blue Kurti', code: '12' });
  const { products } = await check(rows);
  const statuses = async () => (await save(products)).map((result) => result.status);
  assert.deepEqual(await statuses(), ['created', 'created']);
  assert.deepEqual(await statuses(), ['created', 'created']);
  assert.equal((await service.visible('s1')).length, 2);

  const again = await check(rows);
  assert.deepEqual(
    again.products.map((product) => product.isNew),
    [false, false],
  );
  assert.deepEqual(
    (await save(again.products)).map((result) => result.status),
    ['skipped', 'skipped'],
  );
  assert.equal((await service.visible('s1')).length, 2);
});

void test('a code someone took meanwhile is reported, not overwritten', async () => {
  const { check, save, service } = shop();
  const { products } = await check(rowsOf(BASE));
  await service.create(SHOP, productInput());
  const [result] = await save(products, 'update');
  assert.equal(result.status, 'failed');
  assert.equal((await service.visible('s1'))[0].name, 'Blue Anarkali');
});

void test('an update keeps what the file does not say', async () => {
  const { check, save, service } = shop();
  const saved = await service.create(
    SHOP,
    productInput({
      description: 'Soft',
      offerPrice: 129_900,
      photoFileIds: [PHOTO],
      attributes: { fabric: 'Cotton', sleeve: 'Full' },
      variants: [
        { colour: '', size: 'M', count: 4 },
        { colour: '', size: 'L', inStock: false },
      ],
    }),
  );
  const rows: ImportRow[] = [
    {
      row: 2,
      cells: { code: saved.code, price: '1500', size: 'XL', stock: '2' },
      details: { sleeve: '3/4' },
    },
    { row: 3, cells: { code: saved.code, size: 'M', stock: '9' }, details: {} },
  ];
  const [result] = await save((await check(rows)).products, 'update', false);
  assert.equal(result.status, 'updated');
  const after = await service.get(SHOP, saved.id);
  assert.deepEqual(
    [
      after.name,
      after.price,
      after.offerPrice,
      after.description,
      after.active,
      after.photos.length,
    ],
    ['Blue Anarkali', 150_000, 129_900, 'Soft', true, 1],
  );
  assert.deepEqual(after.attributes, { fabric: 'Cotton', sleeve: '3/4' });
  assert.deepEqual(shown(after.variants as ImportItem['variants']), [
    'M true 9',
    'L false ',
    'XL true 2',
  ]);
});

void test('a stock list without colours updates a product saved in one colour', async () => {
  const { check, save, service } = shop();
  const make = (name: string, ...colours: string[]) =>
    service.create(
      SHOP,
      productInput({ name, variants: colours.map((colour) => ({ colour, size: 'M', count: 4 })) }),
    );
  const stock = async (code: string, cells: Cells) => {
    const { products } = await check(rowsOf({ code, stock: '1', ...cells }));
    const [result] = await save(products, 'update');
    return { note: products[0].notes.join(), result };
  };
  const after = async (id: string) => shown((await service.get(SHOP, id)).variants);

  const one = await make('One', 'Blue');
  assert.equal((await stock(one.code, { size: 'M' })).result.status, 'updated');
  assert.equal((await stock(one.code, { size: 'L', colour: 'BLUE' })).result.status, 'updated');
  assert.deepEqual(await after(one.id), ['Blue M true 1', 'Blue L true 1']);

  const two = await make('Two', 'Blue', 'Red');
  const unclear = await stock(two.code, { size: 'M' });
  assert.match(unclear.note, /Can't be updated: it comes in Blue, Red/);
  assert.match(unclear.result.reason ?? '', /Add a colour column/);
  assert.deepEqual(await after(two.id), ['Blue M true 4', 'Red M true 4']);

  const none = await make('None', '');
  assert.match((await stock(none.code, { size: 'M', colour: 'Red' })).note, /without colours/);
});

void test('hidden on request; details not on the list are left out with a note', async () => {
  const { check, save, service } = shop();
  const { products } = await check([
    { row: 2, cells: BASE, details: { sleeve: 'FULL', occasion: 'Beach', fabric: 'Rayon' } },
  ]);
  assert.deepEqual(products[0].attributes, { sleeve: 'Full', fabric: 'Rayon' });
  assert.match(products[0].notes[0], /Beach/);
  await save(products, 'skip', false);
  assert.equal((await service.visible('s1')).length, 0);
  assert.equal((await service.list(SHOP, { page: 1 })).total, 1);
});

void test('a batch is checked again when it is saved', async () => {
  const { check, save } = shop();
  const { products } = await check(rowsOf(BASE));
  const tampered = [
    { ...products[0], type: 'footwear' },
    { ...products[0], code: 'KUR-300', offerPrice: 999_900 },
    { ...products[0], code: 'XL' },
    { ...products[0], code: 'KUR-301', price: null },
  ];
  assert.deepEqual(
    (await save(tampered)).map((result) => result.status),
    ['failed', 'failed', 'failed', 'failed'],
  );
});

void test('photos are added after the others, up to the limit', async () => {
  const { service } = shop();
  const product = await service.create(
    SHOP,
    productInput({ photoFileIds: [PHOTO], variants: sizes('M') }),
  );
  assert.equal((await service.addPhotos(SHOP, product.id, [PHOTO_2])).added, 1);
  assert.equal((await service.addPhotos(SHOP, product.id, [PHOTO_2])).added, 0);
  assert.deepEqual(
    (await service.get(SHOP, product.id)).photos.map((photo) => photo.fileId),
    [PHOTO, PHOTO_2],
  );
  await assert.rejects(service.addPhotos({ id: 's2' }, product.id, [PHOTO]), /not found/);
  assert.deepEqual(await service.codes({ id: 's2' }), []);
});
