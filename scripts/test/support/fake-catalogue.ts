/** The real ProductsService over in-memory repositories. */
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type Product,
  type ProductVariant,
  type SizeChartRow,
} from '../../../src/generated/prisma-mongo';
import { ProductImportService } from '../../../src/retail/products/import.service';
import type { CustomType } from '../../../src/retail/products/product-types';
import {
  ProductsService,
  type ProductInput,
  type VariantInput,
} from '../../../src/retail/products/products.service';

export const PHOTO = 'a'.repeat(32);
export const PHOTO_2 = 'c'.repeat(32);

export function sizeRow(size: string, bustMin: number, bustMax: number): SizeChartRow {
  return { size, bustMin, bustMax, waistMin: null, waistMax: null, hipMin: null, hipMax: null };
}

export function productInput(overrides: Partial<ProductInput> = {}): ProductInput {
  return {
    type: 'kurti',
    name: 'Blue Anarkali',
    description: null,
    price: 145_000,
    offerPrice: null,
    photoFileIds: [],
    photoColours: [],
    attributes: {},
    sizeChart: [],
    active: true,
    variants: sizes('M', 'L', 'XL'),
    ...overrides,
  };
}

export const sizes = (...names: string[]): VariantInput[] =>
  names.map((size) => ({ colour: '', size }));

