import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type CustomProductType,
  type PhotoColour,
  type Product,
  type ProductVariant,
  type ShopProductTypes,
  type SizeChart,
  type SizeChartRow,
} from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const newId = () => randomUUID().replace(/-/g, '');

export interface ProductData {
  code: string;
  codeKey: string;
  type: string;
  name: string;
  description: string | null;
  price: number;
  offerPrice: number | null;
  photoFileIds: string[];
  photoColours: PhotoColour[];
  attributes: Record<string, string>;
  sizeChart: SizeChartRow[];
  active: boolean;
}

export type VariantData = Pick<
  ProductVariant,
  'colour' | 'size' | 'inStock' | 'count' | 'sortOrder'
>;

/** True when a unique index refused the write. */
export function isDuplicate(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * A shop's products, their colours and sizes, and its size charts. Every
 * lookup is scoped by hotelId; nothing is ever found by id alone.
 */
@Injectable()
export class ProductRepository {
  private readonly client = mongoClient;

  /** Newest first. */
  list(hotelId: string): Promise<Product[]> {
    return this.client.product.findMany({ where: { hotelId }, orderBy: { createdAt: 'desc' } });
  }

  count(hotelId: string): Promise<number> {
    return this.client.product.count({ where: { hotelId } });
  }

  find(hotelId: string, id: string): Promise<Product | null> {
    return this.client.product.findFirst({ where: { hotelId, id } });
  }

  findByCodeKey(hotelId: string, codeKey: string): Promise<Product | null> {
    return this.client.product.findFirst({ where: { hotelId, codeKey } });
  }

  /** Code keys that start with `prefix`, to number the next product. */
  async codeKeys(hotelId: string, prefix: string): Promise<string[]> {
    const rows = await this.client.product.findMany({
      where: { hotelId, codeKey: { startsWith: prefix } },
      select: { codeKey: true },
    });
    return rows.map((row) => row.codeKey);
  }

  /** Code and type of every product, to number the next one of each type. */
  codesAndTypes(hotelId: string): Promise<Array<{ codeKey: string; type: string }>> {
    return this.client.product.findMany({
      where: { hotelId },
      select: { codeKey: true, type: true },
    });
  }

  create(hotelId: string, data: ProductData): Promise<Product> {
    return this.client.product.create({ data: { id: newId(), hotelId, ...data } });
  }

  update(id: string, data: Partial<ProductData>): Promise<Product> {
    return this.client.product.update({ where: { id }, data });
  }

  /** Adds photos after the others. False when the product has no room for them. */
  async addPhotos(hotelId: string, id: string, fileIds: string[], max: number): Promise<boolean> {
    const result = (await this.client.$runCommandRaw({
      update: 'products',
      updates: [
        {
          q: {
            _id: id,
            hotelId,
            photoFileIds: { $nin: fileIds },
            // Nothing at this place yet: there is room for all of them.
            [`photoFileIds.${max - fileIds.length}`]: { $exists: false },
          },
          u: {
            $push: { photoFileIds: { $each: fileIds } },
            $currentDate: { updatedAt: true },
          },
        },
      ],
    })) as { n?: number };
    return (result.n ?? 0) > 0;
  }

  async delete(hotelId: string, id: string): Promise<void> {
    await this.client.product.deleteMany({ where: { hotelId, id } });
    await this.client.productVariant.deleteMany({ where: { hotelId, productId: id } });
    await this.client.instagramPost.deleteMany({ where: { hotelId, productId: id } });
  }

  // ── Colours and sizes ───────────────────────────────────────────────

  /** In display order, for one product or the whole shop. */
  variants(hotelId: string, productIds?: string[]): Promise<ProductVariant[]> {
    return this.client.productVariant.findMany({
      where: { hotelId, ...(productIds ? { productId: { in: productIds } } : {}) },
      orderBy: { sortOrder: 'asc' },
    });
  }

  /**
   * Many new products with their sizes. The sizes are saved first: a product
   * without any would be answered as sold out. Returns the places of products
   * whose code was taken meanwhile.
   */
  async createMany(
    hotelId: string,
    rows: Array<{ product: ProductData; variants: VariantData[] }>,
  ): Promise<number[]> {
    const ready = rows.map((row) => ({ ...row, id: newId() }));
    await this.client.productVariant.createMany({
      data: ready.flatMap(({ id, variants }) =>
        variants.map((variant) => ({ id: newId(), hotelId, productId: id, ...variant })),
      ),
    });
    const taken: number[] = [];
    for (const [index, { id, product }] of ready.entries()) {
      try {
        await this.client.product.create({ data: { id, hotelId, ...product } });
      } catch (error) {
        await this.client.productVariant.deleteMany({ where: { hotelId, productId: id } });
        if (!isDuplicate(error)) throw error;
        taken.push(index);
      }
    }
    return taken;
  }

  async createVariants(hotelId: string, productId: string, rows: VariantData[]): Promise<void> {
    if (!rows.length) return;
    await this.client.productVariant.createMany({
      data: rows.map((row) => ({ id: newId(), hotelId, productId, ...row })),
    });
  }

  /** False when the product has no such variant (any more). */
  async updateVariant(
    hotelId: string,
    productId: string,
    id: string,
    data: Partial<VariantData>,
  ): Promise<boolean> {
    const { count } = await this.client.productVariant.updateMany({
      where: { id, hotelId, productId },
      data,
    });
    return count > 0;
  }

  /**
   * Takes pieces out of a counted variant (negative `by`) or puts them back.
   * Taking never goes below 0: false when fewer are left. A variant whose
   * pieces are not counted is left alone and counts as done.
   */
  async moveCount(
    hotelId: string,
    productId: string,
    variant: { colour: string; size: string },
    by: number,
  ): Promise<boolean> {
    const where = { hotelId, productId, colour: variant.colour, size: variant.size };
    const found = await this.client.productVariant.findFirst({ where });
    if (!found) return by > 0;
    if (found.count === null) return by > 0 || found.inStock;
    const { count } = await this.client.productVariant.updateMany({
      where: { ...where, count: by < 0 ? { gte: -by } : { not: null } },
      data: { count: { increment: by } },
    });
    if (!count) return false;
    const after = await this.client.productVariant.findFirst({ where });
    if (after && after.count !== null) {
      await this.client.productVariant.updateMany({
        where,
        data: { inStock: after.count > 0 },
      });
    }
    return true;
  }

  async deleteVariants(hotelId: string, productId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.client.productVariant.deleteMany({
      where: { hotelId, productId, id: { in: ids } },
    });
  }

  // ── Product types ───────────────────────────────────────────────────

  /** Null until the shop first changes its types. */
  types(hotelId: string): Promise<ShopProductTypes | null> {
    return this.client.shopProductTypes.findUnique({ where: { hotelId } });
  }

  /** Creates the shop's record, or leaves the one it has. */
  async startTypes(hotelId: string, enabled: string[]): Promise<void> {
    try {
      await this.client.shopProductTypes.create({ data: { hotelId, enabled, custom: [] } });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }
  }

  /** One switch at a time, so two people never undo each other's. */
  async setTypeEnabled(hotelId: string, typeId: string, enabled: boolean): Promise<void> {
    await this.client.$runCommandRaw({
      update: 'shop_product_types',
      updates: [
        {
          q: { _id: hotelId },
          u: {
            [enabled ? '$addToSet' : '$pull']: { enabled: typeId },
            $currentDate: { updatedAt: true },
          },
        },
      ],
    });
  }

  /** False when the shop got a type with this prefix meanwhile. */
  async addType(hotelId: string, type: CustomProductType): Promise<boolean> {
    const { count } = await this.client.shopProductTypes.updateMany({
      where: { hotelId, NOT: { custom: { some: { prefix: type.prefix } } } },
      data: { custom: { push: type }, enabled: { push: type.id } },
    });
    return count > 0;
  }

  async updateType(
    hotelId: string,
    id: string,
    data: Partial<Omit<CustomProductType, 'id'>>,
  ): Promise<void> {
    await this.client.shopProductTypes.updateMany({
      where: { hotelId },
      data: { custom: { updateMany: { where: { id }, data } } },
    });
  }

  /** The type and its size chart. */
  async deleteType(hotelId: string, id: string): Promise<void> {
    await this.client.shopProductTypes.updateMany({
      where: { hotelId },
      data: { custom: { deleteMany: { where: { id } } } },
    });
    await this.setTypeEnabled(hotelId, id, false);
    await this.client.sizeChart.deleteMany({ where: { hotelId, type: id } });
  }

  // ── Size charts ─────────────────────────────────────────────────────

  sizeCharts(hotelId: string): Promise<SizeChart[]> {
    return this.client.sizeChart.findMany({ where: { hotelId } });
  }

  async setSizeChart(hotelId: string, type: string, rows: SizeChartRow[]): Promise<void> {
    await this.client.sizeChart.upsert({
      where: { hotelId_type: { hotelId, type } },
      create: { id: newId(), hotelId, type, rows },
      update: { rows },
    });
  }
}
