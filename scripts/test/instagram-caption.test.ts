import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCaption, type CaptionFacts } from '../../src/retail/instagram/caption';

type Expect = Partial<Omit<CaptionFacts, 'notes'>> & { noted?: boolean };

/** Each caption, and the facts that must come out. Facts not listed must be empty. */
const CASES: Array<[string, Expect]> = [
  [
    'New arrival 😍✨\nPure cotton anarkali kurti\nMRP ₹1999 Offer ₹1499\nSizes: S M L XL\nDM to order 📩',
    { price: 199_900, offerPrice: 149_900, sizes: ['S', 'M', 'L', 'XL'], fabric: 'Pure Cotton' },
  ],
  [
    'Rayon straight kurti | Price Rs.850/- | Size S to XXL | Free shipping above 999',
    { price: 85_000, sizes: ['S', 'M', 'L', 'XL', 'XXL'], fabric: 'Rayon' },
  ],
  [
    'Soft silk saree with blouse 💕 Rs 2450 only. Shipping ₹80 extra. COD available',
    { price: 245_000, fabric: 'Soft Silk' },
  ],
  [
    'Georgette lehenga set\n₹3,999\nFree size',
    { price: 399_900, sizes: ['Free size'], fabric: 'Georgette' },
  ],
  [
    'Code: KUR-108\nFabric: Mul cotton\nColours: Maroon, Mustard, Bottle Green\nPrice 1450\nSize - M, L, XL',
    {
      code: 'KUR-108',
      price: 145_000,
      sizes: ['M', 'L', 'XL'],
      fabric: 'Mul Cotton',
      colours: ['Maroon', 'Mustard', 'Bottle Green'],
    },
  ],
  [
    'Kanjivaram silk saree 😍 vilai 6500 rs\nDM pannunga',
    { price: 650_000, fabric: 'Kanjivaram Silk' },
  ],
  [
    'Naya collection aa gaya 🔥 cotton co-ord set sirf ₹1299 mein! Size 38-44',
    { price: 129_900, sizes: ['38', '40', '42', '44'], fabric: 'Cotton' },
  ],
  [
    '~~₹2499~~ ₹1799 Festive offer 🎉 linen shirt',
    { price: 249_900, offerPrice: 179_900, fabric: 'Linen' },
  ],
  [
    '₹1999 ₹1499 chanderi dupatta suit',
    { price: 199_900, offerPrice: 149_900, fabric: 'Chanderi' },
  ],
  ['Kurti ₹899 Dupatta ₹450', { noted: true }],
  [
    'Party wear gown\nSale price: 2199\nMRP: 3299\nAvailable sizes: M/L/XL/XXL',
    { price: 329_900, offerPrice: 219_900, sizes: ['M', 'L', 'XL', 'XXL'] },
  ],
  [
    'Cotton kurti with silk dupatta ₹1650 | Sizes S-XL',
    { price: 165_000, sizes: ['S', 'M', 'L', 'XL'] },
  ],
  ['Restocked!! 🔁 Same design available in 3 colours. DM for price', {}],
  ['Bridal lehenga. Price on DM 📩 Call 9876543210', {}],
  ['Daam: 1100\nSize S M L', { price: 110_000, sizes: ['S', 'M', 'L'] }],
  [
    'Jeans for men 👖 @999 sizes 28 30 32 34 36',
    { price: 99_900, sizes: ['28', '30', '32', '34', '36'] },
  ],
  ['S M L XL XXL\nRs. 750', { price: 75_000, sizes: ['S', 'M', 'L', 'XL', 'XXL'] }],
  ['Kids frock 1-2 years ₹499', { price: 49_900 }],
  ['Size chart: bust 36 38 40 42 | ₹1250', { price: 125_000 }],
  ['Daily wear kurti ₹1,05,000?? no 😂 just ₹1050 only', { noted: true }],
  ['Item code 214 | ₹699', { code: '214', price: 69_900 }],
  [
    '#SAR205 Banarasi silk saree ₹4800',
    { code: 'SAR205', price: 480_000, fabric: 'Banarasi Silk' },
  ],
  ['Polyester blend top. 3 for ₹999', { noted: false, price: 99_900, fabric: 'Polyester' }],
  [
    'Colour: Red / Blue\nMaterial - Crepe\n₹1350',
    { price: 135_000, fabric: 'Crepe', colours: ['Red', 'Blue'] },
  ],
];

for (const [caption, expected] of CASES) {
  void test(`caption: ${caption.split('\n')[0].slice(0, 60)}`, () => {
    const facts = readCaption(caption);
    const { noted, ...want } = expected;
    assert.deepEqual(
      {
        code: facts.code,
        price: facts.price,
        offerPrice: facts.offerPrice,
        sizes: facts.sizes,
        fabric: facts.fabric,
        colours: facts.colours,
      },
      {
        code: null,
        price: null,
        offerPrice: null,
        sizes: [],
        fabric: null,
        colours: [],
        ...want,
      },
    );
    if (noted !== undefined) assert.equal(facts.notes.length > 0, noted, facts.notes.join(' '));
  });
}

void test('caption: empty and missing captions give nothing', () => {
  for (const caption of [null, undefined, '', '   ']) {
    assert.deepEqual(readCaption(caption), {
      code: null,
      price: null,
      offerPrice: null,
      sizes: [],
      fabric: null,
      colours: [],
      notes: [],
    });
  }
});
