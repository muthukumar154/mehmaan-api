/**
 * The kinds of product a shop can sell, and what each one is described by.
 * One list drives the form, validation and the code prefix. A shop switches
 * on the ones it sells and can add its own.
 */

export interface ProductField {
  key: string;
  label: string;
  /** Present when the owner picks from a list; otherwise free text. */
  options?: readonly string[];
}

export const TYPE_GROUPS = ['Women', 'Men', 'Kids', 'Accessories'] as const;

export interface ProductTypeInfo {
  id: string;
  label: string;
  /** Null for a shop's own type. */
  group: (typeof TYPE_GROUPS)[number] | null;
  /** Start of a suggested code: KUR-101. */
  prefix: string;
  /** Offered in the form; the shop can add its own. */
  sizes: readonly string[];
  /** Sizes follow body measurements, so a size chart makes sense. */
  chart: boolean;
  fields: readonly ProductField[];
}

const FABRIC: ProductField = { key: 'fabric', label: 'Fabric' };
const MATERIAL: ProductField = { key: 'fabric', label: 'Material' };
const PATTERN: ProductField = { key: 'pattern', label: 'Pattern or work' };
const OCCASION: ProductField = {
  key: 'occasion',
  label: 'Occasion',
  options: ['Daily wear', 'Office', 'Party', 'Festive', 'Wedding'],
};
const SLEEVE: ProductField = {
  key: 'sleeve',
  label: 'Sleeve',
  options: ['Sleeveless', 'Short', 'Elbow', '3/4', 'Full'],
};
const FIT: ProductField = {
  key: 'fit',
  label: 'Fit',
  options: ['Slim', 'Regular', 'Relaxed', 'Oversized'],
};
const NECK: ProductField = { key: 'neck', label: 'Neck' };
const LENGTH: ProductField = { key: 'length', label: 'Length' };

const FREE_SIZE = ['Free size'] as const;
const LETTER_SIZES = ['S', 'M', 'L', 'XL', 'XXL', '3XL'] as const;
const WAIST_SIZES = ['28', '30', '32', '34', '36', '38', '40'] as const;
const AGE_SIZES = [
  '0-6 months',
  '6-12 months',
  '1-2 years',
  '2-3 years',
  '3-4 years',
  '4-5 years',
  '5-6 years',
  '6-7 years',
  '7-8 years',
  '8-9 years',
  '9-10 years',
  '10-11 years',
  '11-12 years',
  '12-13 years',
  '13-14 years',
] as const;

