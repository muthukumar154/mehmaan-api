import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { StoredFile } from '../generated/prisma-mongo';
import { FILE_STORAGE, type FileStorage } from '../content/storage/file-storage';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { PermanentJobError } from '../jobs/errors';
import { ImageEmbeddingsService, type ImagePhoto } from '../llm/image-embeddings.service';
import { AiUsageRepository } from '../prisma/mongo/repositories/ai-usage.repository';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import {
  ProductImageVectorRepository,
  type StoredImageVector,
} from '../prisma/mongo/repositories/product-image-vector.repository';
import { PRODUCT_IMAGE_JOB, ProductSearchQueue } from './product-search-queue';
import { similarity } from './product-search';
import { indianDay } from './products/photo-details.service';
import { ProductsService, type CatalogueProduct } from './products/products.service';

/**
 * Find a customer's photo among the shop's product photos. Each product photo
 * is turned into a vector once; a customer's photo is turned into one when it
 * arrives, compared, and forgotten. A product scores as its closest photo.
 */

/**
 * How close a photo must be. Set by the shop-photos eval (REBEL, 121
 * products, 726 altered photos, 2026-12-24): at 0.92 a shop's own product is
 * a sure match 97.5 % of the time, and a product the shop lacks is taken for
 * another under 1 % of the time (at 0.85 it was 10 %).
 */
export const PHOTO_THRESHOLDS = {
  /** At or above, and clearly ahead of the next product: the same product. */
  sure: 0.92,
  /** How far ahead of the next product a sure match must be. */
  gap: 0.03,
  /** At or above: looks similar, worth showing. Unrelated photos scored ≤ 0.6. */
  similar: 0.7,
};

/** Customer and owner photo searches per shop and day (India). */
export const PHOTO_SEARCHES_PER_DAY = 300;
const SHOWN = 3;
const QUERY_TIMEOUT_MS = 6_000;
const RELOAD_MS = 30_000;

export interface PhotoScore {
  product: CatalogueProduct;
  score: number;
}

export type PhotoMatch =
  | { kind: 'sure'; product: CatalogueProduct; score: number; others: PhotoScore[] }
  | { kind: 'similar'; items: PhotoScore[] }
  | { kind: 'none'; best: number | null };

/** Each product's score: its closest photo of the same model. Best first. Pure. */
export function scoreProducts(
  query: { model: string; vector: number[] },
  products: CatalogueProduct[],
  vectors: Map<string, StoredImageVector>,
): PhotoScore[] {
  return products
    .flatMap((product) => {
      const scores = product.photoFileIds
        .map((id) => vectors.get(id))
        .filter((row): row is StoredImageVector => row?.model === query.model)
        .map((row) => similarity(query.vector, row.vector));
      return scores.length ? [{ product, score: Math.max(...scores) }] : [];
    })
    .sort((a, b) => b.score - a.score);
}

/** Sure, similar or none, from the ranked scores. Pure. */
export function decidePhoto(ranked: PhotoScore[], limits = PHOTO_THRESHOLDS): PhotoMatch {
  const [first, second] = ranked;
  if (!first || first.score < limits.similar) return { kind: 'none', best: first?.score ?? null };
  if (first.score >= limits.sure && (!second || first.score - second.score >= limits.gap)) {
    const others = ranked.slice(1, SHOWN).filter((item) => item.score >= limits.similar);
    return { kind: 'sure', product: first.product, score: first.score, others };
  }
  return {
    kind: 'similar',
    items: ranked.filter((item) => item.score >= limits.similar).slice(0, SHOWN),
  };
}

/** Where a search spent its time, for its trace. */
export interface PhotoSearchTimings {
  limitMs: number;
  embedMs: number;
  productsMs: number;
  vectorsMs: number;
  /** The shop's photo vectors were already in memory. */
  cached: boolean;
}

export type PhotoSearch =
  | { ok: true; match: PhotoMatch; ranked: PhotoScore[]; timings?: PhotoSearchTimings }
  /** Not read: no service, it failed, or the day's searches are used up. */
  | { ok: false; reason: 'off' | 'failed' | 'limit' };

