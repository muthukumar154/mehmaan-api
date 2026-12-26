import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import type { InstagramAccess } from './instagram-media';

/**
 * Publishes one photo, or one photo-with-music Reel, to a shop's Instagram
 * feed through the Content
 * Publishing API (graph.facebook.com, the shop's stored token, the IG account
 * id in the path, as instagram-media.ts reads posts). Needs the
 * instagram_content_publish permission on the token.
 *
 * Instagram fetches the photo (or the Reel's video) itself, so it must be a
 * public URL (our /media route). A Reel's music comes from Instagram's own
 * library through the Audio API (`audio_configuration`); the video is silent.
 */

/** `temporary`: worth trying again later. `permanent`: the owner must fix something. */
export class PublishError extends Error {
  constructor(
    readonly kind: 'temporary' | 'permanent',
    /** Written for the owner. */
    message: string,
    /** Meta's own words, for logs. */
    readonly detail: string | null = null,
  ) {
    super(message);
    this.name = 'PublishError';
  }
}

/** What to post: a photo, or a silent video with a track from Instagram's music. */
export type ContainerInput =
  | { kind: 'photo'; imageUrl: string; caption: string }
  | { kind: 'reel'; videoUrl: string; audioId: string; caption: string };

/** A track from Instagram's music cleared for apps (GET /ig_audio). */
export interface AudioTrack {
  audioId: string;
  title: string;
  artist: string | null;
  durationMs: number;
  coverUrl: string | null;
  /** A short-lived MP3 link (about 1.5 days); often missing. Never stored. */
  previewUrl: string | null;
  /** The track's page on Instagram, for listening when there is no preview. */
  instagramUrl: string | null;
}

interface GraphAudio {
  audio_id?: string;
  title?: string;
  display_artist?: string;
  duration_in_ms?: number;
  cover_artwork_thumbnail_uri?: string;
  cover_artwork_thumbnail_url?: string;
  download_url?: string | null;
  on_platform_audio_preview_link?: string | null;
}

/** Meta's audio row as ours; null without an id. Pure; exported for tests. */
export function audioTrack(row: GraphAudio): AudioTrack | null {
  if (!row.audio_id) return null;
  return {
    audioId: String(row.audio_id),
    title: row.title?.trim() || 'Untitled',
    artist: row.display_artist?.trim() || null,
    durationMs: Number(row.duration_in_ms) || 0,
    // Search says `…_uri`, the single-track lookup says `…_url`.
    coverUrl: row.cover_artwork_thumbnail_uri ?? row.cover_artwork_thumbnail_url ?? null,
    previewUrl: row.download_url || null,
    instagramUrl: row.on_platform_audio_preview_link || null,
  };
}

export type ContainerStatus = 'FINISHED' | 'IN_PROGRESS' | 'ERROR' | 'EXPIRED' | 'PUBLISHED';

/** Bound in tests to a fake; in production, CloudInstagramPublisher. */
export interface InstagramPublisher {
  /** Posts left in Instagram's rolling 24 hours; null when Meta doesn't say. */
  quotaLeft(access: InstagramAccess): Promise<number | null>;
  createContainer(access: InstagramAccess, input: ContainerInput): Promise<string>;
  containerStatus(access: InstagramAccess, containerId: string): Promise<ContainerStatus>;
  publish(access: InstagramAccess, containerId: string): Promise<string>;
  permalink(access: InstagramAccess, mediaId: string): Promise<string | null>;
  /** Instagram's music for apps; trending when `query` is empty. */
  searchAudio(access: InstagramAccess, query: string): Promise<AudioTrack[]>;
  /** One track, or null when Instagram no longer offers it. */
  audio(access: InstagramAccess, audioId: string): Promise<AudioTrack | null>;
}

export const INSTAGRAM_PUBLISHER = Symbol('INSTAGRAM_PUBLISHER');

interface GraphError {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    is_transient?: boolean;
    error_user_msg?: string;
  };
}

/** Meta's answer as a PublishError. Pure; exported for tests. */
export function publishFailure(status: number, body: GraphError): PublishError {
  const error = body.error ?? {};
  const code = error.code ?? null;
  const sub = error.error_subcode ?? null;
  const detail = `${status} code ${code ?? '-'}/${sub ?? '-'}: ${error.message ?? 'no message'}`;
  const permanent = (message: string) => new PublishError('permanent', message, detail);
  const temporary = (message: string) => new PublishError('temporary', message, detail);

  if (code === 190) {
    return permanent('The Instagram connection has expired. Paste a new token in Channels.');
  }
  if (code === 10 || code === 200 || (code !== null && code >= 200 && code < 300)) {
    return permanent(
      'Instagram did not allow posting. Paste a token with the instagram_content_publish permission in Channels.',
    );
  }
  // 2207042: the account's posts-per-24-hours limit.
  if (sub === 2207042 || code === 9) {
    return permanent(
      "You have reached Instagram's limit of posts for 24 hours. Try again tomorrow.",
    );
  }
  // The Reel's song: no longer offered, or not allowed for this account.
  if (
    status > 0 &&
    status < 500 &&
    !error.is_transient &&
    /audio|music|song/i.test(`${error.message ?? ''} ${error.error_user_msg ?? ''}`)
  ) {
    return permanent('This song can no longer be used in posts. Edit the post and pick another.');
  }
  // Photo problems: format, size or shape.
  if (sub === 2207004 || sub === 2207005 || sub === 2207009 || sub === 2207026 || code === 36003) {
    return permanent(
      error.error_user_msg ??
        "Instagram didn't accept this photo. Crop it again (4:5 to 1.91:1) and try again.",
    );
  }
  if (sub === 2207010 || code === 100) {
    if (/caption/i.test(error.message ?? '')) {
      return permanent(
        'Instagram refused the caption. Keep it under 2,200 characters and 30 hashtags.',
      );
    }
  }
  if (
    status === 0 ||
    status >= 500 ||
    status === 429 ||
    error.is_transient ||
    code === 1 ||
    code === 2 ||
    code === 4 ||
    code === 17 ||
    code === 32 ||
    code === 613 ||
    code === 9007 ||
    sub === 2207001 ||
    sub === 2207003 ||
    sub === 2207052
  ) {
    return temporary('Instagram is busy or could not fetch the photo. We will try again.');
  }
  return permanent(
    `Instagram refused the post: ${error.error_user_msg ?? error.message ?? 'no reason given'}`,
  );
}

