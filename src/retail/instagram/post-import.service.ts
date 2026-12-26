import type { ChatImage } from '../../llm/model.service';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Hotel } from '../../generated/prisma-mongo';
import { ConfigService } from '../../config/config.service';
import { checkUpload } from '../../content/files';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { HotelSecretService } from '../../hotels/hotel-secret.service';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { InstagramPostRepository } from '../../prisma/mongo/repositories/instagram-post.repository';
import { ProductRepository } from '../../prisma/mongo/repositories/product.repository';
import type { ImportColumn } from '../products/import';
import {
  ProductImportService,
  type ImportItem,
  type ImportResult,
} from '../products/import.service';
import { MAX_PHOTOS } from '../products/photo-details';
import { PhotoDetailsService } from '../products/photo-details.service';
import { codeKeyOf } from '../products/product-types';
import { PRODUCT_LIMITS, ProductsService } from '../products/products.service';
import { readCaption } from './caption';
import {
  INSTAGRAM_MEDIA,
  type InstagramAccess,
  type InstagramMedia,
  type InstagramMediaClient,
} from './instagram-media';

export const POSTS_PER_PAGE = 24;

export interface PostSummary {
  id: string;
  caption: string | null;
  mediaType: string;
  isReel: boolean;
  /** Meta's link, for the grid only: it expires. */
  thumbnailUrl: string | null;
  permalink: string | null;
  postedAt: string | null;
  photoCount: number;
  linked: { productId: string; code: string; name: string } | null;
}

/** Everything the review screen needs for one post. Nothing is saved yet. */
export interface PostDraft {
  mediaId: string;
  permalink: string | null;
  mediaType: string;
  caption: string | null;
  photos: Array<{ fileId: string; url: string; colour: string | null }>;
  /** Cells and details as an Excel row would have them, for import/check. */
  cells: Partial<Record<ImportColumn, string>>;
  details: Record<string, string>;
  /** A product the caption's code names, or the one the post is linked to. */
  match: { productId: string; code: string; name: string; linked: boolean } | null;
  /** used | limit | failed | off: how the photo was read. */
  ai: 'used' | 'limit' | 'failed' | 'off';
  notes: string[];
}

export interface PostLink {
  mediaId: string;
  permalink: string | null;
  mediaType: string;
  photoFileIds: string[];
  photoColours: Array<{ fileId: string; colour: string }>;
}

export interface PostSaveResult {
  mediaId: string;
  status: 'created' | 'linked' | 'failed' | 'skipped';
  code?: string;
  productId?: string;
  reason?: string;
}

export const POST_SAVE_LIMIT = 50;

/** "Import from Instagram" on the Products page. */
@Injectable()
export class InstagramPostImportService {
  private readonly logger = new Logger(InstagramPostImportService.name);

  constructor(
    private readonly secrets: HotelSecretService,
    private readonly posts: InstagramPostRepository,
    private readonly store: ProductRepository,
    private readonly products: ProductsService,
    private readonly imports: ProductImportService,
    private readonly photoDetails: PhotoDetailsService,
    private readonly files: ContentRepository,
    private readonly config: ConfigService,
    @Inject(INSTAGRAM_MEDIA) private readonly media: InstagramMediaClient,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  async list(shop: Hotel, after: string | null) {
    const access = await this.access(shop);
    const page = await this.media.list(access, after, POSTS_PER_PAGE);
    const links = await this.links(
      shop.id,
      page.media.map((item) => item.id),
    );
    const posts: PostSummary[] = page.media.map((item) => ({
      id: item.id,
      caption: item.caption,
      mediaType: item.mediaType,
      isReel: item.productType === 'REELS',
      thumbnailUrl: item.photos[0]?.url ?? null,
      permalink: item.permalink,
      postedAt: item.postedAt,
      photoCount: item.photos.length,
      linked: links.get(item.id) ?? null,
    }));
    return { posts, next: page.next };
  }

  /**
   * Copies the post's photos into the shop's files and reads them. The files
   * are removed after a day unless a product takes them, like any upload.
   */
  async read(shop: Hotel, mediaId: string, useAi: boolean): Promise<PostDraft> {
    const access = await this.access(shop);
    const post = await this.media.get(access, mediaId);
    if (!post || (post.ownerId && post.ownerId !== access.accountId)) {
      throw new NotFoundException('This post was not found on your Instagram account.');
    }
    const notes: string[] = [];
    const copy = await this.copyPhotos(shop, post, notes);
    const photos = copy.photos;
    const facts = readCaption(post.caption);
    notes.push(...facts.notes);

    const cells: PostDraft['cells'] = {};
    const details: Record<string, string> = {};
    if (facts.code) cells.code = facts.code;
    if (facts.price) cells.price = String(facts.price / 100);
    if (facts.offerPrice) cells.offerPrice = String(facts.offerPrice / 100);
    if (facts.sizes.length) cells.size = facts.sizes.join(', ');
    if (facts.fabric) details.fabric = facts.fabric;

    let ai: PostDraft['ai'] = useAi ? 'failed' : 'off';
    const colourOf = new Map<string, string>();
    if (useAi && photos.length) {
      try {
        // The AI reads the bytes we just downloaded while they upload to storage.
        const [read] = await Promise.all([
          this.photoDetails.read(
            shop,
            photos.slice(0, MAX_PHOTOS).map((photo) => photo.fileId),
            null,
            copy.loaded,
          ),
          copy.stored,
        ]);
        ai = 'used';
        cells.type = read.type;
        if (read.name) cells.name = read.name;
        if (read.description) cells.description = read.description;
        // The caption is the owner's own words: its fabric wins.
        for (const [key, value] of Object.entries(read.attributes)) {
          if (!(key in details)) details[key] = value;
        }
        for (const mark of read.photoColours) colourOf.set(mark.fileId, mark.colour);
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === 429) {
          ai = 'limit';
          notes.push("Today's photo reading is used up. Pick the type and type the name.");
        } else if (error instanceof HttpException) {
          notes.push(error.message);
        } else {
          throw error;
        }
      }
    }
    // Without AI (or when it failed), the photos must still be stored.
    await copy.stored;
    if (!cells.price) notes.push('No price in the caption. Type the price.');

    // Colours the owner wrote; otherwise the ones seen in the photos.
    const seen = [...new Set(colourOf.values())];
    const colours = facts.colours.length ? facts.colours : seen.length === 1 ? seen : [];
    if (colours.length) cells.colour = colours.join(', ');

    return {
      mediaId: post.id,
      permalink: post.permalink,
      mediaType: post.mediaType,
      caption: post.caption,
      photos: photos.map((photo) => ({ ...photo, colour: colourOf.get(photo.fileId) ?? null })),
      cells,
      details,
      match: await this.match(shop.id, post.id, facts.code),
      ai,
      notes,
    };
  }