/** How often `status` may ask again for photos that are still missing. */
const RETRY_MS = 120_000;

const jobSchema = z.object({ hotelId: z.string().min(1) });

@Injectable()
export class ImageSearchService implements OnModuleInit {
  private readonly logger = new Logger(ImageSearchService.name);
  private readonly cache = new Map<
    string,
    { loadedAt: number; byId: Map<string, StoredImageVector> }
  >();
  /** When a sync was last asked for from `status`, per shop. */
  private readonly retried = new Map<string, number>();
  /** One read per shop at a time, however many photos arrive together. */
  private readonly loading = new Map<string, Promise<Map<string, StoredImageVector>>>();

  constructor(
    private readonly products: ProductsService,
    private readonly embeddings: ImageEmbeddingsService,
    private readonly vectors: ProductImageVectorRepository,
    private readonly files: ContentRepository,
    private readonly usage: AiUsageRepository,
    private readonly queue: ProductSearchQueue,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Optional() private readonly registry?: JobDispatcherRegistry,
  ) {}

  get enabled(): boolean {
    return this.embeddings.enabled;
  }

  onModuleInit(): void {
    this.registry?.register(PRODUCT_IMAGE_JOB, async (payload) => {
      const parsed = jobSchema.safeParse(payload);
      if (!parsed.success) throw new PermanentJobError('invalid_job_payload', PRODUCT_IMAGE_JOB);
      if (!this.enabled) return;
      const changed = await this.sync(parsed.data.hotelId);
      if (changed)
        this.logger.log(`Photo search updated for ${changed} photos of ${parsed.data.hotelId}`);
    });
  }

  /** The shop's products like this photo. Never throws. */
  async find(shopId: string, photo: ImagePhoto): Promise<PhotoSearch> {
    if (!this.enabled) return { ok: false, reason: 'off' };
    try {
      const timed = async <T>(work: Promise<T>): Promise<[T, number]> => {
        const started = performance.now();
        const value = await work;
        return [value, Math.round(performance.now() - started)];
      };
      const cached = this.cache.has(shopId);
      // At once, not one after another: the turn waits for the slowest only.
      // Over the day's limit costs one wasted model call, which is cheap.
      const [[used, limitMs], [query, embedMs], [products, productsMs], [vectors, vectorsMs]] =
        await Promise.all([
          timed(this.usage.add(`${shopId}:photo`, indianDay(new Date()))),
          timed(this.embeddings.embed(photo, QUERY_TIMEOUT_MS)),
          timed(this.products.visible(shopId)),
          timed(this.stored(shopId)),
        ]);
      if (used > PHOTO_SEARCHES_PER_DAY) return { ok: false, reason: 'limit' };
      this.refreshIfIncomplete(shopId, products, query.model);
      const ranked = scoreProducts(query, products, vectors);
      return {
        ok: true,
        match: decidePhoto(ranked),
        ranked,
        timings: { limitMs, embedMs, productsMs, vectorsMs, cached },
      };
    } catch (error) {
      this.logger.warn(`Photo search failed for ${shopId}: ${(error as Error).message}`);
      return { ok: false, reason: 'failed' };
    }
  }