/** Types every shop can switch on. Ids are stored on products: never rename one. */
export const PRODUCT_TYPES: readonly ProductTypeInfo[] = [
  {
    id: 'kurti',
    label: 'Kurti or kurta set',
    group: 'Women',
    prefix: 'KUR',
    sizes: LETTER_SIZES,
    chart: true,
    fields: [
      {
        key: 'style',
        label: 'Style',
        options: ['Straight', 'A-line', 'Anarkali', 'Kurta set', 'Short kurti'],
      },
      FABRIC,
      PATTERN,
      SLEEVE,
      NECK,
      LENGTH,
      OCCASION,
    ],
  },
  {
    id: 'saree',
    label: 'Saree',
    group: 'Women',
    prefix: 'SAR',
    sizes: FREE_SIZE,
    chart: false,
    fields: [
      FABRIC,
      PATTERN,
      { key: 'border', label: 'Border' },
      {
        key: 'blouse',
        label: 'Blouse piece',
        options: ['Included, unstitched', 'Included, stitched', 'Not included'],
      },
      OCCASION,
    ],
  },
  {
    id: 'lehenga',
    label: 'Lehenga or gown',
    group: 'Women',
    prefix: 'LEH',
    sizes: [...LETTER_SIZES, ...FREE_SIZE],
    chart: true,
    fields: [
      FABRIC,
      PATTERN,
      {
        key: 'stitching',
        label: 'Stitching',
        options: ['Stitched', 'Semi-stitched', 'Unstitched'],
      },
      { key: 'dupatta', label: 'Dupatta', options: ['Included', 'Not included'] },
      OCCASION,
    ],
  },
  {
    id: 'western',
    label: 'Western wear or top',
    group: 'Women',
    prefix: 'WES',
    sizes: [...LETTER_SIZES, '28', '30', '32', '34', '36'],
    chart: true,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Dress', 'Top', 'Shirt', 'T-shirt', 'Jeans', 'Trousers', 'Skirt', 'Co-ord set'],
      },
      FABRIC,
      PATTERN,
      SLEEVE,
      FIT,
      LENGTH,
      OCCASION,
    ],
  },
  {
    id: 'salwar',
    label: 'Salwar suit or dress material',
    group: 'Women',
    prefix: 'SAL',
    sizes: [...LETTER_SIZES, ...FREE_SIZE],
    chart: true,
    fields: [
      {
        key: 'stitching',
        label: 'Stitching',
        options: ['Stitched', 'Semi-stitched', 'Unstitched'],
      },
      FABRIC,
      PATTERN,
      { key: 'dupatta', label: 'Dupatta', options: ['Included', 'Not included'] },
      SLEEVE,
      OCCASION,
    ],
  },
  {
    id: 'blouse',
    label: 'Blouse',
    group: 'Women',
    prefix: 'BLO',
    sizes: ['32', '34', '36', '38', '40', '42', '44'],
    chart: true,
    fields: [FABRIC, PATTERN, SLEEVE, NECK, { key: 'padding', label: 'Padding' }, OCCASION],
  },
  {
    id: 'dupatta',
    label: 'Dupatta',
    group: 'Women',
    prefix: 'DUP',
    sizes: FREE_SIZE,
    chart: false,
    fields: [FABRIC, PATTERN, LENGTH, OCCASION],
  },
  {
    id: 'bottoms',
    label: 'Leggings or bottoms',
    group: 'Women',
    prefix: 'LEG',
    sizes: [...LETTER_SIZES, ...WAIST_SIZES],
    chart: true,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Leggings', 'Churidar', 'Palazzo', 'Salwar', 'Pants', 'Skirt'],
      },
      FABRIC,
      PATTERN,
      LENGTH,
    ],
  },
  {
    id: 'nightwear',
    label: 'Nightwear',
    group: 'Women',
    prefix: 'NIG',
    sizes: [...LETTER_SIZES, ...FREE_SIZE],
    chart: true,
    fields: [
      { key: 'item', label: 'Item', options: ['Nighty', 'Night suit', 'Pyjama'] },
      FABRIC,
      PATTERN,
      SLEEVE,
    ],
  },
  {
    id: 'mens_shirt',
    label: 'Shirt',
    group: 'Men',
    prefix: 'SHI',
    sizes: [...LETTER_SIZES, '38', '40', '42', '44'],
    chart: true,
    fields: [FABRIC, PATTERN, SLEEVE, FIT, OCCASION],
  },
  {
    id: 'mens_tshirt',
    label: 'T-shirt',
    group: 'Men',
    prefix: 'TSH',
    sizes: LETTER_SIZES,
    chart: true,
    fields: [FABRIC, PATTERN, SLEEVE, NECK, FIT],
  },
  {
    id: 'mens_kurta',
    label: 'Kurta',
    group: 'Men',
    prefix: 'MKU',
    sizes: LETTER_SIZES,
    chart: true,
    fields: [
      { key: 'set', label: 'What is included', options: ['Kurta only', 'Kurta and bottom'] },
      FABRIC,
      PATTERN,
      SLEEVE,
      LENGTH,
      OCCASION,
    ],
  },
  {
    id: 'mens_bottoms',
    label: 'Trousers or jeans',
    group: 'Men',
    prefix: 'TRO',
    sizes: WAIST_SIZES,
    chart: true,
    fields: [
      { key: 'item', label: 'Item', options: ['Trousers', 'Jeans', 'Track pants', 'Shorts'] },
      FABRIC,
      PATTERN,
      FIT,
      LENGTH,
    ],
  },
  {
    id: 'veshti',
    label: 'Veshti or dhoti',
    group: 'Men',
    prefix: 'VES',
    sizes: FREE_SIZE,
    chart: false,
    fields: [FABRIC, { key: 'border', label: 'Border' }, LENGTH, OCCASION],
  },
  {
    id: 'girls',
    label: "Girls' wear",
    group: 'Kids',
    prefix: 'GIR',
    sizes: AGE_SIZES,
    chart: false,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Frock', 'Pattu pavadai', 'Lehenga', 'Kurti', 'Top', 'Bottom', 'Set'],
      },
      FABRIC,
      PATTERN,
      SLEEVE,
      OCCASION,
    ],
  },
  {
    id: 'boys',
    label: "Boys' wear",
    group: 'Kids',
    prefix: 'BOY',
    sizes: AGE_SIZES,
    chart: false,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Shirt', 'T-shirt', 'Kurta set', 'Veshti set', 'Bottom', 'Set'],
      },
      FABRIC,
      PATTERN,
      SLEEVE,
      OCCASION,
    ],
  },
  {
    id: 'jewellery',
    label: 'Jewellery',
    group: 'Accessories',
    prefix: 'JEW',
    sizes: [...FREE_SIZE, '2.4', '2.6', '2.8'],
    chart: false,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Earrings', 'Necklace', 'Necklace set', 'Bangles', 'Bracelet', 'Ring', 'Anklet'],
      },
      MATERIAL,
      { key: 'stone', label: 'Stone or work' },
      OCCASION,
    ],
  },
  {
    id: 'bag',
    label: 'Bag',
    group: 'Accessories',
    prefix: 'BAG',
    sizes: FREE_SIZE,
    chart: false,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Handbag', 'Sling bag', 'Tote', 'Clutch', 'Backpack', 'Wallet'],
      },
      MATERIAL,
      { key: 'measure', label: 'Dimensions' },
      OCCASION,
    ],
  },
  {
    id: 'footwear',
    label: 'Footwear',
    group: 'Accessories',
    prefix: 'FOO',
    sizes: ['3', '4', '5', '6', '7', '8', '9', '10', '11'],
    chart: false,
    fields: [
      {
        key: 'item',
        label: 'Item',
        options: ['Sandals', 'Heels', 'Flats', 'Shoes', 'Slippers', 'Juttis'],
      },
      MATERIAL,
      { key: 'heel', label: 'Heel height' },
      OCCASION,
    ],
  },
];

