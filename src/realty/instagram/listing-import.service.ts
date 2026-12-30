import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Hotel } from '../../generated/prisma-mongo';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { HotelSecretService } from '../../hotels/hotel-secret.service';
import { industryOf } from '../../hotels/industry';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { InstagramPublishRepository } from '../../prisma/mongo/repositories/instagram-publish.repository';
import { ListingRepository } from '../../prisma/mongo/repositories/listing.repository';
import {
  INSTAGRAM_MEDIA,
  type InstagramAccess,
  type InstagramMedia,
  type InstagramMediaClient,
} from '../../retail/instagram/instagram-media';
import { knownPlaces } from '../chat/search';
import { LISTING_LIMITS, publicListing } from '../listings/listing-types';
import { ListingsService } from '../listings/listings.service';
import { storePhotos } from '../photo-copy';
import { draftFromCaption } from './caption-draft';

const CHECK_EVERY_MS = 15 * 60 * 1_000;
const FIRST_CHECK_AFTER_MS = 90 * 1_000;
/** Posts read per check: more than a business posts in 15 minutes. */
const RECENT = 24;

export interface RecentPost {
  id: string;
  caption: string | null;
  isReel: boolean;
  /** Meta's link, for the grid only: it expires. */
  thumbnailUrl: string | null;
  permalink: string | null;
  postedAt: string | null;
  /** The listing made from this post, or the one it was posted from. */
  listing: { id: string; code: string; title: string; status: string } | null;
  /** Posted from the Posts page (from a listing), so it is not a new listing. */
  madeHere: boolean;
}

export interface CheckResult {
  connected: boolean;
  /** The first check only notes the time, so older posts are not imported. */
  first: boolean;
  created: Array<{ id: string; code: string; title: string }>;
  failed: number;
}

/**
 * Real estate: each new post on the business's Instagram becomes a draft
 * listing (photos and what the caption says), for the owner to finish and
 * publish. Checked every 15 minutes, and on demand from the Listings page;
 * Instagram sends no webhook for an account's own new posts.
 */