  /**
   * New products are saved hidden through the Excel import, then take the
   * post's photos. Existing ones only get the photos and the link: the
   * owner's price and stock are never changed by a post.
   */
  async save(
    shop: Hotel,
    input: {
      create: Array<{ item: ImportItem; post: PostLink }>;
      link: Array<{ productId: string; post: PostLink }>;
    },
  ): Promise<PostSaveResult[]> {
    const results: PostSaveResult[] = [];
    if (input.create.length) {
      const saved = await this.imports.save(shop, {
        items: input.create.map(({ item }) => ({ ...item, isNew: true })),
        existing: 'skip',
        active: false,
      });
      for (const [index, { item, post }] of input.create.entries()) {
        results.push(await this.attachNew(shop, item, post, saved[index]));
      }
    }
    for (const { productId, post } of input.link) {
      results.push(await this.attachExisting(shop, productId, post));
    }
    return results;
  }

  async forProduct(shop: Hotel, productId: string) {
    return (await this.posts.forProduct(shop.id, productId)).map((post) => ({
      mediaId: post.mediaId,
      permalink: post.permalink,
      mediaType: post.mediaType,
    }));
  }

  async unlink(shop: Hotel, mediaId: string): Promise<void> {
    await this.posts.unlink(shop.id, mediaId);
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private async access(shop: Hotel): Promise<InstagramAccess> {
    const accountId = shop.channel?.instagramAccountId;
    const credentials = accountId ? await this.secrets.instagram(shop.id) : null;
    if (!accountId || !credentials) {
      throw new ConflictException('Connect Instagram in Channels first.');
    }
    return { accountId, token: credentials.token };
  }

  private async links(shopId: string, mediaIds: string[]) {
    const posts = await this.posts.list(shopId, mediaIds);
    const products = new Map(
      (await this.store.list(shopId)).map((product) => [product.id, product] as const),
    );
    const linked = new Map<string, NonNullable<PostSummary['linked']>>();
    for (const post of posts) {
      const product = products.get(post.productId);
      if (product) {
        linked.set(post.mediaId, { productId: product.id, code: product.code, name: product.name });
      }
    }
    return linked;
  }

  private async match(shopId: string, mediaId: string, code: string | null) {
    const linked = (await this.links(shopId, [mediaId])).get(mediaId);
    if (linked) return { ...linked, linked: true };
    // A number alone ("Code 214") needs the type's prefix: import/check decides.
    if (!code || /^\d+$/.test(code)) return null;
    const product = await this.store.findByCodeKey(shopId, codeKeyOf(code));
    return product
      ? { productId: product.id, code: product.code, name: product.name, linked: false }
      : null;
  }

  /**
   * Downloads the post's photos (all at once) and makes their file rows, so
   * they have ids right away. `stored` finishes the upload to storage in the
   * background; `loaded` keeps the bytes for the photo reader meanwhile.
   */
  private async copyPhotos(shop: Hotel, post: InstagramMedia, notes: string[]) {
    const wanted = post.photos.slice(0, PRODUCT_LIMITS.photos);
    if (post.photos.length > wanted.length) {
      notes.push(`Only the first ${PRODUCT_LIMITS.photos} photos are taken.`);
    }
    const downloads = await Promise.all(wanted.map((photo) => this.media.download(photo.url)));

    const photos: Array<{ fileId: string; url: string }> = [];
    const loaded = new Map<string, ChatImage>();
    const uploads: Array<{ fileId: string; storageKey: string; bytes: Buffer; mimeType: string }> =
      [];
    let failed = 0;
    for (const [index, file] of downloads.entries()) {
      const check = file ? checkUpload(file.bytes, undefined, ['image']) : null;
      if (!file || !check?.ok) {
        failed += 1;
        continue;
      }
      const name = `instagram-${post.id}-${index + 1}.${check.file.extension}`;
      const stored = await this.files.createFile({
        hotelId: shop.id,
        kind: check.file.kind,
        mimeType: check.file.mimeType,
        size: file.bytes.length,
        originalName: name,
        storageKey: '',
      });
      const storageKey = `${shop.id}/${stored.id}.${check.file.extension}`;
      uploads.push({
        fileId: stored.id,
        storageKey,
        bytes: file.bytes,
        mimeType: check.file.mimeType,
      });
      loaded.set(stored.id, { mimeType: check.file.mimeType, bytes: file.bytes });
      photos.push({ fileId: stored.id, url: this.config.mediaUrl(stored.id, name) });
    }
    if (failed) notes.push(`${failed} photo${failed === 1 ? '' : 's'} could not be copied.`);
    if (!photos.length) {
      throw new BadRequestException(
        "This post's photos could not be copied from Instagram. Try again, or add the product by hand.",
      );
    }

    const stored = Promise.all(
      uploads.map(async (upload) => {
        try {
          await this.storage.put(upload.storageKey, upload.bytes, upload.mimeType);
          await this.files.setStorageKey(upload.fileId, upload.storageKey);
        } catch (error) {
          await this.files.deleteFile(upload.fileId);
          throw error;
        }
      }),
    ).then(() => undefined);
    // Awaited by the caller; this only stops an unhandled rejection if it returns early.
    stored.catch(() => undefined);
    return { photos, loaded, stored };
  }

  private async attachNew(
    shop: Hotel,
    item: ImportItem,
    post: PostLink,
    saved: ImportResult,
  ): Promise<PostSaveResult> {
    const base = { mediaId: post.mediaId, code: item.code };
    if (saved.status !== 'created') {
      return { ...base, status: 'failed', reason: saved.reason ?? 'Not saved.' };
    }
    const product = await this.store.findByCodeKey(shop.id, codeKeyOf(item.code));
    if (!product) return { ...base, status: 'failed', reason: 'Not saved.' };
    try {
      const photoFileIds = [...new Set([...product.photoFileIds, ...post.photoFileIds])].slice(
        0,
        PRODUCT_LIMITS.photos,
      );
      await this.products.update(shop, product.id, {
        photoFileIds,
        photoColours: [...product.photoColours, ...post.photoColours].filter((mark) =>
          photoFileIds.includes(mark.fileId),
        ),
      });
      await this.posts.link(shop.id, { ...post, productId: product.id });
      return { ...base, code: product.code, productId: product.id, status: 'created' };
    } catch (error) {
      // One post must not stop the others: the product itself is saved.
      return {
        ...base,
        code: product.code,
        productId: product.id,
        status: 'failed',
        reason:
          `The product is saved, but not linked to its post. Import the post again and choose ${product.code}. ${this.reasonOf(post, error)}`.trim(),
      };
    }
  }

  private async attachExisting(
    shop: Hotel,
    productId: string,
    post: PostLink,
  ): Promise<PostSaveResult> {
    const base = { mediaId: post.mediaId, productId };
    const already = await this.posts.find(shop.id, post.mediaId);
    try {
      const product = await this.products.get(shop, productId);
      // Linked before: its photos are there, so a second import adds none.
      if (already?.productId !== productId) {
        const room = PRODUCT_LIMITS.photos - product.photos.length;
        const photoFileIds = post.photoFileIds.slice(0, Math.max(0, room));
        if (photoFileIds.length) await this.products.addPhotos(shop, productId, photoFileIds);
      }
      await this.posts.link(shop.id, { ...post, productId });
      return { ...base, code: product.code, status: 'linked' };
    } catch (error) {
      return {
        ...base,
        status: 'failed',
        reason: this.reasonOf(post, error) || 'Not linked. Try again.',
      };
    }
  }

  /** Empty for our own faults: those are for the log, not the owner. */
  private reasonOf(post: PostLink, error: unknown): string {
    if (error instanceof HttpException) return error.message;
    this.logger.error(`Instagram post ${post.mediaId}: ${(error as Error).message}`);
    return '';
  }
}
