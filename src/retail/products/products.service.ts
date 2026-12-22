import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Hotel,
  PhotoColour,
  Product,
  ProductVariant,
  SizeChartRow,
  StoredFile,
} from '../../generated/prisma-mongo';
import { ConfigService } from '../../config/config.service';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { ProductSearchQueue } from '../product-search-queue';
import {
  isDuplicate,
  ProductRepository,
  type ProductData,
  type VariantData,
} from '../../prisma/mongo/repositories/product.repository';
import {
  codeKeyOf,
  codeProblem,
  DEFAULT_TYPES,
  isAvailable,
  normaliseSize,
  prefixProblem,
  typeOrOther,
  typesOf,
  type CustomType,
  type ShopType,
} from './product-types';
import { photoChoices } from '../product-photo';

export const PRODUCT_LIMITS = {
  products: 2_000,
  photos: 8,
  variants: 100,
  sizeRows: 20,
  ownTypes: 30,
  typeSizes: 30,
  pageSize: 50,
} as const;

const FIRST_NUMBER = 101;

export interface VariantInput {
  colour: string;
  size: string;
  /** Left out for an existing variant: its stock stays as it is. */
  inStock?: boolean;
  count?: number | null;
}

export interface ProductInput {
  /** Empty or missing: the next code for the type. */
  code?: string | null;
  type: string;
  name: string;
  description: string | null;
  price: number;
  offerPrice: number | null;
  photoFileIds: string[];
  /** Which colour a photo shows. Photos may be left out. */
  photoColours: PhotoColour[];
  attributes: Record<string, string>;
  sizeChart: SizeChartRow[];
  active: boolean;
  variants: VariantInput[];
}

export interface StockChange {
  variantId: string;
  inStock?: boolean;
  count?: number | null;
}

export interface ProductQuery {
  q?: string;
  type?: string;
  stock?: 'in' | 'out';
  page: number;
}

export type OwnTypeInput = Omit<CustomType, 'id'>;

export type ShopProduct = Product & { variants: ProductVariant[] };
/** A product as the assistant reads it, with what its type means. */
export type CatalogueProduct = ShopProduct & { typeInfo: ShopType };

/** A shop's catalogue, as the owner edits it and as the assistant reads it. */
@Injectable()
export class ProductsService {
  constructor(
    private readonly products: ProductRepository,
    private readonly files: ContentRepository,
    private readonly config: ConfigService,
    /** Keeps search by meaning up to date; tests leave it out. */
    @Optional() private readonly search?: ProductSearchQueue,
  ) {}

  /** What the product form needs before anything is typed. */
  async setup(shop: Pick<Hotel, 'id'>) {
    const [charts, types, used] = await Promise.all([
      this.products.sizeCharts(shop.id),
      this.types(shop.id),
      this.products.codesAndTypes(shop.id),
    ]);
    const keys = used.map((product) => product.codeKey);
    return {
      types: types.map((type) => ({
        ...type,
        nextCode: nextCode(type.prefix, keys),
        products: used.filter((product) => product.type === type.id).length,
      })),
      sizeCharts: types.map((type) => ({
        type: type.id,
        rows: charts.find((chart) => chart.type === type.id)?.rows ?? [],
      })),
      limits: PRODUCT_LIMITS,
    };
  }

