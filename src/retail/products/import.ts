import { BadRequestException } from '@nestjs/common';
import type { Product } from '../../generated/prisma-mongo';
import {
  codeKeyOf,
  codeProblem,
  normaliseSize,
  typeOrOther,
  type ProductField,
  type ShopType,
} from './product-types';
import {
  checkPrices,
  cleanVariants,
  nextCode,
  PRODUCT_LIMITS,
  type VariantInput,
} from './products.service';

/**
 * A shop's own price list, row by row, into products. A product is one row
 * ("S, M, L" in a cell) or one row for each size and colour. Nothing is
 * guessed about prices or sizes: a row that is not clear is returned with a
 * reason and the rest can still be imported. Pure.
 */

export const IMPORT_LIMITS = { rows: 5_000, batch: 50 } as const;

/** What the browser sends for a cell that holds a date, not text. */
export const DATE_CELL = '#DATE';

export const IMPORT_COLUMNS = [
  'code',
  'name',
  'type',
  'price',
  'offerPrice',
  'colour',
  'size',
  'stock',
  'description',
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

export interface ImportRow {
  /** Its number in the file, as the owner sees it in Excel. */
  row: number;
  cells: Partial<Record<ImportColumn, string>>;
  /** Product details by field key ("fabric"). */
  details: Record<string, string>;
}

/** One product to save. For a product the shop has, null means "keep". */
export interface ImportProduct {
  rows: number[];
  isNew: boolean;
  code: string;
  type: string;
  name: string | null;
  description: string | null;
  price: number | null;
  offerPrice: number | null;
  attributes: Record<string, string>;
  variants: VariantInput[];
  /** Imported, but the owner should know. */
  notes: string[];
}

export interface ImportPlan {
  products: ImportProduct[];
  errors: Array<{ rows: number[]; name: string; reason: string }>;
  /** Words in the type column that are none of the shop's types. */
  unknownTypes: string[];
}

export type ExistingProduct = Pick<
  Product,
  'code' | 'codeKey' | 'name' | 'type' | 'price' | 'offerPrice'
>;

/** A reason the owner can act on; everything else is a bug and must surface. */
class RowError extends Error {}

const tidy = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function planImport(input: {
  rows: ImportRow[];
  types: ShopType[];
  existing: ExistingProduct[];
  /** For rows without a type. */
  defaultType: string | null;
  /** The owner's answer for words that are no type: "Ethnic" → "kurti". */
  typeNames: Record<string, string>;
}): ImportPlan {
  const { types, existing } = input;
  const plan: ImportPlan = { products: [], errors: [], unknownTypes: [] };
  const byCode = new Map(existing.map((product) => [product.codeKey, product]));
  const byName = new Map<string, ExistingProduct[]>();
  for (const product of existing) {
    const key = tidy(product.name).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), product]);
  }
  const answers = new Map(
    Object.entries(input.typeNames).map(([name, id]) => [tidy(name).toLowerCase(), id]),
  );

  const groups = groupRows(input.rows, plan.errors);
  const codedNames = new Set(
    groups.filter((group) => group.code).map((group) => group.name.toLowerCase()),
  );

  /** Finished except for the code, which needs every code in the file. */
  const unnumbered: Array<{ product: ImportProduct; prefix: string }> = [];
  const usedInFile = new Map<string, number>();

  for (const group of groups) {
    try {
      if (group.problem) throw new RowError(group.problem);
      const numeric = /^\d+$/.test(codeKeyOf(group.code));
      let found = group.code && !numeric ? byCode.get(codeKeyOf(group.code)) : undefined;
      if (!group.code) {
        if (codedNames.has(group.name.toLowerCase())) {
          throw new RowError('Another row with this name has a code. Add the code here too.');
        }
        const named = byName.get(group.name.toLowerCase()) ?? [];
        if (named.length > 1) {
          throw new RowError('The shop has several products with this name. Add the code.');
        }
        found = named[0];
      }

      // The type of a saved product is never changed by a file.
      const type = found
        ? typeOrOther(types, found.type)
        : resolveType(one(group.rows, 'type', 'types'), types, answers, input.defaultType, plan);
      const notes: string[] = [];
      let code = found?.code ?? group.code.toUpperCase();
      if (group.code && !found) {
        if (numeric) {
          code = `${type.prefix}-${codeKeyOf(group.code)}`;
          found = byCode.get(codeKeyOf(code));
          if (found) code = found.code;
          notes.push(`Code ${group.code} is saved as ${code}.`);
        }
        const problem = found ? null : codeProblem(code);
        if (problem) throw new RowError(`Code ${code}: ${problem}`);
      }
      const product = readProduct(group, type, found, notes);
      if (found || group.code) {
        const key = codeKeyOf(code);
        const before = usedInFile.get(key);
        if (before) throw new RowError(`${code} is also used in row ${before}.`);
        usedInFile.set(key, group.rows[0].row);
        plan.products.push({ ...product, code });
      } else {
        unnumbered.push({ product, prefix: type.prefix });
        plan.products.push(product);
      }
    } catch (error) {
      if (!(error instanceof RowError || error instanceof BadRequestException)) throw error;
      plan.errors.push({
        rows: group.rows.map(({ row }) => row),
        name: group.name || group.code,
        reason: error.message,
      });
    }
  }

  // A shop's own list is in its order: the first row gets the first number.
  const taken = new Map<string, string[]>();
  const allKeys = [...byCode.keys(), ...usedInFile.keys()];
  for (const { product, prefix } of unnumbered) {
    const keys = taken.get(prefix) ?? allKeys.filter((key) => key.startsWith(prefix));
    product.code = nextCode(prefix, keys);
    // Only the last number matters for the next one.
    taken.set(prefix, [codeKeyOf(product.code)]);
  }

  let room = PRODUCT_LIMITS.products - existing.length;
  plan.products = plan.products.filter((product) => {
    if (!product.isNew || room-- > 0) return true;
    plan.errors.push({
      rows: product.rows,
      name: product.name ?? product.code,
      reason: `A shop can have at most ${PRODUCT_LIMITS.products} products.`,
    });
    return false;
  });
  plan.errors.sort((a, b) => a.rows[0] - b.rows[0]);
  return plan;
}

