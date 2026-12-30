import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { Listing, StoredFile } from '../generated/prisma-mongo';
import { ListingRepository } from '../prisma/mongo/repositories/listing.repository';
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

/** Anything with photos that can be found by one: a product, a listing. */
export interface WithPhotos {
  photoFileIds: string[];
}

export interface ItemScore<T> {
  item: T;
  score: number;
}

export type ItemMatch<T> =
  | { kind: 'sure'; item: T; score: number; others: Array<ItemScore<T>> }
  | { kind: 'similar'; items: Array<ItemScore<T>> }
  | { kind: 'none'; best: number | null };

/** Each item's score: its closest photo of the same model. Best first. Pure. */
export function scoreItems<T extends WithPhotos>(
  query: { model: string; vector: number[] },
  items: T[],
  vectors: Map<string, StoredImageVector>,
): Array<ItemScore<T>> {
  return items
    .flatMap((item) => {
      const scores = item.photoFileIds
        .map((id) => vectors.get(id))
        .filter((row): row is StoredImageVector => row?.model === query.model)
        .map((row) => similarity(query.vector, row.vector));
      return scores.length ? [{ item, score: Math.max(...scores) }] : [];
    })
    .sort((a, b) => b.score - a.score);
}

/** Sure, similar or none, from the ranked scores. Pure. */
export function decideItem<T>(
  ranked: Array<ItemScore<T>>,
  limits = PHOTO_THRESHOLDS,
): ItemMatch<T> {
  const [first, second] = ranked;
  if (!first || first.score < limits.similar) return { kind: 'none', best: first?.score ?? null };
  if (first.score >= limits.sure && (!second || first.score - second.score >= limits.gap)) {
    const others = ranked.slice(1, SHOWN).filter((entry) => entry.score >= limits.similar);
    return { kind: 'sure', item: first.item, score: first.score, others };
  }
  return {
    kind: 'similar',
    items: ranked.filter((entry) => entry.score >= limits.similar).slice(0, SHOWN),
  };
}

const asProduct = ({ item, score }: ItemScore<CatalogueProduct>): PhotoScore => ({
  product: item,
  score,
});

/** Each product's score: its closest photo of the same model. Best first. Pure. */
export function scoreProducts(
  query: { model: string; vector: number[] },
  products: CatalogueProduct[],
  vectors: Map<string, StoredImageVector>,
): PhotoScore[] {
  return scoreItems(query, products, vectors).map(asProduct);
}

/** Sure, similar or none, from the ranked scores. Pure. */
export function decidePhoto(ranked: PhotoScore[], limits = PHOTO_THRESHOLDS): PhotoMatch {
  const match = decideItem(
    ranked.map(({ product, score }) => ({ item: product, score })),
    limits,
  );
  if (match.kind === 'none') return match;
  if (match.kind === 'similar') return { kind: 'similar', items: match.items.map(asProduct) };
  return {
    kind: 'sure',
    product: match.item,
    score: match.score,
    others: match.others.map(asProduct),
  };
}

/** Listings a customer may be shown, so their photos are worth finding. */
const findable = (listing: Pick<Listing, 'status'>) =>
  listing.status === 'available' || listing.status === 'on_hold';

export type ListingPhotoSearch =
  { ok: true; match: ItemMatch<Listing> } | { ok: false; reason: 'off' | 'failed' | 'limit' };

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

const jobSchema = z.object({ hotelId: z.string().min(1) });

@Injectable()
export class ImageSearchService implements OnModuleInit {
  private readonly logger = new Logger(ImageSearchService.name);
  private readonly cache = new Map<
    string,
    { loadedAt: number; byId: Map<string, StoredImageVector> }
  >();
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
    /** Real estate: listing photos share the index. Without it, products only. */
    @Optional() private readonly listings?: ListingRepository,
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

  /** The business's listings like this photo (real estate). Never throws. */
  async findListing(shopId: string, photo: ImagePhoto): Promise<ListingPhotoSearch> {
    if (!this.enabled || !this.listings) return { ok: false, reason: 'off' };
    try {
      const [used, query, all, vectors] = await Promise.all([
        this.usage.add(`${shopId}:photo`, indianDay(new Date())),
        this.embeddings.embed(photo, QUERY_TIMEOUT_MS),
        this.listings.list(shopId),
        this.stored(shopId),
      ]);
      if (used > PHOTO_SEARCHES_PER_DAY) return { ok: false, reason: 'limit' };
      const shown = all.filter(findable);
      this.refreshIfIncomplete(shopId, shown, query.model);
      return { ok: true, match: decideItem(scoreItems(query, shown, vectors)) };
    } catch (error) {
      this.logger.warn(`Listing photo search failed for ${shopId}: ${(error as Error).message}`);
      return { ok: false, reason: 'failed' };
    }
  }

  /** Every photo worth a vector: visible products' and shown listings'. */
  private async photoIds(shopId: string): Promise<string[]> {
    const [products, listings] = await Promise.all([
      this.products.visible(shopId),
      this.listings ? this.listings.list(shopId) : Promise.resolve([]),
    ]);
    return [
      ...new Set([
        ...products.flatMap((product) => product.photoFileIds),
        ...listings.filter(findable).flatMap((listing) => listing.photoFileIds),
      ]),
    ];
  }

  /** Makes vectors for photos without one, and forgets removed photos. Returns how many were made. */
  async sync(shopId: string): Promise<number> {
    const model = await this.embeddings.model();
    const wanted = await this.photoIds(shopId);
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

  /** Products with photos, and how many of them can be found by photo now. */
  async status(shopId: string): Promise<{ enabled: boolean; products: number; ready: number }> {
    const products = (await this.products.visible(shopId)).filter((p) => p.photoFileIds.length);
    if (!this.enabled) return { enabled: false, products: products.length, ready: 0 };
    const model = await this.embeddings.model().catch(() => null);
    const saved = new Map((await this.vectors.models(shopId)).map((row) => [row.id, row.model]));
    const ready = products.filter((product) =>
      product.photoFileIds.some((id) => saved.has(id) && (!model || saved.get(id) === model)),
    ).length;
    return { enabled: true, products: products.length, ready };
  }

  /** Shown listings with photos, and how many can be found by photo now. */
  async listingStatus(
    shopId: string,
  ): Promise<{ enabled: boolean; listings: number; ready: number }> {
    const all = this.listings ? await this.listings.list(shopId) : [];
    const listings = all.filter((listing) => findable(listing) && listing.photoFileIds.length);
    if (!this.enabled) return { enabled: false, listings: listings.length, ready: 0 };
    const model = await this.embeddings.model().catch(() => null);
    const saved = new Map((await this.vectors.models(shopId)).map((row) => [row.id, row.model]));
    const ready = listings.filter((listing) =>
      listing.photoFileIds.some((id) => saved.has(id) && (!model || saved.get(id) === model)),
    ).length;
    return { enabled: true, listings: listings.length, ready };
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
  private refreshIfIncomplete(shopId: string, items: WithPhotos[], model: string): void {
    const cached = this.cache.get(shopId);
    if (!cached) return;
    const complete = items.every((item) =>
      item.photoFileIds.every((id) => cached.byId.get(id)?.model === model),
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
