import { HttpException, Injectable, Optional } from '@nestjs/common';
import type { Hotel } from '../../generated/prisma-mongo';
import {
  ProductRepository,
  type ProductData,
  type VariantData,
} from '../../prisma/mongo/repositories/product.repository';
import { ProductSearchQueue } from '../product-search-queue';
import { planImport, type ImportPlan, type ImportProduct, type ImportRow } from './import';
import { codeKeyOf, codeProblem } from './product-types';
import {
  checkPrices,
  cleanAttributes,
  cleanVariants,
  offeredType,
  PRODUCT_LIMITS,
  ProductsService,
  readAttributes,
  stockOf,
} from './products.service';

export type ImportItem = Omit<ImportProduct, 'rows' | 'notes'>;

export interface ImportResult {
  code: string;
  status: 'created' | 'updated' | 'skipped' | 'failed';
  reason?: string;
}

/** Updates saved at the same time; each takes several database calls. */
const PARALLEL = 5;

/** Brings a shop's own product list in, in batches. */
@Injectable()
export class ProductImportService {
  constructor(
    private readonly products: ProductsService,
    private readonly store: ProductRepository,
    @Optional() private readonly search?: ProductSearchQueue,
  ) {}

  /** What an import would do. Saves nothing. */
  async check(
    shop: Pick<Hotel, 'id'>,
    input: {
      rows: ImportRow[];
      defaultType: string | null;
      typeNames: Record<string, string>;
    },
  ): Promise<ImportPlan> {
    const [types, existing] = await Promise.all([
      this.products.types(shop.id),
      this.store.list(shop.id),
    ]);
    const plan = planImport({ ...input, types, existing });
    const ids = new Map(existing.map((product) => [product.codeKey, product.id]));
    const known = plan.products.filter((item) => !item.isNew && item.variants.length);
    const saved = known.length ? await this.store.variants(shop.id) : [];
    for (const item of known) {
      const id = ids.get(codeKeyOf(item.code));
      const { problem } = matchColours(
        item.variants,
        saved.filter((variant) => variant.productId === id),
      );
      if (problem) item.notes.push(`Can't be updated: ${problem}`);
    }
    return plan;
  }

  /**
   * Saves one batch from `check`. Sending a batch again changes nothing more:
   * every product already has its code, and one that is there with the same
   * name was saved by the first try.
   */
  async save(
    shop: Pick<Hotel, 'id'>,
    input: { items: ImportItem[]; existing: 'skip' | 'update'; active: boolean },
  ): Promise<ImportResult[]> {
    const saved = new Map((await this.store.list(shop.id)).map((item) => [item.codeKey, item]));
    const types = await this.products.types(shop.id);
    const results = new Map<ImportItem, ImportResult>();
    const set = (item: ImportItem, status: ImportResult['status'], reason?: string) =>
      results.set(item, { code: item.code, status, ...(reason ? { reason } : {}) });

    const fresh: Array<{ item: ImportItem; product: ProductData; variants: VariantData[] }> = [];
    const updates: Array<{ item: ImportItem; id: string }> = [];
    let room = PRODUCT_LIMITS.products - saved.size;

    for (const item of input.items) {
      const found = saved.get(codeKeyOf(item.code));
      if (found && item.isNew) {
        if (found.name === item.name) set(item, 'created');
        else set(item, 'failed', TAKEN);
      } else if (found) {
        if (input.existing === 'update') updates.push({ item, id: found.id });
        else set(item, 'skipped');
      } else if (!item.isNew) {
        set(item, 'failed', 'This product was deleted meanwhile.');
      } else if (room-- <= 0) {
        set(item, 'failed', `A shop can have at most ${PRODUCT_LIMITS.products} products.`);
      } else {
        try {
          fresh.push({ item, ...newProduct(item, offeredType(types, item.type), input.active) });
        } catch (error) {
          set(item, 'failed', reasonOf(error));
        }
      }
    }

    if (fresh.length) {
      const taken = new Set(await this.store.createMany(shop.id, fresh));
      fresh.forEach(({ item }, index) => {
        if (taken.has(index)) set(item, 'failed', TAKEN);
        else set(item, 'created');
      });
    }

    for (let start = 0; start < updates.length; start += PARALLEL) {
      await Promise.all(
        updates.slice(start, start + PARALLEL).map(async ({ item, id }) => {
          try {
            await this.update(shop, id, item);
            set(item, 'updated');
          } catch (error) {
            set(item, 'failed', reasonOf(error));
          }
        }),
      );
    }
    if (fresh.length) await this.search?.changed(shop.id);
    return input.items.map((item) => results.get(item) as ImportResult);
  }

