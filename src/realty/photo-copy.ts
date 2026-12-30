import type { Logger } from '@nestjs/common';
import { checkUpload } from '../content/files';
import type { FileStorage } from '../content/storage/file-storage';
import type { ContentRepository } from '../prisma/mongo/repositories/content.repository';

export const MAX_PHOTO_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

/** Hosts a photo link may never point at: this machine and private networks. */
function isPrivateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    name.endsWith('.local') ||
    name.endsWith('.internal')
  )
    return true;
  if (
    /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(
      name,
    )
  )
    return true;
  return name === '::1' || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe80:/.test(name);
}

/** Only public https links. Exported for tests. */
export function isFetchablePhotoUrl(link: string): boolean {
  try {
    const url = new URL(link);
    return (
      url.protocol === 'https:' && !isPrivateHost(url.hostname) && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

/** A photo from a public https link, at most 6 MB; null when it can't be had. */
export async function downloadPhoto(link: string): Promise<{ bytes: Buffer } | null> {
  if (!isFetchablePhotoUrl(link)) return null;
  try {
    const response = await fetch(link, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!response.ok || !isFetchablePhotoUrl(response.url || link)) return null;
    const size = Number(response.headers.get('content-length') ?? 0);
    if (size > MAX_PHOTO_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length && bytes.length <= MAX_PHOTO_BYTES ? { bytes } : null;
  } catch {
    return null;
  }
}

/**
 * Downloaded photos into the business's files: each checked to be an image,
 * stored, and returned as file ids in order. A photo that fails is skipped.
 */
export async function storePhotos(
  shopId: string,
  photos: Array<{ bytes: Buffer; name: string } | null>,
  deps: { files: ContentRepository; storage: FileStorage; logger: Logger },
): Promise<string[]> {
  const ids: string[] = [];
  for (const photo of photos) {
    const check = photo ? checkUpload(photo.bytes, undefined, ['image']) : null;
    if (!photo || !check?.ok) continue;
    const stored = await deps.files.createFile({
      hotelId: shopId,
      kind: check.file.kind,
      mimeType: check.file.mimeType,
      size: photo.bytes.length,
      originalName: `${photo.name}.${check.file.extension}`,
      storageKey: '',
    });
    const storageKey = `${shopId}/${stored.id}.${check.file.extension}`;
    try {
      await deps.storage.put(storageKey, photo.bytes, check.file.mimeType);
      await deps.files.setStorageKey(stored.id, storageKey);
      ids.push(stored.id);
    } catch (error) {
      await deps.files.deleteFile(stored.id);
      deps.logger.warn(`Listing photo not stored: ${(error as Error).message}`);
    }
  }
  return ids;
}