interface Group {
  code: string;
  name: string;
  rows: ImportRow[];
  problem: string | null;
}

/** Rows of one product: the same code, or the same name without a code. */
function groupRows(rows: ImportRow[], errors: ImportPlan['errors']): Group[] {
  const groups = new Map<string, Group>();
  let last: Group | null = null;
  for (const row of rows) {
    const code = tidy(row.cells.code);
    const name = tidy(row.cells.name);
    const filled = Object.values({ ...row.cells, ...row.details }).some((cell) => tidy(cell));
    if (!filled) continue;
    if (!code && !name) {
      // Merged cells: only the first row of a product has its name.
      if (last && (tidy(row.cells.size) || tidy(row.cells.colour))) last.rows.push(row);
      else errors.push({ rows: [row.row], name: '', reason: 'There is no name or code.' });
      continue;
    }
    const key = code ? `code:${codeKeyOf(code) || code}` : `name:${name.toLowerCase()}`;
    const group = groups.get(key) ?? { code, name, rows: [], problem: null };
    groups.set(key, group);
    group.rows.push(row);
    group.name ||= name;
    if (name && !same(group.name, name)) {
      group.problem = `${code} is used for both "${group.name}" and "${name}".`;
    }
    if (code === DATE_CELL) group.problem = 'Excel changed this code to a date.';
    if (name === DATE_CELL) group.problem = 'Excel changed this name to a date.';
    last = group;
  }
  return [...groups.values()];
}

/** A value that belongs to the product, so its rows must agree on it. */
function one(rows: ImportRow[], column: ImportColumn, plural: string): string {
  const values = rows.map(({ cells }) => tidy(cells[column])).filter(Boolean);
  if (values.some((value) => !same(value, values[0]))) {
    throw new RowError(
      `The rows of this product have different ${plural}: ${[...new Set(values)].slice(0, 3).join(', ')}.`,
    );
  }
  return values[0] ?? '';
}

