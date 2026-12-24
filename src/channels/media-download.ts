import type { ImagePhoto } from '../llm/image-embeddings.service';

/** Customer photos larger than this are not read. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 8_000;

/** Where Meta serves message attachments from; nothing else is fetched. */
const META_MEDIA_HOSTS = [
  'fbsbx.com',
  'fbcdn.net',
  'cdninstagram.com',
  'whatsapp.net',
  'facebook.com',
];

export function isMetaMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' &&
      META_MEDIA_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

/**
 * A photo from a Meta media URL, read up to MAX_PHOTO_BYTES. Null when it is
 * not an image, too large, or cannot be read: the caller then answers as if
 * it could not see the photo.
 */
export async function downloadPhoto(
  url: string,
  headers: Record<string, string> = {},
): Promise<ImagePhoto | null> {
  if (!isMetaMediaUrl(url)) return null;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok || !response.body) return null;
  const mimeType = (response.headers.get('content-type') ?? '').split(';')[0].trim();
  if (!mimeType.startsWith('image/')) return null;
  if (Number(response.headers.get('content-length') ?? 0) > MAX_PHOTO_BYTES) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > MAX_PHOTO_BYTES) return null;
    parts.push(part);
  }
  return { bytes: Buffer.concat(parts), mimeType };
}
