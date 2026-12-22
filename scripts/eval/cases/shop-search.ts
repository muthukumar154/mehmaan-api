import 'reflect-metadata';
import { ConfigService } from '../../../src/config/config.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type { StoredVector } from '../../../src/prisma/mongo/repositories/product-vector.repository';
import { browse } from '../../../src/retail/browse';
import { ProductSearchService } from '../../../src/retail/product-search';
import { fakeCatalogue, productInput } from '../../test/support/fake-catalogue';
import { business } from '../../test/support/flow-harness';
import { assert } from '../assert';

/**
 * Search by meaning with the real embedding model: messages that share no
 * word with the product they mean. Each must find its product in the first
 * five. Needs OPENAI_API_KEY; nothing is stored.
 */

type Item = [
  type: string,
  name: string,
  price: number,
  description: string | null,
  occasion?: string,
];

const CATALOGUE: Item[] = [
  [
    'kurti',
    'Chanderi Kurti',
    1_299,
    'Light chanderi, breathable for hot summer days.',
    'Daily wear',
  ],
  [
    'kurti',
    'Velvet Zari Kurti',
    2_499,
    'Rich velvet with zari work, keeps you warm in winter.',
    'Festive',
  ],
  ['kurti', 'Cotton Straight Kurti', 799, 'Simple straight cut in soft cotton.', 'Office'],
  [
    'kurti',
    'Mirror Work Anarkali',
    1_899,
    'Flared anarkali with mirror work and a dupatta.',
    'Festive',
  ],
  ['kurti', 'Printed A-line Kurti', 899, null, 'Daily wear'],
  [
    'kurti',
    'Maternity Kurti',
    1_099,
    'Front zip for feeding, roomy and comfortable.',
    'Daily wear',
  ],
  [
    'saree',
    'Kanjivaram Silk Saree',
    12_500,
    'Pure silk with gold zari border, for weddings and muhurtham.',
    'Wedding',
  ],
  ['saree', 'Organza Floral Saree', 3_200, 'Sheer organza with hand painted flowers.', 'Party'],
  [
    'saree',
    'Cotton Handloom Saree',
    1_800,
    'Handwoven cotton, easy to drape every day.',
    'Daily wear',
  ],
  ['saree', 'Sequin Party Saree', 4_500, 'Shimmering sequins for evening parties.', 'Party'],
  ['saree', 'Chiffon Office Saree', 1_500, 'Lightweight chiffon, plain and elegant.', 'Office'],
  ['lehenga', 'Bridal Red Lehenga', 35_000, 'Heavy embroidery for the bride.', 'Wedding'],
  [
    'lehenga',
    'Pastel Sangeet Lehenga',
    8_900,
    'Light pastel lehenga to dance in at a sangeet or mehendi.',
    'Party',
  ],
  ['lehenga', 'Net Evening Gown', 5_600, 'Floor length net gown for receptions.', 'Party'],
  [
    'western',
    'Floral Maxi Dress',
    1_499,
    'Flowy maxi for beach holidays and brunch.',
    'Daily wear',
  ],
  ['western', 'Formal White Shirt', 1_199, 'Crisp shirt for the office.', 'Office'],
  ['western', 'Denim Jacket', 2_299, null],
  ['western', 'Black Bodycon Dress', 1_999, 'Fitted dress for a night out.', 'Party'],
  ['bottoms', 'Gym Leggings', 699, 'Stretchy, sweat wicking, for workouts and yoga.', 'Daily wear'],
  ['bottoms', 'Palazzo Pants', 899, 'Wide, airy pants to pair with short kurtis.'],
  ['nightwear', 'Cotton Night Suit', 999, 'Soft pyjama set for a good sleep.'],
  ['nightwear', 'Satin Nighty', 1_199, null],
  ['dupatta', 'Phulkari Dupatta', 1_400, 'Bright Punjabi embroidery.', 'Festive'],
  ['mens_shirt', 'Linen Shirt', 1_699, 'Linen, cool in the heat.', 'Daily wear'],
  ['mens_shirt', 'Checked Formal Shirt', 1_299, 'For work and meetings.', 'Office'],
  [
    'mens_kurta',
    'Silk Kurta Set',
    3_999,
    'Silk kurta with churidar for festivals and weddings.',
    'Festive',
  ],
  ['mens_tshirt', 'Graphic T-shirt', 599, null, 'Daily wear'],
  ['mens_bottoms', 'Slim Fit Jeans', 1_799, null],
  ['veshti', 'Pongal Silk Veshti', 1_299, 'Traditional silk veshti with a gold border.', 'Festive'],
  [
    'girls',
    'Tulle Party Frock',
    1_299,
    'Puffy frock for little girls, birthdays and parties.',
    'Party',
  ],
  [
    'girls',
    'Girls Pattu Pavadai',
    2_199,
    'Silk pavadai for temple visits and festivals.',
    'Festive',
  ],
  ['boys', 'Boys Kurta Pyjama', 999, 'Festive kurta set for boys.', 'Festive'],
  ['boys', 'Boys Cartoon T-shirt', 399, null],
  ['jewellery', 'Temple Jhumkas', 899, 'Gold plated jhumkas to go with silk sarees.', 'Festive'],
  ['jewellery', 'Oxidised Silver Necklace', 699, 'Boho oxidised necklace for kurtis.'],
  [
    'jewellery',
    'Bridal Choker Set',
    4_999,
    'Kundan choker with earrings for the bride.',
    'Wedding',
  ],
  ['bag', 'Leather Tote Bag', 2_499, 'Roomy tote that fits a laptop, for work.', 'Office'],
  ['bag', 'Embroidered Potli', 799, 'Small potli bag for weddings and functions.', 'Wedding'],
  ['footwear', 'Cushioned Flats', 999, 'Soft sole for walking all day.', 'Daily wear'],
  ['footwear', 'Embellished Juttis', 1_499, 'Juttis to wear with lehengas.', 'Wedding'],
];

