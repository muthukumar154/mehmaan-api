import { createHash } from 'node:crypto';
import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { PermanentJobError } from '../jobs/errors';
import { EmbeddingsService } from '../llm/embeddings.service';
import {
  ProductVectorRepository,
  type StoredVector,
} from '../prisma/mongo/repositories/product-vector.repository';
import { PRODUCT_SEARCH_JOB, ProductSearchQueue } from './product-search-queue';
import {
  ProductsService,
  readAttributes,
  type CatalogueProduct,
} from './products/products.service';

/**
 * Search by meaning: "something for a wedding" finds the silk saree although
 * no word is shared. Each product is embedded once, from its own text; a
 * customer's message is embedded when a search runs. Only ranks products the
 * rules already allowed: it never adds a product a rule left out.
 */

/** How alike a message and a product are, by product id, and below what they are unrelated. */
export interface Meaning {
  scores: Map<string, number>;
  floor: number;
}

/** What a product is, in words, as it is embedded. Pure. */
export function productText(product: CatalogueProduct): string {
  const details = readAttributes(product.attributes);
  const colours = [...new Set(product.variants.map((variant) => variant.colour).filter(Boolean))];
  const kind = [product.typeInfo.label, product.typeInfo.group].filter(Boolean).join(', ');
  return [
    product.name,
    kind,
    product.description ?? '',
    ...Object.entries(details).map(([key, value]) => `${key}: ${value}`),
    colours.length ? `colours: ${colours.join(', ')}` : '',
  ]
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('. ');
}

export const textHash = (text: string) => createHash('sha256').update(text).digest('hex');

/** Both vectors are unit length, so this is the cosine. */
export function similarity(a: number[], b: number[]): number {
  let sum = 0;
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) sum += a[index] * b[index];
  return sum;
}

/** Below this a product is not like the message at all. Tuned by the shop-search eval. */
const FLOOR = { openai: 0.3, fake: 0.1 };
const QUERY_TIMEOUT_MS = 2_500;
/** Stored vectors are read again at most this often while some are missing. */
const RELOAD_MS = 30_000;

const jobSchema = z.object({ hotelId: z.string().min(1) });

interface ShopVectors {
  loadedAt: number;
  byId: Map<string, StoredVector>;
}

@Injectable()
export class ProductSearchService implements OnModuleInit {
  private readonly logger = new Logger(ProductSearchService.name);
  private readonly cache = new Map<string, ShopVectors>();

  constructor(
    private readonly products: ProductsService,
    private readonly embeddings: EmbeddingsService,
    private readonly vectors: ProductVectorRepository,
    private readonly queue: ProductSearchQueue,
    @Optional() private readonly registry?: JobDispatcherRegistry,
  ) {}

  onModuleInit(): void {
    this.registry?.register(PRODUCT_SEARCH_JOB, async (payload) => {
      // Not the shared parser: its module leads back here, and the turn service
      // would then get no search at all.
      const parsed = jobSchema.safeParse(payload);
      if (!parsed.success) throw new PermanentJobError('invalid_job_payload', PRODUCT_SEARCH_JOB);
      const { hotelId } = parsed.data;
      const changed = await this.sync(hotelId);
      if (changed) this.logger.log(`Search updated for ${changed} products of ${hotelId}`);
    });
  }

  /**
   * How like the message each product is. Null when meaning cannot be used
   * (no key, a timeout): the words alone decide then, as before.
   */
  async meaning(
    shopId: string,
    text: string,
    products: CatalogueProduct[],
  ): Promise<Meaning | null> {
    if (!text.trim() || !products.length) return null;
    try {
      const [query, stored] = await Promise.all([
        withTimeout(this.embeddings.embedQuery(text), QUERY_TIMEOUT_MS),
        this.stored(shopId, products),
      ]);
      const model = this.embeddings.model;
      const scores = new Map<string, number>();
      let missing = false;
      for (const product of products) {
        const row = stored.byId.get(product.id);
        if (row?.model === model && row.textHash === textHash(productText(product))) {
          scores.set(product.id, similarity(query, row.vector));
        } else {
          missing = true;
        }
      }
      if (missing) void this.queue.changed(shopId);
      return { scores, floor: FLOOR[this.embeddings.provider] };
    } catch (error) {
      this.logger.warn(`Search by meaning skipped: ${(error as Error).message}`);
      return null;
    }
  }

  /** Embeds the products whose text changed, and forgets deleted ones. Returns how many changed. */
  async sync(shopId: string): Promise<number> {
    const products = await this.products.visible(shopId);
    const model = this.embeddings.model;
    const saved = new Map((await this.vectors.hashes(shopId)).map((row) => [row.id, row]));
    const texts = products.map((product) => ({ id: product.id, text: productText(product) }));
    const stale = texts.filter(({ id, text }) => {
      const row = saved.get(id);
      return row?.model !== model || row.textHash !== textHash(text);
    });
    for (let start = 0; start < stale.length; start += 64) {
      const batch = stale.slice(start, start + 64);
      const vectors = await this.embeddings.embedDocuments(batch.map(({ text }) => text));
      await this.vectors.save(
        shopId,
        batch.map(({ id, text }, index) => ({
          id,
          model,
          textHash: textHash(text),
          vector: vectors[index],
        })),
      );
    }
    const live = new Set(products.map((product) => product.id));
    await this.vectors.remove(
      shopId,
      [...saved.keys()].filter((id) => !live.has(id)),
    );
    this.cache.delete(shopId);
    return stale.length;
  }

  /** How many of the shop's products can be found by meaning. */
  async status(shopId: string): Promise<{ products: number; ready: number }> {
    const products = await this.products.visible(shopId);
    const model = this.embeddings.model;
    const saved = new Map((await this.vectors.hashes(shopId)).map((row) => [row.id, row]));
    const ready = products.filter((product) => {
      const row = saved.get(product.id);
      return row?.model === model && row.textHash === textHash(productText(product));
    }).length;
    return { products: products.length, ready };
  }

  /** Cached; read again when a product has no current vector and the copy is old. */
  private async stored(shopId: string, products: CatalogueProduct[]): Promise<ShopVectors> {
    const cached = this.cache.get(shopId);
    const model = this.embeddings.model;
    const current = (copy: ShopVectors) =>
      products.every((product) => {
        const row = copy.byId.get(product.id);
        return row?.model === model && row.textHash === textHash(productText(product));
      });
    if (cached && (Date.now() - cached.loadedAt < RELOAD_MS || current(cached))) return cached;
    const rows = await this.vectors.forShop(shopId);
    const loaded = { loadedAt: Date.now(), byId: new Map(rows.map((row) => [row.id, row])) };
    this.cache.set(shopId, loaded);
    return loaded;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