export function fakeCatalogue() {
  const products: Product[] = [];
  const variants: ProductVariant[] = [];
  const charts: Array<{ hotelId: string; type: string; rows: SizeChartRow[] }> = [];
  const linked: string[] = [];
  /** Photos uploaded during a test, besides PHOTO and PHOTO_2. */
  const stored = new Set<string>([PHOTO, PHOTO_2]);
  const types = new Map<string, { enabled: string[]; custom: CustomType[] }>();
  let clock = Date.now();

  const repo = {
    list: (hotelId: string) =>
      Promise.resolve(products.filter((product) => product.hotelId === hotelId).reverse()),
    count: (hotelId: string) =>
      Promise.resolve(products.filter((product) => product.hotelId === hotelId).length),
    find: (hotelId: string, id: string) =>
      Promise.resolve(products.find((p) => p.hotelId === hotelId && p.id === id) ?? null),
    findByCodeKey: (hotelId: string, key: string) =>
      Promise.resolve(products.find((p) => p.hotelId === hotelId && p.codeKey === key) ?? null),
    codeKeys: (hotelId: string, prefix: string) =>
      Promise.resolve(
        products
          .filter((p) => p.hotelId === hotelId && p.codeKey.startsWith(prefix))
          .map((p) => p.codeKey),
      ),
    codesAndTypes: (hotelId: string) =>
      Promise.resolve(
        products
          .filter((p) => p.hotelId === hotelId)
          .map(({ codeKey, type }) => ({ codeKey, type })),
      ),
    types: (hotelId: string) => Promise.resolve(types.get(hotelId) ?? null),
    startTypes: (hotelId: string, enabled: string[]) => {
      if (!types.has(hotelId)) types.set(hotelId, { enabled: [...enabled], custom: [] });
      return Promise.resolve();
    },
    setTypeEnabled: (hotelId: string, id: string, on: boolean) => {
      const own = types.get(hotelId);
      if (own) own.enabled = [...own.enabled.filter((item) => item !== id), ...(on ? [id] : [])];
      return Promise.resolve();
    },
    addType: (hotelId: string, type: CustomType) => {
      const own = types.get(hotelId);
      own?.custom.push(type);
      own?.enabled.push(type.id);
      return Promise.resolve(true);
    },
    updateType: (hotelId: string, id: string, data: Partial<CustomType>) => {
      Object.assign(types.get(hotelId)?.custom.find((type) => type.id === id) ?? {}, data);
      return Promise.resolve();
    },
    deleteType: (hotelId: string, id: string) => {
      const own = types.get(hotelId);
      if (own) {
        own.custom = own.custom.filter((type) => type.id !== id);
        own.enabled = own.enabled.filter((item) => item !== id);
      }
      return Promise.resolve();
    },
    create: (
      hotelId: string,
      data: Omit<Product, 'id' | 'hotelId' | 'createdAt' | 'updatedAt'>,
    ) => {
      if (products.some((p) => p.hotelId === hotelId && p.codeKey === data.codeKey)) {
        return Promise.reject(
          new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
        );
      }
      const at = new Date((clock += 1));
      const product = { id: randomUUID(), hotelId, createdAt: at, updatedAt: at, ...data };
      products.push(product);
      return Promise.resolve(product);
    },
    createMany: async (
      hotelId: string,
      rows: Array<{ product: Product; variants: Array<Partial<ProductVariant>> }>,
    ) => {
      const taken: number[] = [];
      for (const [index, row] of rows.entries()) {
        try {
          const { id } = await repo.create(hotelId, row.product);
          await repo.createVariants(hotelId, id, row.variants);
        } catch {
          taken.push(index);
        }
      }
      return taken;
    },
    addPhotos: (_hotelId: string, id: string, fileIds: string[], max: number) => {
      const product = products.find((p) => p.id === id) as Product;
      if (product.photoFileIds.length + fileIds.length > max) return Promise.resolve(false);
      product.photoFileIds = [...product.photoFileIds, ...fileIds];
      return Promise.resolve(true);
    },
    update: (id: string, data: Partial<Product>) =>
      Promise.resolve(Object.assign(products.find((p) => p.id === id) as Product, data)),
    delete: (hotelId: string, id: string) => {
      const index = products.findIndex((p) => p.hotelId === hotelId && p.id === id);
      if (index >= 0) products.splice(index, 1);
      return Promise.resolve();
    },
    variants: (hotelId: string, ids?: string[]) =>
      Promise.resolve(
        variants
          .filter((v) => v.hotelId === hotelId && (!ids || ids.includes(v.productId)))
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((v) => ({ ...v })),
      ),
    createVariants: (hotelId: string, productId: string, rows: Array<Partial<ProductVariant>>) => {
      for (const row of rows) {
        variants.push({
          id: randomUUID(),
          hotelId,
          productId,
          updatedAt: new Date(),
          ...row,
        } as ProductVariant);
      }
      return Promise.resolve();
    },
    updateVariant: (
      hotelId: string,
      productId: string,
      id: string,
      data: Partial<ProductVariant>,
    ) => {
      const found = variants.find(
        (v) => v.hotelId === hotelId && v.productId === productId && v.id === id,
      );
      if (found) Object.assign(found, data);
      return Promise.resolve(Boolean(found));
    },
    moveCount: (
      hotelId: string,
      productId: string,
      at: { colour: string; size: string },
      by: number,
    ) => {
      const found = variants.find(
        (v) =>
          v.hotelId === hotelId &&
          v.productId === productId &&
          v.colour === at.colour &&
          v.size === at.size,
      );
      if (!found) return Promise.resolve(by > 0);
      if (found.count === null) return Promise.resolve(by > 0 || found.inStock);
      if (found.count + by < 0) return Promise.resolve(false);
      found.count += by;
      found.inStock = found.count > 0;
      return Promise.resolve(true);
    },
    deleteVariants: (_hotelId: string, _productId: string, ids: string[]) => {
      for (const id of ids)
        variants.splice(
          variants.findIndex((v) => v.id === id),
          1,
        );
      return Promise.resolve();
    },
    sizeCharts: (hotelId: string) =>
      Promise.resolve(charts.filter((chart) => chart.hotelId === hotelId)),
    setSizeChart: (hotelId: string, type: string, rows: SizeChartRow[]) => {
      const found = charts.find((chart) => chart.hotelId === hotelId && chart.type === type);
      if (found) found.rows = rows;
      else charts.push({ hotelId, type, rows });
      return Promise.resolve();
    },
  };
  const files = {
    listFiles: (_hotelId: string, ids: string[]) =>
      Promise.resolve(
        ids
          .filter((id) => stored.has(id))
          .map((id) => ({ id, kind: 'image', originalName: 'photo.jpg' })),
      ),
    markLinked: (ids: string[]) => {
      linked.push(...ids);
      return Promise.resolve();
    },
  };
  const service = new ProductsService(
    repo as never,
    files as never,
    { mediaUrl: (id: string, name: string) => `https://shop.test/media/${id}/${name}` } as never,
  );
  const imports = new ProductImportService(service, repo as never);
  return { service, imports, linked, stored, repo };
}