@Injectable()
export class ListingImportService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ListingImportService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private readonly hotels: HotelRepository,
    private readonly secrets: HotelSecretService,
    private readonly listings: ListingRepository,
    private readonly listingsService: ListingsService,
    private readonly publishes: InstagramPublishRepository,
    private readonly files: ContentRepository,
    @Inject(INSTAGRAM_MEDIA) private readonly media: InstagramMediaClient,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  onApplicationBootstrap(): void {
    const run = () =>
      void this.sweep().catch((error: Error) => {
        this.logger.warn(`Instagram listing check failed: ${error.message}`);
      });
    this.timers = [setTimeout(run, FIRST_CHECK_AFTER_MS), setInterval(run, CHECK_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  /** Every active real-estate business with Instagram connected. */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let created = 0;
    try {
      const all = await this.hotels.list({ status: 'active', take: 1_000 });
      for (const shop of all) {
        if (industryOf(shop) !== 'realty' || !shop.channel?.instagramAccountId) continue;
        try {
          created += (await this.check(shop)).created.length;
        } catch (error) {
          this.logger.warn(`Instagram check for ${shop.slug}: ${(error as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
    return created;
  }

  /** New posts since the last check become drafts, oldest first. */
  async check(shop: Hotel): Promise<CheckResult> {
    const access = await this.accessOrNull(shop);
    if (!access) return { connected: false, first: false, created: [], failed: 0 };
    const page = await this.media.list(access, null, RECENT);
    const newest = page.media.reduce<Date | null>((top, post) => {
      const at = post.postedAt ? new Date(post.postedAt) : null;
      return at && (!top || at > top) ? at : top;
    }, null);
    const since = shop.realtySettings?.instagramCheckedUntil ?? null;
    if (!since) {
      await this.markChecked(shop, newest ?? new Date());
      return { connected: true, first: true, created: [], failed: 0 };
    }

    const fresh = page.media.filter(
      (post) => post.postedAt && new Date(post.postedAt) > since && post.photos.length,
    );
    const ids = fresh.map((post) => post.id);
    const [listed, madeHere] = await Promise.all([
      this.listings.withInstagramMedia(shop.id, ids),
      this.publishes.madeHere(shop.id, ids),
    ]);
    const skip = new Set([...listed.map((row) => row.instagramMediaId), ...madeHere]);
    const created: CheckResult['created'] = [];
    let failed = 0;
    const oldestFirst = fresh
      .filter((post) => !skip.has(post.id))
      .sort((a, b) => Date.parse(a.postedAt as string) - Date.parse(b.postedAt as string));
    for (const post of oldestFirst) {
      try {
        const listing = await this.makeDraft(shop, post);
        created.push({ id: listing.id, code: listing.code, title: listing.title });
      } catch (error) {
        if (error instanceof ConflictException) continue;
        failed += 1;
        this.logger.warn(
          `Draft from Instagram post ${post.id} (${shop.slug}): ${(error as Error).message}`,
        );
      }
    }
    // A post that failed is not tried again by itself; the owner can make it from the list.
    if (newest && newest > since) await this.markChecked(shop, newest);
    if (created.length) {
      this.logger.log(`${created.length} draft listing(s) from Instagram for ${shop.slug}`);
    }
    return { connected: true, first: false, created, failed };
  }

  /** The Listings page's "From Instagram" list. */
  async recent(shop: Hotel): Promise<{ posts: RecentPost[] }> {
    const access = await this.access(shop);
    const page = await this.media.list(access, null, RECENT);
    const ids = page.media.map((post) => post.id);
    const [listed, madeHere, made] = await Promise.all([
      this.listings.withInstagramMedia(shop.id, ids),
      this.publishes.madeHere(shop.id, ids),
      this.publishes.listingsOf(shop.id, ids),
    ]);
    const byMedia = new Map(listed.map((row) => [row.instagramMediaId as string, row]));
    const fromListing = new Map<string, RecentPost['listing']>();
    for (const [mediaId, listingId] of made) {
      const listing = await this.listings.find(shop.id, listingId);
      if (listing) fromListing.set(mediaId, publicView(listing));
    }
    return {
      posts: page.media.map((post) => {
        const own = byMedia.get(post.id);
        return {
          id: post.id,
          caption: post.caption,
          isReel: post.productType === 'REELS',
          thumbnailUrl: post.photos[0]?.url ?? null,
          permalink: post.permalink,
          postedAt: post.postedAt,
          listing: own ? publicView(own) : (fromListing.get(post.id) ?? null),
          madeHere: madeHere.has(post.id),
        };
      }),
    };
  }

  /** "Make a draft" on one post, old or new. */
  async draft(shop: Hotel, mediaId: string) {
    const access = await this.access(shop);
    const post = await this.media.get(access, mediaId);
    if (!post || (post.ownerId && post.ownerId !== access.accountId)) {
      throw new NotFoundException('This post was not found on your Instagram account.');
    }
    const listing = await this.makeDraft(shop, post);
    return this.listingsService.get(shop, listing.id);
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async makeDraft(shop: Hotel, post: InstagramMedia) {
    const existing = await this.listings.byInstagramMedia(shop.id, post.id);
    if (existing) throw new ConflictException(`This post is already ${existing.code}.`);
    const photoFileIds = await this.copyPhotos(shop, post);
    const all = await this.listings.list(shop.id);
    const places = knownPlaces(all.map((listing) => ({ ...publicListing(listing), photos: [] })));
    const input = draftFromCaption(post.caption, {
      places,
      city: shop.address?.city ?? null,
      photoFileIds,
    });
    input.owner = {
      name: null,
      phone: null,
      notes: `Made from an Instagram post${post.permalink ? `: ${post.permalink}` : ''}. Check the area, city, price and details, then mark it Available.`,
    };
    const origin = { instagramMediaId: post.id };
    try {
      return await this.listingsService.create(shop, input, origin);
    } catch (error) {
      // The caption's code is taken: pick the next free one instead.
      if (input.code && error instanceof ConflictException && /already used/.test(error.message)) {
        return this.listingsService.create(shop, { ...input, code: null }, origin);
      }
      throw error;
    }
  }

  /** The post's photos, copied into the business's files (Meta's links expire). */
  private async copyPhotos(shop: Hotel, post: InstagramMedia): Promise<string[]> {
    const wanted = post.photos.slice(0, LISTING_LIMITS.photos);
    const downloads = await Promise.all(wanted.map((photo) => this.media.download(photo.url)));
    const ids = await storePhotos(
      shop.id,
      downloads.map((file, index) =>
        file ? { bytes: file.bytes, name: `instagram-${post.id}-${index + 1}` } : null,
      ),
      { files: this.files, storage: this.storage, logger: this.logger },
    );
    if (!ids.length) {
      throw new BadRequestException(
        "This post's photos could not be copied from Instagram. Try again, or add the listing by hand.",
      );
    }
    return ids;
  }

  private async markChecked(shop: Hotel, at: Date): Promise<void> {
    await this.hotels.update(shop.id, {
      realtySettings: {
        upsert: {
          set: { landmarks: [], instagramCheckedUntil: at },
          update: { instagramCheckedUntil: at },
        },
      },
    });
  }

  private async accessOrNull(shop: Hotel): Promise<InstagramAccess | null> {
    const accountId = shop.channel?.instagramAccountId;
    const credentials = accountId ? await this.secrets.instagram(shop.id) : null;
    return accountId && credentials ? { accountId, token: credentials.token } : null;
  }

  private async access(shop: Hotel): Promise<InstagramAccess> {
    const access = await this.accessOrNull(shop);
    if (!access) throw new ConflictException('Connect Instagram in Channels first.');
    return access;
  }
}

function publicView(listing: { id: string; code: string; title: string; status: string }) {
  return { id: listing.id, code: listing.code, title: listing.title, status: listing.status };
}