/** A message, and the products of which at least one must be in the first five. */
const QUERIES: Array<[string, string[]]> = [
  [
    'something light to wear in the summer heat',
    ['Chanderi Kurti', 'Linen Shirt', 'Cotton Handloom Saree'],
  ],
  ['anything warm for the cold season', ['Velvet Zari Kurti']],
  ['outfit for my sister sangeet', ['Pastel Sangeet Lehenga']],
  ['what should I wear for my own wedding', ['Bridal Red Lehenga', 'Kanjivaram Silk Saree']],
  ['something for a beach holiday', ['Floral Maxi Dress']],
  ['need something for yoga class', ['Gym Leggings']],
  ['something comfortable to sleep in', ['Cotton Night Suit', 'Satin Nighty']],
  ['gift for my father', ['Silk Kurta Set', 'Pongal Silk Veshti', 'Linen Shirt']],
  ['outfit for my baby girl birthday', ['Tulle Party Frock']],
  [
    'something for a temple visit',
    ['Girls Pattu Pavadai', 'Kanjivaram Silk Saree', 'Temple Jhumkas'],
  ],
  ['suggest earrings to match a silk saree', ['Temple Jhumkas']],
  ['something to carry my laptop', ['Leather Tote Bag']],
  ['comfortable footwear for walking', ['Cushioned Flats']],
  ['something for a night out', ['Black Bodycon Dress', 'Sequin Party Saree']],
  [
    'outfit for a job interview',
    ['Formal White Shirt', 'Checked Formal Shirt', 'Chiffon Office Saree'],
  ],
  ['something to wear while pregnant', ['Maternity Kurti']],
  ['pongal ku edhavadhu venum', ['Pongal Silk Veshti', 'Girls Pattu Pavadai']],
  ['shaadi mein pehenne ke liye kuch dikhao', ['Bridal Red Lehenga', 'Kanjivaram Silk Saree']],
  ['something for a reception party', ['Net Evening Gown', 'Sequin Party Saree']],
  ['something for my son for diwali', ['Boys Kurta Pyjama']],
  ['small bag for a wedding', ['Embroidered Potli']],
  ['jewellery for the bride', ['Bridal Choker Set']],
  ['necklace to go with a kurti', ['Oxidised Silver Necklace']],
  ['shoes to go with a lehenga', ['Embellished Juttis']],
  ['pants to wear with a short kurti', ['Palazzo Pants']],
  ['saree that is easy to wear every day', ['Cotton Handloom Saree']],
  ['saree with flowers', ['Organza Floral Saree']],
  ['kurti with a zip for feeding', ['Maternity Kurti']],
  ['shirt that keeps me cool', ['Linen Shirt', 'Formal White Shirt']],
  ['something sparkly for a party', ['Sequin Party Saree', 'Black Bodycon Dress']],
];

