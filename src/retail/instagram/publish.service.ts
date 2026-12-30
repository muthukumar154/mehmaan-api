import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Hotel, InstagramPublish } from '../../generated/prisma-mongo';
import { ConfigService } from '../../config/config.service';
import { checkUpload } from '../../content/files';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { HotelSecretService } from '../../hotels/hotel-secret.service';
import { ModelService } from '../../llm/model.service';
import { completeStructured } from '../../llm/structured';
import { MailService } from '../../mail/mail.service';
import { startTrace } from '../../observability/tracing';
import { AiUsageRepository } from '../../prisma/mongo/repositories/ai-usage.repository';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { ConversationRepository } from '../../prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import {
  InstagramPublishRepository,
  type PublishStatus,
} from '../../prisma/mongo/repositories/instagram-publish.repository';
import { InstagramPostRepository } from '../../prisma/mongo/repositories/instagram-post.repository';
import { OutboxJobRepository } from '../../prisma/mongo/repositories/outbox.repository';
import { ListingRepository } from '../../prisma/mongo/repositories/listing.repository';
import { ProductRepository } from '../../prisma/mongo/repositories/product.repository';
import { publicListing } from '../../realty/listings/listing-types';
import { detailText } from '../../realty/chat/replies';
import { WHATSAPP_TRANSPORT, type WhatsAppTransport } from '../../whatsapp/transport';
import type { Lang } from '../language';
import { indianDay } from '../products/photo-details.service';
import { ProductsService } from '../products/products.service';
import type { InstagramAccess } from './instagram-media';
import {
  INSTAGRAM_PUBLISHER,
  PublishError,
  type AudioTrack,
  type InstagramPublisher,
} from './instagram-publish.client';
import { REEL_RENDERER, type ReelRenderer } from './reel-renderer';
import {
  captionAnswerSchema,
  captionFacts,
  captionProblem,
  captionPrompt,
  photoCaptionPrompt,
  CONTAINER_WAIT,
  finishCaption,
  listingCaptionPrompt,
  photoProblem,
  REEL_CONTAINER_WAIT,
  reelProblem,
  RETRY_DELAYS_MS,
  scheduleProblem,
  shopLanguage,
} from './publish-rules';

export const INSTAGRAM_PUBLISH_JOB = 'instagram.publish';
/** Makes a Reel's video as soon as it is saved, so posting time only uploads. */
export const INSTAGRAM_RENDER_JOB = 'instagram.render';

/** Music search answers, per shop and query; the preview links in them expire in ~1.5 days. */
const MUSIC_CACHE_MS = 10 * 60_000;
const PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

/** Only Meta's own CDNs are fetched for previews (never a URL from elsewhere). Exported for tests. */
export function isMetaCdn(link: string): boolean {
  try {
    const url = new URL(link);
    return (
      url.protocol === 'https:' &&
      (/(^|\.)fbcdn\.net$/.test(url.hostname) || /(^|\.)cdninstagram\.com$/.test(url.hostname))
    );
  } catch {
    return false;
  }
}

/** Caption drafts share the shop's daily AI count with "Fill from photo". */
export const CAPTION_DRAFTS_PER_DAY = 100;

/** A run that died mid-publish (a crash or deploy) may be picked up after this. */
const STUCK_AFTER_MS = 5 * 60_000;

export type PostTab = 'scheduled' | 'published' | 'failed';

const TAB_STATUSES: Record<PostTab, PublishStatus[]> = {
  scheduled: ['scheduled', 'publishing'],
  published: ['published'],
  failed: ['failed'],
};

export interface PostView {
  id: string;
  status: PublishStatus;
  product: { id: string; code: string; name: string } | null;
  /** Real estate: the listing the post shows. */
  listing: { id: string; code: string; title: string } | null;
  imageUrl: string;
  caption: string;
  scheduledFor: string;
  publishedAt: string | null;
  permalink: string | null;
  /** Instagram's id once published (for "make a product from this post"). */
  mediaId: string | null;
  /** Retries so far after temporary errors. */
  attempts: number;
  lastError: string | null;
  createdAt: string;
  kind: 'photo' | 'reel';
  music: PostMusic | null;
  reelSeconds: number | null;
  videoUrl: string | null;
}

export interface PostMusic {
  audioId: string;
  title: string;
  artist: string | null;
  durationMs: number;
  coverUrl: string | null;
}

/** With a song the post goes out as a Reel of the photo. */
export interface ReelInput {
  audioId: string;
  seconds: number;
}