  /** Makes vectors for photos without one, and forgets removed photos. Returns how many were made. */
  async sync(shopId: string): Promise<number> {
    const model = await this.embeddings.model();
    const products = await this.products.visible(shopId);
    const wanted = [...new Set(products.flatMap((product) => product.photoFileIds))];
    const saved = new Map((await this.vectors.models(shopId)).map((row) => [row.id, row.model]));
    const stale = wanted.filter((id) => saved.get(id) !== model);
    const files = new Map(
      (await this.files.listFiles(shopId, stale)).map((file) => [file.id, file] as const),
    );
    let made = 0;
    for (let start = 0; start < stale.length; start += 16) {
      const read = await Promise.all(
        stale
          .slice(start, start + 16)
          .map(async (id) => ({ id, photo: await this.read(files.get(id)) })),
      );
      const batch = read.filter(
        (item): item is { id: string; photo: ImagePhoto } => item.photo !== null,
      );
      if (!batch.length) continue;
      const vectors = await this.embeddings.embedMany(batch.map(({ photo }) => photo));
      const rows = batch.map(({ id }, index) => ({
        id,
        model: vectors[index].model,
        vector: vectors[index].vector,
      }));
      await this.vectors.save(shopId, rows);
      // Into the cache too, so the next photo search doesn't read them all again.
      const byId = this.cache.get(shopId)?.byId;
      for (const row of rows) byId?.set(row.id, row);
      made += batch.length;
    }
    const live = new Set(wanted);
    const gone = [...saved.keys()].filter((id) => !live.has(id));
    await this.vectors.remove(shopId, gone);
    const byId = this.cache.get(shopId)?.byId;
    for (const id of gone) byId?.delete(id);
    return made;
  }

  /**
   * Products with photos, how many can be found by photo now, and whether the
   * photo service answers. With the service up and photos missing (a sync gave
   * up while it was down), a sync is asked for again, at most every 2 minutes.
   */
  async status(
    shopId: string,
  ): Promise<{ enabled: boolean; online: boolean; products: number; ready: number }> {
    const products = (await this.products.visible(shopId)).filter((p) => p.photoFileIds.length);
    if (!this.enabled)
      return { enabled: false, online: false, products: products.length, ready: 0 };
    const online = await this.embeddings.online();
    const model = online ? await this.embeddings.model().catch(() => null) : null;
    const saved = new Map((await this.vectors.models(shopId)).map((row) => [row.id, row.model]));
    const ready = products.filter((product) =>
      product.photoFileIds.some((id) => saved.has(id) && (!model || saved.get(id) === model)),
    ).length;
    if (online && ready < products.length) this.retry(shopId);
    return { enabled: true, online, products: products.length, ready };
  }

  private retry(shopId: string): void {
    const last = this.retried.get(shopId) ?? 0;
    if (Date.now() - last < RETRY_MS) return;
    this.retried.set(shopId, Date.now());
    void this.queue.photosMissing(shopId);
  }

  /**
   * The shop's photo vectors, kept in memory. `sync` keeps the copy current,
   * so it is read from the database only once per process.
   */
  private stored(shopId: string): Promise<Map<string, StoredImageVector>> {
    const cached = this.cache.get(shopId);
    if (cached) return Promise.resolve(cached.byId);
    return this.load(shopId);
  }

  private load(shopId: string): Promise<Map<string, StoredImageVector>> {
    const pending = this.loading.get(shopId);
    if (pending) return pending;
    const work = this.vectors
      .forShop(shopId)
      .then((rows) => {
        const byId = new Map(rows.map((row) => [row.id, row]));
        this.cache.set(shopId, { loadedAt: Date.now(), byId });
        return byId;
      })
      .finally(() => this.loading.delete(shopId));
    this.loading.set(shopId, work);
    return work;
  }

  /**
   * A photo without a vector: ask for a sync, and if the copy is old (another
   * process may have made it), read it again in the background for next time.
   */
  private refreshIfIncomplete(shopId: string, products: CatalogueProduct[], model: string): void {
    const cached = this.cache.get(shopId);
    if (!cached) return;
    const complete = products.every((product) =>
      product.photoFileIds.every((id) => cached.byId.get(id)?.model === model),
    );
    if (complete) return;
    void this.queue.changed(shopId);
    if (Date.now() - cached.loadedAt >= RELOAD_MS) {
      void this.load(shopId).catch((error: Error) =>
        this.logger.warn(`Photo vectors not read for ${shopId}: ${error.message}`),
      );
    }
  }

  private async read(file: StoredFile | undefined): Promise<ImagePhoto | null> {
    const stream = file?.kind === 'image' ? await this.storage.stream(file.storageKey) : null;
    if (!file || !stream) return null;
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(Buffer.from(part as Uint8Array));
    return { bytes: Buffer.concat(parts), mimeType: file.mimeType };
  }
}
