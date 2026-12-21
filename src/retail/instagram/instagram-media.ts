import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';

/**
 * Reads a shop's own Instagram posts through the Graph API (Unified Login:
 * graph.facebook.com with the shop's stored token, the IG account id in the
 * path, as src/instagram/transport.ts does for messages).
 */

export interface MediaPhoto {
  /** Meta's CDN link. It expires, so photos are copied, never linked. */
  url: string;
  isVideo: boolean;
}

export interface InstagramMedia {
  id: string;
  caption: string | null;
  /** IMAGE, VIDEO or CAROUSEL_ALBUM. */
  mediaType: string;
  /** REELS, FEED or STORY, when Meta says. */
  productType: string | null;
  permalink: string | null;
  postedAt: string | null;
  /** In the post's order; a video gives its cover picture. */
  photos: MediaPhoto[];
  ownerId: string | null;
}

export interface MediaPage {
  media: InstagramMedia[];
  /** Pass back as `after` for older posts; null at the end. */
  next: string | null;
}

export interface InstagramAccess {
  accountId: string;
  token: string;
}

/** Bound in tests to a fake; in production, CloudInstagramMedia. */
export interface InstagramMediaClient {
  list(access: InstagramAccess, after: string | null, limit: number): Promise<MediaPage>;
  get(access: InstagramAccess, mediaId: string): Promise<InstagramMedia | null>;
  /** Null when the file is gone or too big. */
  download(url: string): Promise<{ bytes: Buffer; contentType: string | null } | null>;
}

export const INSTAGRAM_MEDIA = Symbol('INSTAGRAM_MEDIA');

const FIELDS =
  'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,owner,children{media_type,media_url,thumbnail_url}';
const MAX_DOWNLOAD = 15 * 1024 * 1024;

interface GraphMedia {
  id?: string;
  caption?: string;
  media_type?: string;
  media_product_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
  owner?: { id?: string };
  children?: { data?: GraphMedia[] };
}

interface GraphError {
  error?: { message?: string; code?: number };
}

/** A Graph media object as a post. Pure; exported for tests. */
export function mediaOf(raw: GraphMedia): InstagramMedia | null {
  if (!raw.id) return null;
  const photoOf = (item: GraphMedia): MediaPhoto | null => {
    const isVideo = item.media_type === 'VIDEO';
    const url = isVideo ? item.thumbnail_url : item.media_url;
    return url ? { url, isVideo } : null;
  };
  const parts = raw.media_type === 'CAROUSEL_ALBUM' ? (raw.children?.data ?? []) : [raw];
  return {
    id: raw.id,
    caption: raw.caption?.trim() || null,
    mediaType: raw.media_type ?? 'IMAGE',
    productType: raw.media_product_type ?? null,
    permalink: raw.permalink ?? null,
    postedAt: raw.timestamp ?? null,
    photos: parts.map(photoOf).filter((photo): photo is MediaPhoto => photo !== null),
    ownerId: raw.owner?.id ?? null,
  };
}

/** Meta's answer as something the owner can act on. */
function failure(status: number, code: number | null, message: string): HttpException {
  if (code === 190) {
    return new HttpException(
      'The Instagram connection has expired. Connect Instagram again in Channels.',
      HttpStatus.CONFLICT,
    );
  }
  if (code === 10 || code === 200 || status === 403) {
    return new HttpException(
      'Instagram did not allow reading your posts. Connect Instagram again in Channels and allow all permissions.',
      HttpStatus.CONFLICT,
    );
  }
  if (code === 4 || code === 17 || code === 32 || status === 429) {
    return new HttpException(
      'Instagram is busy. Please try again in a few minutes.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (code === 100) return new HttpException('This post was not found.', HttpStatus.NOT_FOUND);
  return new HttpException(`Instagram could not be reached: ${message}`, HttpStatus.BAD_GATEWAY);
}

@Injectable()
export class CloudInstagramMedia implements InstagramMediaClient {
  private readonly logger = new Logger(CloudInstagramMedia.name);

  constructor(private readonly config: ConfigService) {}

  async list(access: InstagramAccess, after: string | null, limit: number): Promise<MediaPage> {
    const query = new URLSearchParams({ fields: FIELDS, limit: String(limit) });
    if (after) query.set('after', after);
    const page = (await this.request(access, `${access.accountId}/media?${query.toString()}`)) as {
      data?: GraphMedia[];
      paging?: { cursors?: { after?: string }; next?: string };
    };
    return {
      media: (page.data ?? []).map(mediaOf).filter((item): item is InstagramMedia => !!item),
      next: page.paging?.next ? (page.paging.cursors?.after ?? null) : null,
    };
  }

  async get(access: InstagramAccess, mediaId: string): Promise<InstagramMedia | null> {
    try {
      const raw = (await this.request(
        access,
        `${encodeURIComponent(mediaId)}?fields=${FIELDS}`,
      )) as GraphMedia;
      return mediaOf(raw);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 404) return null;
      throw error;
    }
  }

  async download(url: string) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) return null;
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > MAX_DOWNLOAD) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_DOWNLOAD) return null;
      return { bytes, contentType: response.headers.get('content-type') };
    } catch (error) {
      this.logger.warn(`Instagram photo download failed: ${(error as Error).message}`);
      return null;
    }
  }

  private async request(access: InstagramAccess, path: string): Promise<unknown> {
    const url = `${this.config.instagramGraphBase}/${this.config.instagramApiVersion}/${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${access.token}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw failure(0, null, (error as Error).message);
    }
    const payload = (await response.json().catch(() => ({}))) as GraphError;
    if (!response.ok || payload.error) {
      const code = payload.error?.code ?? null;
      const message = payload.error?.message ?? response.statusText;
      this.logger.warn(
        `Instagram media read failed (${response.status}, code ${code}): ${message}`,
      );
      throw failure(response.status, code, message);
    }
    return payload;
  }
}