  /** What the file leaves empty, and sizes it does not list, stay as they are. */
  private async update(shop: Pick<Hotel, 'id'>, id: string, item: ImportItem): Promise<void> {
    const current = await this.products.get(shop, id);
    const key = (variant: { colour: string; size: string }) =>
      `${variant.colour}|${variant.size}`.toLowerCase();
    const { variants, problem } = matchColours(item.variants, current.variants);
    if (problem) throw new HttpException(`Not updated: ${problem}`, 400);
    const listed = new Map(cleanIfAny(variants).map((variant) => [key(variant), variant]));
    const kept = current.variants.map(({ colour, size }) => {
      const { inStock, count } = listed.get(key({ colour, size })) ?? {};
      listed.delete(key({ colour, size }));
      return { colour, size, inStock, count };
    });
    await this.products.update(shop, id, {
      ...(item.name ? { name: item.name } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(item.price !== null ? { price: item.price } : {}),
      ...(item.offerPrice !== null ? { offerPrice: item.offerPrice } : {}),
      ...(Object.keys(item.attributes).length
        ? { attributes: { ...readAttributes(current.attributes), ...item.attributes } }
        : {}),
      ...(item.variants.length ? { variants: [...kept, ...listed.values()] } : {}),
    });
  }
}

const TAKEN = 'This code was taken meanwhile. Check the file again.';

/**
 * Stock lists often have no colour column: a product saved in one colour needs
 * none. The saved spelling wins, so "blue" does not become a second colour.
 */
function matchColours(
  variants: ImportItem['variants'],
  saved: Array<{ colour: string }>,
): { variants: ImportItem['variants']; problem?: string } {
  const colours = [...new Set(saved.map((variant) => variant.colour))];
  const named = colours.filter(Boolean);
  if (colours.length && !named.length && variants.some((variant) => variant.colour)) {
    return { variants, problem: 'it is saved without colours. Add them to the product first.' };
  }
  if (named.length > 1 && variants.some((variant) => !variant.colour)) {
    const list = named.join(', ');
    return { variants, problem: `it comes in ${list}. Add a colour column that says which one.` };
  }
  return {
    variants: variants.map((variant) => ({
      ...variant,
      colour: variant.colour
        ? (named.find((name) => name.toLowerCase() === variant.colour.toLowerCase()) ??
          variant.colour)
        : (named[0] ?? ''),
    })),
  };
}

const cleanIfAny = (variants: ImportItem['variants']) =>
  variants.length ? cleanVariants(variants) : [];

function reasonOf(error: unknown): string {
  if (error instanceof HttpException) return error.message;
  throw error;
}

/** Checked again here: the batch comes from the browser. */
function newProduct(
  item: ImportItem,
  type: ReturnType<typeof offeredType>,
  active: boolean,
): { product: ProductData; variants: VariantData[] } {
  const problem =
    codeProblem(item.code) ??
    (!item.name ? 'There is no name.' : item.price === null ? 'There is no price.' : null);
  if (problem || !item.name || item.price === null) {
    throw new HttpException(problem ?? 'Not complete.', 400);
  }
  checkPrices(item.price, item.offerPrice);
  return {
    product: {
      code: item.code.toUpperCase(),
      codeKey: codeKeyOf(item.code),
      type: type.id,
      name: item.name,
      description: item.description,
      price: item.price,
      offerPrice: item.offerPrice,
      photoFileIds: [],
      photoColours: [],
      attributes: cleanAttributes(type, item.attributes),
      sizeChart: [],
      active,
    },
    variants: cleanVariants(item.variants).map((variant, sortOrder) => ({
      colour: variant.colour,
      size: variant.size,
      sortOrder,
      ...stockOf(variant, { inStock: true, count: null }),
    })),
  };
}