  async list(shop: Pick<Hotel, 'id'>, query: ProductQuery) {
    const all = await this.all(shop.id);
    const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const key = codeKeyOf(query.q ?? '');
    const found = all.filter((product) => {
      if (query.type && product.type !== query.type) return false;
      if (query.stock && product.variants.some(isAvailable) !== (query.stock === 'in'))
        return false;
      if (!words.length) return true;
      if (key && product.codeKey.includes(key)) return true;
      const colours = product.variants.map((variant) => variant.colour).join(' ');
      const text = `${product.name} ${colours}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    const start = (query.page - 1) * PRODUCT_LIMITS.pageSize;
    const page = found.slice(start, start + PRODUCT_LIMITS.pageSize);
    return {
      products: await this.views(shop.id, page),
      total: found.length,
      page: query.page,
      pageSize: PRODUCT_LIMITS.pageSize,
      /** Before any filter, to tell "no products yet" from "nothing found". */
      shopTotal: all.length,
    };
  }

  async get(shop: Pick<Hotel, 'id'>, id: string) {
    const product = await this.require(shop.id, id);
    const variants = await this.products.variants(shop.id, [id]);
    return (await this.views(shop.id, [{ ...product, variants }]))[0];
  }

  async create(shop: Pick<Hotel, 'id'>, input: ProductInput) {
    if ((await this.products.count(shop.id)) >= PRODUCT_LIMITS.products) {
      throw new BadRequestException(`A shop can have at most ${PRODUCT_LIMITS.products} products.`);
    }
    const { variants: variantInput, code, ...rest } = input;
    const variants = cleanVariants(variantInput);
    checkPrices(input.price, input.offerPrice);
    await this.checkPhotos(shop.id, input.photoFileIds);
    const type = offeredType(await this.types(shop.id), input.type);
    const data = {
      ...rest,
      photoColours: cleanPhotoColours(input.photoFileIds, input.photoColours),
      attributes: cleanAttributes(type, input.attributes),
    };

    const product = code?.trim()
      ? await this.createWithCode(shop.id, data, code.trim())
      : await this.createNumbered(shop.id, data, type.prefix);
    try {
      await this.products.createVariants(
        shop.id,
        product.id,
        variants.map((variant, sortOrder) => ({
          colour: variant.colour,
          size: variant.size,
          sortOrder,
          ...stockOf(variant, { inStock: true, count: null }),
        })),
      );
    } catch (error) {
      // A product without sizes would be answered as sold out.
      await this.products.delete(shop.id, product.id);
      throw error;
    }
    await this.files.markLinked(input.photoFileIds);
    await this.search?.changed(shop.id);
    return this.get(shop, product.id);
  }

  async update(shop: Pick<Hotel, 'id'>, id: string, patch: Partial<ProductInput>) {
    const current = await this.require(shop.id, id);
    const { variants, code, attributes, ...rest } = patch;
    checkPrices(
      patch.price ?? current.price,
      patch.offerPrice !== undefined ? patch.offerPrice : current.offerPrice,
    );
    if (patch.photoFileIds) await this.checkPhotos(shop.id, patch.photoFileIds);
    const cleaned = variants ? cleanVariants(variants) : null;

    const data: Partial<ProductData> = { ...rest };
    if (patch.photoColours) {
      data.photoColours = cleanPhotoColours(
        patch.photoFileIds ?? current.photoFileIds,
        patch.photoColours,
      );
    }
    if (attributes || patch.type) {
      const types = await this.types(shop.id);
      // A product may keep a type that was switched off, not move to one.
      const type =
        patch.type && patch.type !== current.type
          ? offeredType(types, patch.type)
          : typeOrOther(types, current.type);
      data.attributes = cleanAttributes(type, attributes ?? readAttributes(current.attributes));
    }
    if (code?.trim() && code.trim() !== current.code) {
      Object.assign(data, await this.freeCode(shop.id, code.trim(), id));
    }
    try {
      await this.products.update(id, data);
    } catch (error) {
      if (isDuplicate(error)) throw codeTaken(data.code ?? current.code);
      throw error;
    }
    if (cleaned) await this.saveVariants(shop.id, id, cleaned);
    if (patch.photoFileIds) await this.files.markLinked(patch.photoFileIds);
    await this.search?.changed(shop.id);
    return this.get(shop, id);
  }

  async setStock(shop: Pick<Hotel, 'id'>, id: string, changes: StockChange[]) {
    const product = await this.require(shop.id, id);
    const current = new Map(
      (await this.products.variants(shop.id, [id])).map((variant) => [variant.id, variant]),
    );
    if (changes.some((change) => !current.has(change.variantId))) {
      throw new NotFoundException('This size is no longer on the product. Refresh the page.');
    }
    for (const change of changes) {
      const before = current.get(change.variantId) as ProductVariant;
      await this.products.updateVariant(shop.id, id, change.variantId, stockOf(change, before));
    }
    return { code: product.code, product: await this.get(shop, id) };
  }

  /** Every product's code, to match photos by their file name, and its colours. */
  async codes(shop: Pick<Hotel, 'id'>) {
    return (await this.all(shop.id)).map((product) => ({
      id: product.id,
      code: product.code,
      name: product.name,
      photos: product.photoFileIds.length,
      colours: [...new Set(product.variants.map((variant) => variant.colour).filter(Boolean))],
    }));
  }

  /**
   * After the photos it has, so two people adding photos keep both. A photo
   * may be marked with one of the product's colours; a new colour needs its
   * sizes, so it is added in the product form.
   */
  async addPhotos(
    shop: Pick<Hotel, 'id'>,
    id: string,
    photoFileIds: string[],
    photoColours: PhotoColour[] = [],
  ) {
    const product = await this.require(shop.id, id);
    const added = photoFileIds.filter((fileId) => !product.photoFileIds.includes(fileId));
    await this.checkPhotos(shop.id, photoFileIds);
    if (
      added.length &&
      !(await this.products.addPhotos(shop.id, id, added, PRODUCT_LIMITS.photos))
    ) {
      throw new ConflictException(
        `${product.code} can have at most ${PRODUCT_LIMITS.photos} photos.`,
      );
    }
    await this.files.markLinked(photoFileIds);
    if (photoColours.length) {
      const own = new Map(
        (await this.products.variants(shop.id, [id]))
          .map((variant) => variant.colour)
          .filter(Boolean)
          .map((colour) => [colour.toLowerCase(), colour] as const),
      );
      const marks = cleanPhotoColours(photoFileIds, photoColours).flatMap((mark) => {
        const colour = own.get(mark.colour.toLowerCase());
        return colour ? [{ fileId: mark.fileId, colour }] : [];
      });
      if (marks.length) {
        const current = await this.require(shop.id, id);
        const kept = current.photoColours.filter(
          (mark) => !marks.some((next) => next.fileId === mark.fileId),
        );
        await this.products.update(id, { photoColours: [...kept, ...marks] });
      }
    }
    return { code: product.code, added: added.length };
  }

  async delete(shop: Pick<Hotel, 'id'>, id: string) {
    const product = await this.require(shop.id, id);
    await this.products.delete(shop.id, id);
    await this.search?.changed(shop.id);
    return { code: product.code, name: product.name };
  }

  // ── The shop's product types ────────────────────────────────────────

  async types(shopId: string): Promise<ShopType[]> {
    return typesOf(await this.products.types(shopId));
  }

  async switchType(shop: Pick<Hotel, 'id'>, id: string, enabled: boolean) {
    const types = await this.types(shop.id);
    const type = types.find((candidate) => candidate.id === id);
    if (!type) throw new NotFoundException('Product type not found.');
    if (!enabled && !types.some((other) => other.enabled && other.id !== id)) {
      throw new BadRequestException('Keep at least one product type on.');
    }
    await this.products.startTypes(shop.id, DEFAULT_TYPES);
    await this.products.setTypeEnabled(shop.id, id, enabled);
    return this.setup(shop);
  }

  async createType(shop: Pick<Hotel, 'id'>, input: OwnTypeInput) {
    const types = await this.types(shop.id);
    if (types.filter((type) => type.custom).length >= PRODUCT_LIMITS.ownTypes) {
      throw new BadRequestException(
        `A shop can have at most ${PRODUCT_LIMITS.ownTypes} types of its own.`,
      );
    }
    const id = `own_${randomUUID().slice(0, 8)}`;
    const type = { id, ...cleanType(types, input) };
    await this.products.startTypes(shop.id, DEFAULT_TYPES);
    if (!(await this.products.addType(shop.id, type))) throw prefixTaken(type.prefix);
    return { id, setup: await this.setup(shop) };
  }

  async updateType(shop: Pick<Hotel, 'id'>, id: string, input: OwnTypeInput) {
    const types = await this.types(shop.id);
    ownType(types, id);
    await this.products.updateType(
      shop.id,
      id,
      cleanType(
        types.filter((type) => type.id !== id),
        input,
      ),
    );
    return this.setup(shop);
  }

  async deleteType(shop: Pick<Hotel, 'id'>, id: string) {
    const types = await this.types(shop.id);
    const type = ownType(types, id);
    const used = (await this.products.codesAndTypes(shop.id)).filter((item) => item.type === id);
    if (used.length) {
      throw new ConflictException(
        `${type.label} still has ${used.length} product${used.length === 1 ? '' : 's'}. ` +
          'Change their type or delete them first, or switch the type off.',
      );
    }
    if (!types.some((other) => other.enabled && other.id !== id)) {
      throw new BadRequestException('Keep at least one product type on.');
    }
    await this.products.deleteType(shop.id, id);
    return { name: type.label, setup: await this.setup(shop) };
  }

  async setSizeChart(shop: Pick<Hotel, 'id'>, typeId: string, rows: SizeChartRow[]) {
    const type = (await this.types(shop.id)).find((candidate) => candidate.id === typeId);
    if (!type) throw new NotFoundException('Product type not found.');
    if (rows.length && !type.chart) {
      throw new BadRequestException(`${type.label} has no body measurements.`);
    }
    await this.products.setSizeChart(shop.id, typeId, cleanChart(rows));
    return this.setup(shop);
  }

  // ── Read by the assistant ───────────────────────────────────────────

  /** Everything customers may be told about: hidden products are left out. */
  async visible(shopId: string): Promise<CatalogueProduct[]> {
    const [products, types] = await Promise.all([this.all(shopId), this.types(shopId)]);
    return products
      .filter((product) => product.active)
      .map((product) => ({ ...product, typeInfo: typeOrOther(types, product.type) }));
  }

  /** The product's own chart, else the shop's chart for its type. */
  async chartFor(
    product: Pick<Product, 'hotelId' | 'type' | 'sizeChart'>,
  ): Promise<SizeChartRow[]> {
    if (product.sizeChart.length) return product.sizeChart;
    const charts = await this.products.sizeCharts(product.hotelId);
    return charts.find((chart) => chart.type === product.type)?.rows ?? [];
  }

  /** One photo of each product, by product id: in this colour when there is one. */
  async photoUrls(
    shopId: string,
    products: ShopProduct[],
    colour: string | null = null,
  ): Promise<Map<string, { url: string; otherColour: boolean }>> {
    const photos = await this.photos(shopId, products);
    return new Map(
      products.flatMap((product) => {
        const choice = photoChoices(product, colour).find(({ fileId }) => photos.has(fileId));
        const file = choice && photos.get(choice.fileId);
        if (!choice || !file) return [];
        const url = this.config.mediaUrl(file.id, file.originalName);
        return [[product.id, { url, otherColour: choice.otherColour }] as const];
      }),
    );
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async all(shopId: string): Promise<ShopProduct[]> {
    const [products, variants] = await Promise.all([
      this.products.list(shopId),
      this.products.variants(shopId),
    ]);
    const byProduct = new Map<string, ProductVariant[]>();
    for (const variant of variants) {
      const list = byProduct.get(variant.productId);
      if (list) list.push(variant);
      else byProduct.set(variant.productId, [variant]);
    }
    return products.map((product) => ({ ...product, variants: byProduct.get(product.id) ?? [] }));
  }

  private async views(shopId: string, products: ShopProduct[]) {
    const photos = await this.photos(shopId, products);
    return products.map((product) => ({
      id: product.id,
      code: product.code,
      type: product.type,
      name: product.name,
      description: product.description,
      price: product.price,
      offerPrice: product.offerPrice,
      attributes: readAttributes(product.attributes),
      sizeChart: product.sizeChart,
      active: product.active,
      photos: product.photoFileIds.flatMap((id) => {
        const file = photos.get(id);
        if (!file) return [];
        const colour = product.photoColours.find((mark) => mark.fileId === id)?.colour ?? null;
        return [{ fileId: id, url: this.config.mediaUrl(id, file.originalName), colour }];
      }),
      variants: product.variants.map(({ id, colour, size, inStock, count }) => ({
        id,
        colour,
        size,
        inStock,
        count,
      })),
      updatedAt: product.updatedAt,
    }));
  }

  private async photos(shopId: string, products: Product[]): Promise<Map<string, StoredFile>> {
    const ids = [...new Set(products.flatMap((product) => product.photoFileIds))];
    return new Map((await this.files.listFiles(shopId, ids)).map((file) => [file.id, file]));
  }

  private async require(shopId: string, id: string): Promise<Product> {
    const product = await this.products.find(shopId, id);
    if (!product) throw new NotFoundException('Product not found.');
    return product;
  }

  private async checkPhotos(shopId: string, ids: string[]): Promise<void> {
    const files = await this.files.listFiles(shopId, ids);
    const images = new Set(files.filter((file) => file.kind === 'image').map((file) => file.id));
    if (new Set(ids).size !== ids.length || ids.some((id) => !images.has(id))) {
      throw new BadRequestException('A photo is missing. Upload it again.');
    }
  }

  /** The code is checked here as well as by the index, for a clear message. */
  private async freeCode(shopId: string, code: string, ownId?: string) {
    const problem = codeProblem(code);
    if (problem) throw new BadRequestException(problem);
    const codeKey = codeKeyOf(code);
    const taken = await this.products.findByCodeKey(shopId, codeKey);
    if (taken && taken.id !== ownId) throw codeTaken(code, taken.name);
    return { code: code.toUpperCase(), codeKey };
  }

  private async createWithCode(
    shopId: string,
    data: Omit<ProductData, 'code' | 'codeKey'>,
    code: string,
  ): Promise<Product> {
    const codes = await this.freeCode(shopId, code);
    try {
      return await this.products.create(shopId, { ...data, ...codes });
    } catch (error) {
      if (isDuplicate(error)) throw codeTaken(code);
      throw error;
    }
  }

  /** Two products added at the same moment may want the same number. */
  private async createNumbered(
    shopId: string,
    data: Omit<ProductData, 'code' | 'codeKey'>,
    prefix: string,
  ): Promise<Product> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = nextCode(prefix, await this.products.codeKeys(shopId, prefix));
      try {
        return await this.products.create(shopId, { ...data, code, codeKey: codeKeyOf(code) });
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
    }
    throw new ConflictException('Could not pick a code just now. Try again.');
  }

  /**
   * Matches by colour and size, so a saved form keeps the stock it did not
   * change, even when staff updated it meanwhile.
   */
  private async saveVariants(shopId: string, productId: string, next: VariantInput[]) {
    const current = await this.products.variants(shopId, [productId]);
    const byKey = new Map(current.map((variant) => [variantKey(variant), variant]));
    const added: VariantData[] = [];
    for (const [sortOrder, variant] of next.entries()) {
      const before = byKey.get(variantKey(variant));
      byKey.delete(variantKey(variant));
      if (before) {
        const stock =
          variant.inStock === undefined && variant.count === undefined
            ? {}
            : stockOf(variant, before);
        await this.products.updateVariant(shopId, productId, before.id, {
          colour: variant.colour,
          size: variant.size,
          sortOrder,
          ...stock,
        });
      } else {
        added.push({
          colour: variant.colour,
          size: variant.size,
          sortOrder,
          ...stockOf(variant, { inStock: true, count: null }),
        });
      }
    }
    await this.products.createVariants(shopId, productId, added);
    await this.products.deleteVariants(
      shopId,
      productId,
      [...byKey.values()].map((variant) => variant.id),
    );
  }
}

// ── Pure helpers ────────────────────────────────────────────────────────

const variantKey = (variant: { colour: string; size: string }) =>
  `${variant.colour}|${variant.size}`.toLowerCase();

/**
 * Switch and count always agree: no pieces left means sold out, and switching
 * a sold-out size back on forgets the old zero.
 */
export function stockOf(
  change: { inStock?: boolean; count?: number | null },
  before: { inStock: boolean; count: number | null },
): { inStock: boolean; count: number | null } {
  const count = change.count !== undefined ? change.count : before.count;
  if (change.inStock === undefined) {
    if (change.count === undefined || change.count === null)
      return { inStock: before.inStock, count };
    return { inStock: change.count > 0, count };
  }
  if (!change.inStock) return { inStock: false, count };
  if (change.count === 0) return { inStock: false, count: 0 };
  return { inStock: true, count: count === 0 ? null : count };
}

export function cleanVariants(variants: VariantInput[]): VariantInput[] {
  const cleaned = variants.map((variant) => ({
    ...variant,
    colour: variant.colour.trim().replace(/\s+/g, ' '),
    size: normaliseSize(variant.size),
  }));
  if (!cleaned.length) throw new BadRequestException('Add at least one size.');
  if (new Set(cleaned.map(variantKey)).size !== cleaned.length) {
    throw new BadRequestException('The same colour and size is listed twice.');
  }
  if (cleaned.some((variant) => variant.colour) && cleaned.some((variant) => !variant.colour)) {
    throw new BadRequestException('Give every size a colour, or none of them.');
  }
  return cleaned;
}

/** One colour for each photo, and only for photos the product has. */
function cleanPhotoColours(photoIds: string[], marks: PhotoColour[]): PhotoColour[] {
  return photoIds.flatMap((fileId) => {
    const colour = marks
      .find((mark) => mark.fileId === fileId)
      ?.colour.trim()
      .replace(/\s+/g, ' ');
    return colour ? [{ fileId, colour }] : [];
  });
}

export function checkPrices(price: number, offerPrice: number | null): void {
  if (offerPrice !== null && offerPrice >= price) {
    throw new BadRequestException('The offer price must be lower than the price.');
  }
}

/** The next free number after this prefix. */
export function nextCode(prefix: string, codeKeys: string[]): string {
  const last = codeKeys
    .filter((key) => key.startsWith(prefix) && /^\d{1,6}$/.test(key.slice(prefix.length)))
    .reduce((top, key) => Math.max(top, Number(key.slice(prefix.length))), FIRST_NUMBER - 1);
  return `${prefix}-${last + 1}`;
}

/** A type for a new product: it must be one the shop has switched on. */
export function offeredType(types: ShopType[], id: string): ShopType {
  const type = types.find((candidate) => candidate.id === id);
  if (!type) throw new BadRequestException('Pick a product type from the list.');
  if (!type.enabled) {
    throw new BadRequestException(`${type.label} is switched off in your product types.`);
  }
  return type;
}

function ownType(types: ShopType[], id: string): ShopType {
  const type = types.find((candidate) => candidate.custom && candidate.id === id);
  if (!type) throw new NotFoundException('Product type not found.');
  return type;
}

function cleanType(others: ShopType[], input: OwnTypeInput): OwnTypeInput {
  const name = input.name.trim().replace(/\s+/g, ' ');
  const prefix = input.prefix.trim().toUpperCase();
  const sizes = [...new Set(input.sizes.map(normaliseSize))];
  const problem = prefixProblem(prefix);
  if (problem) throw new BadRequestException(problem);
  if (others.some((type) => type.label.toLowerCase() === name.toLowerCase())) {
    throw new ConflictException(`There is already a type called ${name}.`);
  }
  if (others.some((type) => type.prefix === prefix)) throw prefixTaken(prefix);
  return { name, prefix, sizes, chart: input.chart };
}

function prefixTaken(prefix: string): ConflictException {
  return new ConflictException(`${prefix} is already used by another type. Pick other letters.`);
}

/** Keeps only the fields this type has, and only answers on its lists. */
export function cleanAttributes(type: ShopType, attributes: Record<string, string>) {
  const cleaned: Record<string, string> = {};
  for (const field of type.fields) {
    const value = attributes[field.key]?.trim();
    if (!value) continue;
    if (field.options && !field.options.includes(value)) {
      throw new BadRequestException(`Pick ${field.label.toLowerCase()} from the list.`);
    }
    cleaned[field.key] = value;
  }
  return cleaned;
}

export function readAttributes(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export function cleanChart(rows: SizeChartRow[]): SizeChartRow[] {
  const cleaned = rows.map((row) => ({ ...row, size: normaliseSize(row.size) }));
  if (new Set(cleaned.map((row) => row.size.toLowerCase())).size !== cleaned.length) {
    throw new BadRequestException('The same size is in the chart twice.');
  }
  for (const row of cleaned) {
    for (const [min, max] of [
      [row.bustMin, row.bustMax],
      [row.waistMin, row.waistMax],
      [row.hipMin, row.hipMax],
    ]) {
      if (min !== null && max !== null && min > max) {
        throw new BadRequestException(`Size ${row.size}: "from" must not be more than "to".`);
      }
    }
  }
  return cleaned;
}

function codeTaken(code: string, name?: string): ConflictException {
  return new ConflictException({
    code: 'code_taken',
    message: `${code.toUpperCase()} is already used${name ? ` by ${name}` : ''}. Pick another code.`,
  });
}