@Injectable()
export class CloudInstagramPublisher implements InstagramPublisher {
  private readonly logger = new Logger(CloudInstagramPublisher.name);

  constructor(private readonly config: ConfigService) {}

  async quotaLeft(access: InstagramAccess): Promise<number | null> {
    const body = (await this.request(
      access,
      'GET',
      `${access.accountId}/content_publishing_limit?fields=quota_usage,config`,
    )) as { data?: Array<{ quota_usage?: number; config?: { quota_total?: number } }> };
    const row = body.data?.[0];
    if (typeof row?.quota_usage !== 'number' || typeof row.config?.quota_total !== 'number') {
      return null;
    }
    return Math.max(0, row.config.quota_total - row.quota_usage);
  }

  async createContainer(access: InstagramAccess, input: ContainerInput) {
    const body = (await this.request(
      access,
      'POST',
      `${access.accountId}/media`,
      containerForm(input),
    )) as { id?: string };
    if (!body.id) throw new PublishError('temporary', 'Instagram gave no container id.');
    return body.id;
  }

  async containerStatus(access: InstagramAccess, containerId: string) {
    const body = (await this.request(
      access,
      'GET',
      `${encodeURIComponent(containerId)}?fields=status_code`,
    )) as { status_code?: string };
    const status = body.status_code ?? 'IN_PROGRESS';
    return (
      ['FINISHED', 'IN_PROGRESS', 'ERROR', 'EXPIRED', 'PUBLISHED'].includes(status)
        ? status
        : 'IN_PROGRESS'
    ) as ContainerStatus;
  }

  async publish(access: InstagramAccess, containerId: string) {
    const body = (await this.request(access, 'POST', `${access.accountId}/media_publish`, {
      creation_id: containerId,
    })) as { id?: string };
    if (!body.id) throw new PublishError('temporary', 'Instagram gave no post id.');
    return body.id;
  }

  async permalink(access: InstagramAccess, mediaId: string) {
    try {
      const body = (await this.request(
        access,
        'GET',
        `${encodeURIComponent(mediaId)}?fields=permalink`,
      )) as { permalink?: string };
      return body.permalink ?? null;
    } catch {
      // The post is live; a missing link only hides "View on Instagram".
      return null;
    }
  }

  async searchAudio(access: InstagramAccess, query: string) {
    const params = new URLSearchParams({ audio_type: 'music', user_id: access.accountId });
    if (query.trim()) params.set('search_query', query.trim());
    const body = (await this.request(access, 'GET', `ig_audio?${params.toString()}`)) as {
      audio?: GraphAudio[];
    };
    return (body.audio ?? []).flatMap((row) => audioTrack(row) ?? []);
  }

  async audio(access: InstagramAccess, audioId: string) {
    const params = new URLSearchParams({ user_id: access.accountId });
    try {
      const body = (await this.request(
        access,
        'GET',
        `${encodeURIComponent(audioId)}?${params.toString()}`,
      )) as GraphAudio;
      return audioTrack(body);
    } catch (error) {
      if (error instanceof PublishError && error.kind === 'permanent') return null;
      throw error;
    }
  }

  private async request(
    access: InstagramAccess,
    method: 'GET' | 'POST',
    path: string,
    form?: Record<string, string>,
  ): Promise<unknown> {
    const url = `${this.config.instagramGraphBase}/${this.config.instagramApiVersion}/${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${access.token}`,
          ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new PublishError(
        'temporary',
        'Instagram could not be reached. We will try again.',
        (error as Error).message,
      );
    }
    const body = (await response.json().catch(() => ({}))) as GraphError;
    if (!response.ok || body.error) {
      const failure = publishFailure(response.status, body);
      this.logger.warn(`Instagram publish step failed (${failure.kind}): ${failure.detail}`);
      throw failure;
    }
    return body;
  }
}

/** The form for POST /{ig}/media. Pure; exported for tests. */
export function containerForm(input: ContainerInput): Record<string, string> {
  if (input.kind === 'photo') return { image_url: input.imageUrl, caption: input.caption };
  return {
    media_type: 'REELS',
    video_url: input.videoUrl,
    caption: input.caption,
    // Also show it in the profile grid, like a photo post.
    share_to_feed: 'true',
    // The video is silent; the song plays at full volume.
    audio_configuration: JSON.stringify({
      audio_id: input.audioId,
      audio_volume: 100,
      video_volume: 1,
    }),
  };
}
