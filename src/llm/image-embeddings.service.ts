import { Injectable, Logger } from '@nestjs/common';
import { observe } from '../observability/tracing';
import { ConfigService } from '../config/config.service';

export interface ImageVector {
  /** The model that made it; vectors of different models are never compared. */
  model: string;
  vector: number[];
}

export interface ImagePhoto {
  bytes: Buffer;
  mimeType: string;
}

const TIMEOUT_MS = 6_000;
const BATCH_TIMEOUT_MS = 60_000;
const BATCH = 16;

/**
 * Photos as vectors, from the photo model service (services/image-embed).
 * Unit length, so the dot product of two is their cosine.
 */
@Injectable()
export class ImageEmbeddingsService {
  private readonly logger = new Logger(ImageEmbeddingsService.name);

  private current: { model: string; at: number } | null = null;

  constructor(private readonly config: ConfigService) {}

  /** The model the service runs now (cached for 5 minutes). */
  async model(): Promise<string> {
    if (this.current && Date.now() - this.current.at < 300_000) return this.current.model;
    const service = this.config.imageEmbed;
    if (!service) throw new Error('IMAGE_EMBED_URL is not set.');
    const response = await fetch(`${service.url}/health`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`photo model health answered ${response.status}`);
    const { model } = (await response.json()) as { model: string };
    this.current = { model, at: Date.now() };
    return model;
  }

  /** False when no service is set: photos are then not read at all. */
  get enabled(): boolean {
    return this.config.imageEmbed !== null;
  }

  embed(photo: ImagePhoto, timeoutMs = TIMEOUT_MS): Promise<ImageVector> {
    // Inside a turn's trace: how long the photo model took. Never the photo.
    return observe(
      'embed-photo',
      'embedding',
      { input: { bytes: photo.bytes.length } },
      async (span) => {
        const form = new FormData();
        form.append('file', blob(photo), 'photo');
        const body = await this.post<{ model: string; vector: number[] }>(
          '/embed',
          form,
          timeoutMs,
        );
        span.update({ model: body.model, output: { dimensions: body.vector.length } });
        return { model: body.model, vector: body.vector };
      },
    );
  }

  async embedMany(photos: ImagePhoto[]): Promise<ImageVector[]> {
    const out: ImageVector[] = [];
    for (let start = 0; start < photos.length; start += BATCH) {
      const form = new FormData();
      for (const photo of photos.slice(start, start + BATCH))
        form.append('files', blob(photo), 'photo');
      const body = await this.post<{ model: string; vectors: number[][] }>(
        '/embed/batch',
        form,
        BATCH_TIMEOUT_MS,
      );
      out.push(...body.vectors.map((vector) => ({ model: body.model, vector })));
    }
    return out;
  }

  private async post<T>(path: string, form: FormData, timeoutMs: number): Promise<T> {
    const service = this.config.imageEmbed;
    if (!service) throw new Error('IMAGE_EMBED_URL is not set.');
    const response = await fetch(`${service.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${service.key}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      this.logger.warn(`Photo model answered ${response.status}: ${detail}`);
      throw new Error(`photo model answered ${response.status}`);
    }
    return (await response.json()) as T;
  }
}

const blob = (photo: ImagePhoto) =>
  new Blob([new Uint8Array(photo.bytes)], { type: photo.mimeType || 'application/octet-stream' });
