import { Controller, Get, Logger, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/decorators';

/**
 * Booking-provider room photos, re-served with a real image Content-Type.
 *
 * Djubo's photo bucket answers with `application/octet-stream`, and WhatsApp
 * refuses carousel images that are not `image/*` (error 131053, the message
 * is dropped after Meta accepted it). Carousel images must be links, so the
 * photo is fetched here and served as what its bytes say it is.
 *
 * Not an open proxy: only https files on the allowed photo hosts, only real
 * PNG / JPEG / WebP bytes, at most 5 MB, and the path is all the caller picks.
 */

const PHOTO_HOSTS = new Set(['djubo-static.s3.amazonaws.com']);
const MAX_BYTES = 5 * 1024 * 1024;
const CACHE_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 60;
const KEY = /^[A-Za-z0-9_-]{8,1400}$/;

/** `/provider-photos/<key>.img`: the key is the photo URL, base64url-encoded. */
export function providerPhotoUrl(baseUrl: string, photo: string): string {
  if (!isAllowedPhoto(photo)) return photo;
  const base = baseUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://')) return photo; // Meta could not reach a local URL anyway.
  return `${base}/provider-photos/${Buffer.from(photo).toString('base64url')}.img`;
}

export function isAllowedPhoto(photo: string): boolean {
  try {
    const url = new URL(photo);
    return (
      url.protocol === 'https:' && PHOTO_HOSTS.has(url.hostname) && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

/** The image type from the file's first bytes; null when it is not an image we serve. */
export function imageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

@Controller('provider-photos')
export class ProviderPhotoController {
  private readonly logger = new Logger(ProviderPhotoController.name);
  private readonly cache = new Map<string, { at: number; type: string; bytes: Buffer }>();

  @Get(':file')
  @Public()
  async serve(@Param('file') file: string, @Res() response: Response): Promise<void> {
    const key = file.replace(/\.img$/, '');
    if (!KEY.test(key)) throw new NotFoundException();
    const photo = Buffer.from(key, 'base64url').toString('utf8');
    if (!isAllowedPhoto(photo)) throw new NotFoundException();

    const image = await this.fetchPhoto(photo);
    if (!image) throw new NotFoundException();
    response.set({
      'Content-Type': image.type,
      'Content-Length': String(image.bytes.length),
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(image.bytes);
  }

  private async fetchPhoto(photo: string): Promise<{ type: string; bytes: Buffer } | null> {
    const hit = this.cache.get(photo);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    try {
      const res = await fetch(photo, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > MAX_BYTES) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_BYTES) return null;
      const type = imageType(bytes);
      if (!type) return null;
      if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
      const entry = { at: Date.now(), type, bytes };
      this.cache.set(photo, entry);
      return entry;
    } catch (error) {
      this.logger.warn(`Provider photo fetch failed: ${(error as Error).message}`);
      return null;
    }
  }
}

/**
 * The provider's own photo URL behind one of our photo links, for browsers:
 * an <img> shows the original file whatever its Content-Type, and a local
 * tunnel's browser warning page would otherwise block the proxied one.
 */
export function originalPhotoUrl(url: string): string {
  const match = /\/provider-photos\/([A-Za-z0-9_-]{8,1400})\.img$/.exec(url);
  if (!match) return url;
  const photo = Buffer.from(match[1], 'base64url').toString('utf8');
  return isAllowedPhoto(photo) ? photo : url;
}