/** What a shop sells until it chooses for itself. */
export const DEFAULT_TYPES = ['kurti', 'saree', 'lehenga', 'western'];

/** A type the shop made itself, as it is stored. */
export interface CustomType {
  id: string;
  name: string;
  prefix: string;
  sizes: string[];
  chart: boolean;
}

export interface ShopType extends ProductTypeInfo {
  /** Offered for new products. Products of other types stay on sale. */
  enabled: boolean;
  custom: boolean;
}

const OWN_FIELDS = [{ key: 'fabric', label: 'Fabric or material' }, PATTERN, OCCASION];

/** Every type this shop can have: the ready-made ones, then its own. Pure. */
export function typesOf(settings: { enabled: string[]; custom: CustomType[] } | null): ShopType[] {
  const enabled = new Set(settings?.enabled ?? DEFAULT_TYPES);
  return [
    ...PRODUCT_TYPES.map((type) => ({ ...type, enabled: enabled.has(type.id), custom: false })),
    ...(settings?.custom ?? []).map(({ id, name, prefix, sizes, chart }) => ({
      id,
      label: name,
      group: null,
      prefix,
      sizes,
      chart,
      fields: OWN_FIELDS,
      enabled: enabled.has(id),
      custom: true,
    })),
  ];
}

/** A saved type that no longer exists must not stop a customer's answer. */
export function typeOrOther(types: ShopType[], id: string): ShopType {
  return (
    types.find((type) => type.id === id) ?? {
      id,
      label: 'Other',
      group: null,
      prefix: 'OTH',
      sizes: [],
      chart: false,
      fields: OWN_FIELDS,
      enabled: false,
      custom: false,
    }
  );
}

/** Why a code prefix cannot be used, or null. */
export function prefixProblem(prefix: string): string | null {
  if (!/^[A-Z]{2,5}$/.test(prefix)) return 'Use 2 to 5 letters for the code, like BEL.';
  // "XL-101" and "RS-101" would be read as a size and a price.
  if (codeProblem(`${prefix}10`) || /^(RS|INR|SIZE|NO|ID)$/.test(prefix)) {
    return `${prefix} can be mistaken for a size or a price. Use other letters.`;
  }
  return null;
}

/** "kur 101" and "KUR-101" are the same code. */
export function codeKeyOf(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** "xl" → "XL", "2xl" → "XXL", so one size is never stored under two names. */
export function normaliseSize(size: string): string {
  const text = size.trim().replace(/\s+/g, ' ');
  const key = text.toUpperCase().replace(/[\s.-]/g, '');
  if (key === '2XL') return 'XXL';
  if (key === 'XXXL') return '3XL';
  if (key === 'XXXXL') return '4XL';
  if (/^(XXS|XS|S|M|L|XL|XXL|[3-9]XL)$/.test(key)) return key;
  if (/^(FREE|FREESIZE|ONESIZE)$/.test(key)) return 'Free size';
  return text;
}

const SIZE_LIKE = /^(X{0,4}[SL]|\d{1,2}XL|M)\d{0,2}$/;

/**
 * Why a code cannot be used, or null. Customers type codes inside sentences,
 * so a code must not be readable as a price, a size or an ordinary word.
 */
export function codeProblem(code: string): string | null {
  const key = codeKeyOf(code);
  if (key.length < 3 || key.length > 16) return 'Use 3 to 16 letters and numbers.';
  if (!/[A-Z]/.test(key) || !/\d/.test(key)) return 'Use both letters and numbers, like KUR-101.';
  if (SIZE_LIKE.test(key)) return 'This looks like a size. Use a code like KUR-101.';
  return null;
}

export function isAvailable(variant: { inStock: boolean; count: number | null }): boolean {
  return variant.inStock && variant.count !== 0;
}