const TOP = 5;

export const shopSearchCase = {
  name: 'shop-search',
  async run(): Promise<void> {
    // The other evals use the fake embedder; this one is about the real model.
    const before = process.env.EMBEDDING_PROVIDER;
    process.env.EMBEDDING_PROVIDER = 'openai';
    const config = process.env.OPENAI_API_KEY?.trim() ? new ConfigService() : null;
    process.env.EMBEDDING_PROVIDER = before;
    if (!config) {
      console.log('  skipped: OPENAI_API_KEY is not set');
      return;
    }
    const embeddings = new EmbeddingsService(config);

    const shop = business({ industry: 'retail', name: 'Search Eval' });
    const { service } = fakeCatalogue();
    for (const type of new Set(CATALOGUE.map(([type]) => type))) {
      await service.switchType(shop, type, true);
    }
    for (const [type, name, price, description, occasion] of CATALOGUE) {
      await service.create(
        shop,
        productInput({
          type,
          name,
          price: price * 100,
          description,
          attributes: occasion ? { occasion } : {},
          variants: [{ colour: '', size: 'Free size' }],
        }),
      );
    }
    const catalogue = await service.visible(shop.id);
    assert(catalogue.length === CATALOGUE.length, 'every product saved');

    const saved: StoredVector[] = [];
    const search = new ProductSearchService(
      service,
      embeddings,
      {
        hashes: () => Promise.resolve(saved),
        forShop: () => Promise.resolve(saved),
        save: (_id: string, rows: StoredVector[]) => Promise.resolve(void saved.push(...rows)),
        remove: () => Promise.resolve(),
      } as never,
      { changed: () => Promise.resolve() } as never,
    );
    await search.sync(shop.id);

    const missed: string[] = [];
    let byWords = 0;
    const expected: number[] = [];
    const others: number[] = [];
    for (const [text, wanted] of QUERIES) {
      const words = browse(text, catalogue, null);
      const meaning = await search.meaning(shop.id, text, catalogue);
      const found = meaning ? browse(text, catalogue, null, null, meaning) : words;
      const top = (found?.items ?? []).slice(0, TOP).map((item) => item.name);
      const hit = wanted.some((name) => top.includes(name));
      if (!hit) missed.push(`"${text}" → ${top.join(', ') || found?.missing?.rule || 'nothing'}`);
      const wordTop = (words?.items ?? []).slice(0, TOP).map((item) => item.name);
      if (wanted.some((name) => wordTop.includes(name))) byWords += 1;
      for (const item of catalogue) {
        const score = meaning?.scores.get(item.id);
        if (score === undefined) continue;
        (wanted.includes(item.name) ? expected : others).push(score);
      }
    }

    const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
    console.log(
      `  ${QUERIES.length - missed.length}/${QUERIES.length} in the top ${TOP} (words alone: ${byWords}); ` +
        `similarity of the products meant: min ${Math.min(...expected).toFixed(2)}, median ${median(expected).toFixed(2)}; ` +
        `of the rest: median ${median(others).toFixed(2)}`,
    );
    for (const line of missed) console.log(`  missed: ${line}`);
    assert(missed.length === 0, `${missed.length} searches missed what was meant`);
  },
};