function readProduct(
  group: Group,
  type: ShopType,
  found: ExistingProduct | undefined,
  notes: string[],
): ImportProduct {
  const { rows, name } = group;
  if (!found && name.length < 2) throw new RowError('There is no name.');
  if (name.length > 80) throw new RowError('The name is longer than 80 letters.');

  const price = readMoney(one(rows, 'price', 'prices'), 'price');
  if (!found && price === null) throw new RowError('There is no price.');
  let offerPrice = readMoney(one(rows, 'offerPrice', 'offer prices'), 'offer price');
  const full = price ?? found?.price ?? 0;
  // Many lists repeat the price when there is no offer.
  if (offerPrice === full) offerPrice = null;
  checkPrices(full, offerPrice ?? found?.offerPrice ?? null);

  const description =
    rows.map(({ cells }) => (cells.description ?? '').trim()).find(Boolean) ?? null;
  if (description && description.length > 1_000) {
    throw new RowError('The description is longer than 1,000 letters.');
  }

  const attributes: Record<string, string> = {};
  for (const field of type.fields) {
    const value = rows.map(({ details }) => tidy(details[field.key])).find(Boolean);
    if (!value) continue;
    const kept = detailValue(field, value);
    if (kept) attributes[field.key] = kept;
    else notes.push(`${field.label} "${value.slice(0, 40)}" is left out: it is not on the list.`);
  }

  let variants = rows.flatMap((row) => readVariants(row, type, notes));
  if (!variants.length) {
    if (!found) {
      if (type.sizes.length !== 1) throw new RowError('There is no size.');
      variants = [{ colour: '', size: type.sizes[0] }];
    }
  }
  if (variants.length) variants = cleanVariants(variants);
  if (variants.length > PRODUCT_LIMITS.variants) {
    throw new RowError(`A product can have at most ${PRODUCT_LIMITS.variants} sizes and colours.`);
  }

  return {
    rows: rows.map(({ row }) => row),
    isNew: !found,
    code: '',
    type: type.id,
    name: name || null,
    description,
    price,
    offerPrice,
    attributes,
    variants,
    notes: [...new Set(notes)],
  };
}

const detailValue = (field: ProductField, value: string) =>
  field.options
    ? field.options.find((option) => same(option, value))
    : value.length <= 80 && value !== DATE_CELL
      ? value
      : undefined;

/** "₹1,450", "Rs. 1450/-" → paise. Null when the cell is empty or 0. */
export function readMoney(text: string, what: string): number | null {
  if (!text) return null;
  const digits = text
    .replace(/₹|\b(?:rs|inr|rupees?)\b\.?|\/-?$/gi, '')
    .replace(/\/-/g, '')
    .replace(/[,\s]/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(digits)) {
    throw new RowError(
      text === DATE_CELL
        ? `Excel changed this ${what} to a date.`
        : `"${text}" is not one ${what}.`,
    );
  }
  const paise = Math.round(Number(digits) * 100);
  if (paise === 0) return null;
  if (paise < 100 || paise > 100_000_000)
    throw new RowError(`The ${what} ${text} is not possible.`);
  return paise;
}

type Stock = Pick<VariantInput, 'inStock' | 'count'>;

/** "12", "5 pcs", "yes", "sold out". An empty cell says nothing. */
function readStock(text: string): Stock {
  const said = text.toLowerCase();
  if (!said) return {};
  const count = /^(\d{1,4})(?:\.0+)?(?: ?(?:pcs?|pieces?|nos?))?$/.exec(said);
  if (count) return { count: Number(count[1]) };
  if (/^(?:y|yes|true|in ?stock|available|ok)$/.test(said)) return { inStock: true };
  if (/^(?:n|no|nil|false|out of stock|out|sold ?out|not available|-)$/.test(said)) {
    return { inStock: false };
  }
  throw new RowError(`Stock "${text}" is not clear. Use a number, yes or no.`);
}

const listOf = (text: string) =>
  text
    .split(/[,;|/\n]+/)
    .map(tidy)
    .filter(Boolean);