/** What a caption is drafted from: a product's or a listing's facts, or the photo alone. */
export type CaptionSource = { productId: string } | { listingId: string } | { imageFileId: string };

export interface PostInput {
  /** Null: a plain photo post (an offer, new arrivals, a greeting). */
  productId: string | null;
  /** Real estate: the listing the post shows (instead of a product). */
  listingId?: string | null;
  imageFileId: string;
  caption: string;
  /** Null: post now. */
  scheduledFor: Date | null;
  /** Null or missing: a photo post. */
  reel?: ReelInput | null;
}

type Clock = () => Date;
type Sleep = (ms: number) => Promise<void>;

/** The Posts page: photo posts to the shop's Instagram, now or later. */
@Injectable()
export class InstagramPublishService {
  private readonly logger = new Logger(InstagramPublishService.name);
  /** Replaced in tests. */
  now: Clock = () => new Date();
  sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  private readonly musicCache = new Map<string, { at: number; tracks: AudioTrack[] }>();

  constructor(
    private readonly posts: InstagramPublishRepository,
    private readonly links: InstagramPostRepository,
    private readonly store: ProductRepository,
    private readonly products: ProductsService,
    private readonly files: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly jobs: OutboxJobRepository,
    private readonly secrets: HotelSecretService,
    private readonly usage: AiUsageRepository,
    private readonly model: ModelService,
    private readonly conversations: ConversationRepository,
    private readonly config: ConfigService,
    @Inject(INSTAGRAM_PUBLISHER) private readonly publisher: InstagramPublisher,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(REEL_RENDERER) private readonly renderer: ReelRenderer,
    @Optional() private readonly mail?: MailService,
    @Optional() @Inject(WHATSAPP_TRANSPORT) private readonly whatsapp?: WhatsAppTransport,
    /** Real estate's listings; posts from a listing need it. */
    @Optional() private readonly listings?: ListingRepository,
  ) {}

  private async listing(shopId: string, id: string) {
    const listing = this.listings ? await this.listings.find(shopId, id) : null;
    if (!listing) throw new NotFoundException('This listing was not found.');
    return listing;
  }

  // ── The Posts page ──────────────────────────────────────────────────

  async list(shop: Hotel, tab: PostTab) {
    const rows = await this.posts.list(shop.id, TAB_STATUSES[tab]);
    const counts = await this.posts.counts(shop.id);
    // Opening the Failed tab counts as seeing them.
    if (tab === 'failed' && counts.failedUnseen) await this.posts.markFailuresSeen(shop.id);
    return {
      posts: await this.views(shop.id, rows),
      counts: {
        scheduled: counts.scheduled + counts.publishing,
        published: counts.published,
        failed: counts.failed,
        failedUnseen: tab === 'failed' ? 0 : counts.failedUnseen,
      },
      instagram: {
        connected: Boolean(shop.channel?.instagramAccountId),
        username: shop.channel?.instagramUsername ?? null,
      },
      settings: postSettingsOf(shop),
    };
  }

  /** The cropped JPEG, as the body. Kept only if a post uses it (like any upload). */
  async uploadPhoto(
    shop: Hotel,
    bytes: Buffer | undefined,
    contentType: string | undefined,
    forReel = false,
  ) {
    const check = checkUpload(bytes, contentType, ['image']);
    if (!check.ok) throw new BadRequestException(check.error);
    const problem = photoProblem(bytes as Buffer, forReel);
    if (problem) throw new BadRequestException(problem);
    const name = `instagram-post-${Date.now()}.jpg`;
    const file = await this.files.createFile({
      hotelId: shop.id,
      kind: 'image',
      mimeType: 'image/jpeg',
      size: (bytes as Buffer).length,
      originalName: name,
      storageKey: '',
    });
    const storageKey = `${shop.id}/${file.id}.jpg`;
    try {
      await this.storage.put(storageKey, bytes as Buffer, 'image/jpeg');
      await this.files.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.files.deleteFile(file.id);
      throw error;
    }
    return { fileId: file.id, url: this.config.mediaUrl(file.id, name) };
  }

  /** Instagram's music cleared for apps; trending when `query` is empty. */
  async searchMusic(shop: Hotel, query: string): Promise<AudioTrack[]> {
    this.requireInstagram(shop);
    const key = `${shop.id}:${query.trim().toLowerCase()}`;
    const cached = this.musicCache.get(key);
    if (cached && this.now().getTime() - cached.at < MUSIC_CACHE_MS) return cached.tracks;
    let tracks: AudioTrack[];
    try {
      tracks = await this.publisher.searchAudio(await this.access(shop), query);
    } catch (error) {
      throw new ServiceUnavailableException(
        error instanceof PublishError && error.kind === 'permanent'
          ? error.message
          : 'Instagram music did not load. Try again.',
      );
    }
    if (this.musicCache.size > 500) this.musicCache.clear();
    this.musicCache.set(key, { at: this.now().getTime(), tracks });
    return tracks;
  }