/** The sizes and colours of one row, each colour in each size. */
function readVariants(row: ImportRow, type: ShopType, notes: string[]): VariantInput[] {
  const colourText = (row.cells.colour ?? '').trim();
  const sizeText = (row.cells.size ?? '').trim();
  const stockText = tidy(row.cells.stock);
  if (colourText === DATE_CELL) throw new RowError('Excel changed this colour to a date.');
  // "4-5" typed into Excel becomes 4 May.
  if (sizeText === DATE_CELL || /^\d{1,2}-[a-z]{3}$/i.test(sizeText)) {
    throw new RowError('Excel changed this size to a date. Format the column as Text.');
  }

  const colours = listOf(colourText);
  let sizes = readSizes(sizeText, type);
  if (!sizes.length) {
    if (!colours.length && !stockText) return [];
    if (type.sizes.length !== 1) throw new RowError('There is no size.');
    sizes = [type.sizes[0]];
  }
  if (colours.some((colour) => colour.length > 40)) throw new RowError('The colour is too long.');
  const long = sizes.find((size) => size.length > 20);
  if (long) throw new RowError(`Size "${long}" is too long.`);

  // "5, 3, 2" beside "S, M, L": one number for each size.
  const each = stockText.split(/\s*[,;|/]\s*/);
  if (colours.length <= 1 && sizes.length > 1 && each.length === sizes.length) {
    return sizes.map((size, index) => ({
      colour: colours[0] ?? '',
      size,
      ...readStock(each[index]),
    }));
  }
  let stock = readStock(stockText);
  const several = sizes.length * Math.max(1, colours.length) > 1;
  if (several && stock.count) {
    notes.push(`${stock.count} pieces for several sizes: marked in stock, without a count.`);
    stock = { inStock: true };
  }
  return (colours.length ? colours : ['']).flatMap((colour) =>
    sizes.map((size) => ({ colour, size, ...stock })),
  );
}

/** "S, M, L", "S-XL", "S M L", "28 to 34". */
function readSizes(text: string, type: ShopType): string[] {
  const known = (size: string) =>
    type.sizes.find((item) => same(item, normaliseSize(size)) || same(item, `${size} years`));
  return listOf(text).flatMap((part) => {
    const exact = known(part);
    if (exact) return [exact];
    const range = /^(\S+?)(?: ?- ?| to )(\S+)$/i.exec(part);
    const from = range ? type.sizes.findIndex((size) => size === known(range[1])) : -1;
    const to = range ? type.sizes.findIndex((size) => size === known(range[2])) : -1;
    if (from >= 0 && to > from) return type.sizes.slice(from, to + 1);
    const words = part.split(' ').map(known);
    if (words.length > 1 && words.every((word) => word !== undefined)) return words;
    return [normaliseSize(part)];
  });
}

/** Letters only, without the plural: "Men's Shirts" → "menshirt". */
const typeKey = (text: string) =>
  text
    .toLowerCase()
    .replace(/'s\b|’s\b/g, '')
    .split(/[^a-z0-9]+/)
    .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word))
    .join('');

function resolveType(
  text: string,
  types: ShopType[],
  answers: Map<string, string>,
  defaultType: string | null,
  plan: ImportPlan,
): ShopType {
  const wanted = text ? answers.get(text.toLowerCase()) : defaultType;
  const key = typeKey(text);
  const type = wanted
    ? types.find((candidate) => candidate.id === wanted)
    : text
      ? (types.find((item) => typeKey(item.label) === key || item.id === text.toLowerCase()) ??
        types.find((item) => typeKey(`${item.group ?? ''} ${item.label}`) === key) ??
        types.find((item) => item.label.split(' or ').some((part) => typeKey(part) === key)))
      : undefined;
  if (!type) {
    if (!text) throw new RowError('There is no product type.');
    if (!plan.unknownTypes.some((name) => same(name, text))) plan.unknownTypes.push(text);
    throw new RowError(`"${text}" is not one of your product types.`);
  }
  if (!type.enabled) {
    throw new RowError(`${type.label} is switched off in your product types.`);
  }
  return type;
}