  /**
   * A song's short preview, fetched by us: browsers (and blockers in them)
   * often refuse Meta's CDN, and the link expires in ~1.5 days anyway.
   */
  async musicPreview(
    shop: Hotel,
    audioId: string,
  ): Promise<{ bytes: Buffer; contentType: string }> {
    this.requireInstagram(shop);
    let link: string | null = null;
    for (const [key, entry] of this.musicCache) {
      if (!key.startsWith(`${shop.id}:`)) continue;
      link = entry.tracks.find((track) => track.audioId === audioId)?.previewUrl ?? null;
      if (link) break;
    }
    if (!link) {
      const track = await this.publisher.audio(await this.access(shop), audioId).catch(() => null);
      link = track?.previewUrl ?? null;
    }
    if (!link || !isMetaCdn(link)) {
      throw new NotFoundException('Instagram gives no preview of this song.');
    }
    const response = await fetch(link, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const length = Number(response?.headers.get('content-length') ?? 0);
    if (!response?.ok || length > PREVIEW_MAX_BYTES) {
      throw new ServiceUnavailableException("The song's preview did not load. Try again.");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > PREVIEW_MAX_BYTES) {
      throw new ServiceUnavailableException("The song's preview is too big to play here.");
    }
    return { bytes, contentType: response.headers.get('content-type') ?? 'audio/mp4' };
  }

  /**
   * An editable caption in the shop's language: from the product's facts, or,
   * for a post with no product, from the photo. Saves nothing.
   */
  async draftCaption(shop: Hotel, source: CaptionSource, wanted: Lang | null) {
    const listing = 'listingId' in source ? await this.listing(shop.id, source.listingId) : null;
    const product = 'productId' in source ? await this.store.find(shop.id, source.productId) : null;
    if ('productId' in source && !product) {
      throw new NotFoundException('This product was not found.');
    }
    const photo =
      'imageFileId' in source ? await this.readPhoto(shop.id, source.imageFileId) : null;
    const lang = wanted ?? (await this.languageOf(shop.id));
    if ((await this.usage.add(shop.id, indianDay(this.now()))) > CAPTION_DRAFTS_PER_DAY) {
      throw new HttpException(
        `You have used AI drafts ${CAPTION_DRAFTS_PER_DAY} times today. Write the caption yourself, or try again tomorrow.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    let facts: string | null = null;
    if (listing) {
      // The same facts customers get in chat, never the owner; no map link.
      facts = detailText({ ...publicListing(listing), photos: [] }, 'en')
        .split('\n')
        .filter((line) => !line.startsWith('Map: '))
        .join('\n');
    } else if (product) {
      const [variants, types] = await Promise.all([
        this.store.variants(shop.id, [product.id]),
        this.products.types(shop.id),
      ]);
      const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
      facts = captionFacts({
        code: product.code,
        name: product.name,
        description: product.description,
        price: product.price,
        offerPrice: product.offerPrice,
        sizes: unique(variants.filter((v) => v.inStock).map((v) => v.size)),
        colours: unique(variants.map((v) => v.colour)),
        typeLabel: types.find((type) => type.id === product.type)?.label ?? product.type,
      });
    }

    const answer = await startTrace(
      {
        name: 'caption-draft',
        // The photo itself is never sent to Langfuse.
        input: { source: listing ? 'listing' : product ? 'product' : 'photo', facts, lang },
        shared: { business: shop.slug },
        tags: [listing ? 'realty' : 'retail', 'instagram-post'],
      },
      async (trace) => {
        try {
          const result = await completeStructured({
            model: this.model,
            system: listing
              ? listingCaptionPrompt(lang)
              : facts
                ? captionPrompt(lang)
                : photoCaptionPrompt(lang),
            messages: [
              facts
                ? { role: 'user', content: facts }
                : {
                    role: 'user',
                    content: 'The photo to post.',
                    images: [{ mimeType: 'image/jpeg', bytes: photo as Buffer }],
                  },
            ],
            schema: captionAnswerSchema,
            maxTokens: 500,
            temperature: 0.7,
          });
          trace.update({ output: result.value });
          return result.value;
        } catch (error) {
          this.logger.warn(`Caption draft failed: ${(error as Error).message}`);
          trace.update({ output: { error: (error as Error).message }, level: 'ERROR' });
          throw new ServiceUnavailableException(
            'The AI draft did not come. Try again, or write the caption yourself.',
          );
        }
      },
    );
    const caption = finishCaption({
      text: answer.caption,
      code: listing?.code ?? product?.code ?? null,
      lang,
      shopHashtags: postSettingsOf(shop).hashtags,
      suggested: answer.hashtags,
      listing: Boolean(listing),
    });
    return { caption, lang };
  }

  async create(shop: Hotel, userId: string, input: PostInput): Promise<PostView> {
    this.requireInstagram(shop);
    const product = input.productId ? await this.store.find(shop.id, input.productId) : null;
    if (input.productId && !product) throw new NotFoundException('This product was not found.');
    const listing = input.listingId ? await this.listing(shop.id, input.listingId) : null;
    const problem = captionProblem(input.caption);
    if (problem) throw new BadRequestException(problem);
    if (input.scheduledFor) {
      const late = scheduleProblem(input.scheduledFor, this.now());
      if (late) throw new BadRequestException(late);
    }
    await this.checkPhoto(shop.id, input.imageFileId, Boolean(input.reel));
    const music = input.reel ? await this.checkMusic(shop, input.reel) : null;

    const row = await this.posts.create({
      hotelId: shop.id,
      productId: product?.id ?? null,
      ...(listing ? { listingId: listing.id } : {}),
      imageFileId: input.imageFileId,
      caption: input.caption.trim(),
      scheduledFor: input.scheduledFor ?? this.now(),
      createdBy: userId,
      ...(input.reel && music
        ? { kind: 'reel', music, reelSeconds: input.reel.seconds }
        : { kind: 'photo' }),
    });
    await this.files.markLinked([input.imageFileId]);
    if (row.kind === 'reel') await this.enqueueRender(row);
    await this.enqueue(row, 'first');
    return (await this.views(shop.id, [row]))[0];
  }

  /** Caption, time, or a Reel's song and length, only before it is posted. */
  async update(
    shop: Hotel,
    id: string,
    input: { caption?: string; scheduledFor?: Date; reel?: ReelInput },
  ) {
    const row = await this.require(shop.id, id);
    if (input.reel && row.kind !== 'reel') {
      throw new BadRequestException('Only a Reel has music. Make a new post to add a song.');
    }
    const music = input.reel ? await this.checkMusic(shop, input.reel) : null;
    const newLength = input.reel ? input.reel.seconds !== row.reelSeconds : false;
    if (input.caption !== undefined) {
      const problem = captionProblem(input.caption);
      if (problem) throw new BadRequestException(problem);
    }
    if (input.scheduledFor) {
      const late = scheduleProblem(input.scheduledFor, this.now());
      if (late) throw new BadRequestException(late);
    }
    const moved = await this.posts.move(row.id, ['scheduled'], {
      ...(input.caption !== undefined ? { caption: input.caption.trim() } : {}),
      ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
      ...(input.reel && music
        ? {
            music,
            reelSeconds: input.reel.seconds,
            // A new length needs a new video, and Instagram a new container.
            ...(newLength ? { videoFileId: null } : {}),
            containerId: null,
          }
        : {}),
    });
    if (!moved)
      throw new ConflictException('This post is no longer waiting, so it cannot be changed.');
    const next = await this.require(shop.id, id);
    if (newLength) await this.enqueueRender(next);
    // The old job still runs at the old time and finds the post not due yet.
    if (input.scheduledFor) await this.enqueue(next, `at-${input.scheduledFor.getTime()}`);
    return (await this.views(shop.id, [next]))[0];
  }

  async cancel(shop: Hotel, id: string) {
    const row = await this.require(shop.id, id);
    if (!(await this.posts.move(row.id, ['scheduled'], { status: 'cancelled' }))) {
      throw new ConflictException('This post is no longer waiting, so it cannot be cancelled.');
    }
    return { ok: true };
  }

  /**
   * The product a post shows, set or changed after it was made (or cleared).
   * A published post is linked at once, so comments on it get the product's
   * replies and it shows on the product; a waiting one links when it posts.
   */
  async setProduct(shop: Hotel, id: string, productId: string | null) {
    const row = await this.require(shop.id, id);
    if (productId && !(await this.store.find(shop.id, productId))) {
      throw new NotFoundException('This product was not found.');
    }
    const status = row.status as PublishStatus;
    if (!['scheduled', 'failed', 'published'].includes(status)) {
      throw new ConflictException(
        row.status === 'cancelled'
          ? 'This post was cancelled.'
          : 'This post is being posted right now. Try again in a minute.',
      );
    }
    // Only from the state we read, so a post going out meanwhile is not missed.
    if (!(await this.posts.move(row.id, [status], { productId }))) {
      throw new ConflictException('This post just changed. Refresh and try again.');
    }
    if (status === 'published' && row.mediaId) {
      if (productId) {
        await this.links.link(shop.id, {
          mediaId: row.mediaId,
          productId,
          permalink: row.permalink,
          mediaType: row.kind === 'reel' ? 'VIDEO' : 'IMAGE',
        });
      } else {
        await this.links.unlink(shop.id, row.mediaId);
      }
    }
    return (await this.views(shop.id, [await this.require(shop.id, id)]))[0];
  }

  /** A failed post, tried again now. */
  async retry(shop: Hotel, id: string) {
    this.requireInstagram(shop);
    const row = await this.require(shop.id, id);
    const at = this.now();
    const moved = await this.posts.move(row.id, ['failed'], {
      status: 'scheduled',
      scheduledFor: at,
      attempts: 0,
      lastError: null,
      failureSeenAt: null,
    });
    if (!moved) throw new ConflictException('Only a failed post can be tried again.');
    const next = await this.require(shop.id, id);
    await this.enqueue(next, `retry-${at.getTime()}`);
    return (await this.views(shop.id, [next]))[0];
  }

  /** Default hashtags, and the owner's WhatsApp alert. */
  async saveSettings(shop: Hotel, input: PostSettings): Promise<PostSettings> {
    const updated = await this.hotels.update(shop.id, {
      postSettings: {
        set: {
          hashtags: input.hashtags,
          alertPhone: input.alertPhone,
          alertTemplate: input.alertTemplate,
          alertTemplateLanguage: input.alertTemplateLanguage,
        },
      },
    });
    return postSettingsOf(updated);
  }

  // ── The job ─────────────────────────────────────────────────────────

  /** Runs one try. Never throws: retries are scheduled here, not by the worker. */
  async run(id: string): Promise<'published' | 'retrying' | 'failed' | 'skipped'> {
    const row = await this.posts.findById(id);
    const now = this.now();
    if (!row) return 'skipped';
    const stuck =
      row.status === 'publishing' && now.getTime() - row.updatedAt.getTime() > STUCK_AFTER_MS;
    if (row.status !== 'scheduled' && !stuck) return 'skipped';
    // Rescheduled to later: the job for the new time will run it.
    if (row.scheduledFor.getTime() > now.getTime() + 30_000) return 'skipped';
    if (
      !(await this.posts.move(row.id, stuck ? ['publishing'] : ['scheduled'], {
        status: 'publishing',
      }))
    ) {
      return 'skipped';
    }

    const shop = await this.hotels.findById(row.hotelId);
    try {
      if (!shop) throw new PublishError('permanent', 'The shop was not found.');
      await this.publishNow(shop, row);
      return 'published';
    } catch (error) {
      const failure =
        error instanceof PublishError
          ? error
          : new PublishError(
              'temporary',
              'Something went wrong on our side. We will try again.',
              (error as Error).message,
            );
      const attempts = row.attempts + 1;
      this.logger.warn(
        `Instagram post ${row.id} try ${attempts} failed (${failure.kind}): ${failure.detail ?? failure.message}`,
      );
      if (failure.kind === 'temporary' && attempts <= RETRY_DELAYS_MS.length) {
        await this.posts.update(row.id, {
          status: 'scheduled',
          attempts,
          lastError: failure.message,
        });
        const delay = RETRY_DELAYS_MS[attempts - 1];
        await this.jobs.enqueue({
          type: INSTAGRAM_PUBLISH_JOB,
          payload: { publishId: row.id },
          idempotencyKey: `ig-publish:${row.id}:try-${attempts}:${row.scheduledFor.getTime()}`,
          runAt: new Date(now.getTime() + delay),
        });
        return 'retrying';
      }
      await this.posts.update(row.id, {
        status: 'failed',
        attempts,
        lastError: failure.message,
        failureSeenAt: null,
      });
      if (shop) await this.alert(shop, { ...row, attempts }, failure.message);
      return 'failed';
    }
  }

  private async publishNow(shop: Hotel, row: InstagramPublish): Promise<void> {
    const access = await this.access(shop);
    const file = await this.files.findFile(row.imageFileId);
    if (!file?.storageKey) {
      throw new PublishError('permanent', 'The photo is gone. Make the post again.');
    }
    const imageUrl = this.config.mediaUrl(file.id, file.originalName);
    if (/^https?:\/\/(localhost|127\.|\[::1\])/i.test(imageUrl)) {
      throw new PublishError(
        'permanent',
        'Instagram cannot fetch photos from this server (APP_BASE_URL is a local address).',
      );
    }
    const reel = row.kind === 'reel';
    const music = row.music;
    if (reel && (!music || !row.reelSeconds)) {
      throw new PublishError('permanent', 'This Reel has no song. Make the post again.');
    }
    const videoUrl = reel ? await this.videoUrl(row) : null;
    const wait = reel ? REEL_CONTAINER_WAIT : CONTAINER_WAIT;

    let containerId = row.containerId;
    if (!containerId) {
      const left = await this.publisher.quotaLeft(access);
      if (left === 0) {
        throw new PublishError(
          'permanent',
          "You have reached Instagram's limit of posts for 24 hours. Try again tomorrow.",
        );
      }
      containerId = await this.publisher.createContainer(
        access,
        reel && videoUrl && music
          ? { kind: 'reel', videoUrl, audioId: music.audioId, caption: row.caption }
          : { kind: 'photo', imageUrl, caption: row.caption },
      );
      await this.posts.update(row.id, { containerId });
    }

    let status = await this.publisher.containerStatus(access, containerId);
    for (let poll = 1; status === 'IN_PROGRESS' && poll < wait.polls; poll++) {
      await this.sleep(wait.everyMs);
      status = await this.publisher.containerStatus(access, containerId);
    }
    if (status === 'EXPIRED' || status === 'ERROR') {
      // A fresh container next time: Instagram may not have fetched the photo.
      await this.posts.update(row.id, { containerId: null });
      throw new PublishError(
        'temporary',
        `Instagram could not read the ${reel ? 'video' : 'photo'}. We will try again.`,
        `container ${status}`,
      );
    }
    if (status === 'IN_PROGRESS') {
      throw new PublishError(
        'temporary',
        `Instagram is still reading the ${reel ? 'video' : 'photo'}. We will try again.`,
      );
    }

    // PUBLISHED: an earlier run posted it but its answer was lost.
    const mediaId =
      status === 'PUBLISHED' ? null : await this.publisher.publish(access, containerId);
    const permalink = mediaId ? await this.publisher.permalink(access, mediaId) : null;
    await this.posts.update(row.id, {
      status: 'published',
      mediaId,
      permalink,
      publishedAt: this.now(),
      lastError: null,
    });
    if (mediaId && row.productId) {
      // Comments on the new post get this product's replies.
      await this.links.link(shop.id, {
        mediaId,
        productId: row.productId,
        permalink,
        mediaType: reel ? 'VIDEO' : 'IMAGE',
      });
    }
    this.logger.log(
      `Instagram ${reel ? 'Reel' : 'post'} ${row.id} published for ${shop.slug} (${mediaId ?? 'no id'})`,
    );
  }

  /** Email and WhatsApp. The Posts page badge comes from the row itself. Never throws. */
  private async alert(shop: Hotel, row: InstagramPublish, reason: string): Promise<void> {
    const product = row.productId
      ? await this.store.find(shop.id, row.productId).catch(() => null)
      : null;
    const listing =
      row.listingId && this.listings
        ? await this.listings.find(shop.id, row.listingId).catch(() => null)
        : null;
    // A post with no product (or one deleted since) is named as such.
    const code =
      listing?.code ?? product?.code ?? (row.kind === 'reel' ? 'your Reel' : 'your photo post');
    const when = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }).format(row.scheduledFor);
    const key = `${row.id}:${row.scheduledFor.getTime()}`;
    try {
      await this.mail?.notifyPostFailed({
        hotel: shop,
        key,
        data: {
          code,
          productName:
            listing?.title ??
            product?.name ??
            (row.kind === 'reel' ? 'Your Reel' : 'Your photo post'),
          when,
          reason,
        },
      });
    } catch (error) {
      this.logger.warn(`Failed-post email for ${row.id} not queued: ${(error as Error).message}`);
    }

    const settings = postSettingsOf(shop);
    const phoneNumberId = shop.channel?.whatsappPhoneNumberId;
    if (!settings.alertPhone || !settings.alertTemplate || !phoneNumberId) return;
    if (!this.whatsapp?.sendTemplate) return;
    try {
      const credentials = await this.secrets.whatsApp(shop.id);
      if (!credentials) return;
      await this.whatsapp.sendTemplate({
        phoneNumberId,
        token: credentials.token,
        to: settings.alertPhone,
        name: settings.alertTemplate,
        language: settings.alertTemplateLanguage ?? 'en',
        bodyParams: [code, reason],
      });
    } catch (error) {
      this.logger.warn(
        `Failed-post WhatsApp alert for ${row.id} not sent: ${(error as Error).message}`,
      );
    }
  }

  /** The render job: makes the Reel's video now so posting time only uploads. Never throws. */
  async render(id: string): Promise<'rendered' | 'skipped' | 'failed'> {
    const row = await this.posts.findById(id);
    if (!row || row.kind !== 'reel' || row.videoFileId || row.status !== 'scheduled') {
      return 'skipped';
    }
    try {
      await this.videoUrl(row);
      return 'rendered';
    } catch (error) {
      // Posting time renders again and reports a lasting failure to the owner.
      this.logger.warn(`Reel ${id} not rendered yet: ${(error as Error).message}`);
      return 'failed';
    }
  }

  // ── Internals ───────────────────────────────────────────────────────

  /** The Reel's video URL, rendering it from the photo first if needed. */
  private async videoUrl(row: InstagramPublish): Promise<string> {
    if (row.videoFileId) {
      const existing = await this.files.findFile(row.videoFileId);
      if (existing?.storageKey) return this.config.mediaUrl(existing.id, existing.originalName);
    }
    const seconds = row.reelSeconds ?? 15;
    let video: Buffer;
    try {
      video = await this.renderer.render(
        await this.readPhoto(row.hotelId, row.imageFileId),
        seconds,
      );
    } catch (error) {
      throw new PublishError(
        'permanent',
        'The video could not be made from this photo. Crop it again and make a new post.',
        (error as Error).message,
      );
    }
    const name = `instagram-reel-${seconds}s.mp4`;
    const file = await this.files.createFile({
      hotelId: row.hotelId,
      kind: 'video',
      mimeType: 'video/mp4',
      size: video.length,
      originalName: name,
      storageKey: '',
    });
    const storageKey = `${row.hotelId}/${file.id}.mp4`;
    try {
      await this.storage.put(storageKey, video, 'video/mp4');
      await this.files.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.files.deleteFile(file.id);
      throw error;
    }
    await this.files.markLinked([file.id]);
    await this.posts.update(row.id, { videoFileId: file.id });
    return this.config.mediaUrl(file.id, name);
  }

  /** The song must still be offered by Instagram and long enough. */
  private async checkMusic(shop: Hotel, reel: ReelInput): Promise<PostMusic> {
    let track: AudioTrack | null;
    try {
      track = await this.publisher.audio(await this.access(shop), reel.audioId);
    } catch {
      throw new ServiceUnavailableException('Instagram music did not answer. Try again.');
    }
    if (!track) {
      throw new BadRequestException('Instagram no longer offers this song. Pick another.');
    }
    const problem = reelProblem(reel.seconds, track.durationMs);
    if (problem) throw new BadRequestException(problem);
    return {
      audioId: track.audioId,
      title: track.title,
      artist: track.artist,
      durationMs: track.durationMs,
      coverUrl: track.coverUrl,
    };
  }

  private async enqueueRender(row: InstagramPublish): Promise<void> {
    await this.jobs.enqueue({
      type: INSTAGRAM_RENDER_JOB,
      payload: { publishId: row.id },
      idempotencyKey: `ig-render:${row.id}:${row.reelSeconds ?? 0}:${row.updatedAt.getTime()}`,
    });
  }

  private async enqueue(row: InstagramPublish, tag: string): Promise<void> {
    await this.jobs.enqueue({
      type: INSTAGRAM_PUBLISH_JOB,
      payload: { publishId: row.id },
      idempotencyKey: `ig-publish:${row.id}:${tag}`,
      runAt: row.scheduledFor,
    });
  }

  private async access(shop: Hotel): Promise<InstagramAccess> {
    const accountId = shop.channel?.instagramAccountId;
    const credentials = accountId ? await this.secrets.instagram(shop.id) : null;
    if (!accountId || !credentials) {
      throw new PublishError('permanent', 'Instagram is not connected. Connect it in Channels.');
    }
    return { accountId, token: credentials.token };
  }

  private requireInstagram(shop: Hotel): void {
    if (!shop.channel?.instagramAccountId) {
      throw new ConflictException('Connect Instagram in Channels first.');
    }
  }

  private async require(shopId: string, id: string): Promise<InstagramPublish> {
    const row = await this.posts.find(shopId, id);
    if (!row) throw new NotFoundException('This post was not found.');
    return row;
  }

  /** The photo must be the shop's own cropped JPEG, in a shape Instagram takes. */
  private async checkPhoto(shopId: string, fileId: string, forReel = false): Promise<void> {
    const problem = photoProblem(await this.readPhoto(shopId, fileId), forReel);
    if (problem) throw new BadRequestException(problem);
  }

  /** One of the shop's own stored photos, as bytes. */
  private async readPhoto(shopId: string, fileId: string): Promise<Buffer> {
    const [file] = await this.files.listFiles(shopId, [fileId]);
    const stream =
      file?.kind === 'image' && file.storageKey ? await this.storage.stream(file.storageKey) : null;
    if (!file || !stream) throw new BadRequestException('The photo is missing. Crop it again.');
    const parts: Buffer[] = [];
    for await (const part of stream) parts.push(Buffer.from(part as Uint8Array));
    return Buffer.concat(parts);
  }

  /** From what the shop's customers wrote lately. */
  private async languageOf(shopId: string): Promise<Lang> {
    const { conversations } = await this.conversations.listForHotel(shopId, { take: 40 });
    const texts = conversations.flatMap((conversation) =>
      conversation.messages
        .filter((message) => message.direction === 'inbound' && message.text)
        .slice(-3)
        .map((message) => message.text as string),
    );
    return shopLanguage(texts);
  }

  private async views(shopId: string, rows: InstagramPublish[]): Promise<PostView[]> {
    const productIds = [...new Set(rows.flatMap((row) => (row.productId ? [row.productId] : [])))];
    const files = new Map(
      (
        await this.files.listFiles(
          shopId,
          rows.flatMap((row) => [row.imageFileId, ...(row.videoFileId ? [row.videoFileId] : [])]),
        )
      ).map((file) => [file.id, file] as const),
    );
    const products = new Map(
      (await Promise.all(productIds.map((id) => this.store.find(shopId, id))))
        .filter((product) => product !== null)
        .map((product) => [product.id, product] as const),
    );
    const listingIds = [...new Set(rows.flatMap((row) => (row.listingId ? [row.listingId] : [])))];
    const listings = new Map(
      (
        await Promise.all(
          listingIds.map((id) =>
            this.listings ? this.listings.find(shopId, id) : Promise.resolve(null),
          ),
        )
      )
        .filter((listing) => listing !== null)
        .map((listing) => [listing.id, listing] as const),
    );
    return rows.map((row) => {
      const product = row.productId ? products.get(row.productId) : undefined;
      const listing = row.listingId ? listings.get(row.listingId) : undefined;
      const file = files.get(row.imageFileId);
      const video = row.videoFileId ? files.get(row.videoFileId) : undefined;
      return {
        id: row.id,
        status: row.status as PublishStatus,
        product: product ? { id: product.id, code: product.code, name: product.name } : null,
        listing: listing ? { id: listing.id, code: listing.code, title: listing.title } : null,
        imageUrl: file ? this.config.mediaUrl(file.id, file.originalName) : '',
        caption: row.caption,
        scheduledFor: row.scheduledFor.toISOString(),
        publishedAt: row.publishedAt?.toISOString() ?? null,
        permalink: row.permalink,
        mediaId: row.mediaId,
        attempts: row.attempts,
        lastError: row.lastError,
        createdAt: row.createdAt.toISOString(),
        kind: row.kind === 'reel' ? 'reel' : 'photo',
        music: row.music
          ? {
              audioId: row.music.audioId,
              title: row.music.title,
              artist: row.music.artist,
              durationMs: row.music.durationMs,
              coverUrl: row.music.coverUrl,
            }
          : null,
        reelSeconds: row.reelSeconds,
        videoUrl: video ? this.config.mediaUrl(video.id, video.originalName) : null,
      };
    });
  }
}

export interface PostSettings {
  hashtags: string[];
  alertPhone: string | null;
  alertTemplate: string | null;
  alertTemplateLanguage: string | null;
}

export function postSettingsOf(shop: Pick<Hotel, 'postSettings'>): PostSettings {
  const settings = shop.postSettings;
  return {
    hashtags: settings?.hashtags ?? [],
    alertPhone: settings?.alertPhone ?? null,
    alertTemplate: settings?.alertTemplate ?? null,
    alertTemplateLanguage: settings?.alertTemplateLanguage ?? null,
  };
}
