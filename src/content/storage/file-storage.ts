import type { Readable } from 'node:stream';

/**
 * Where uploaded content files live. Local disk in development; an S3 or GCS
 * implementation can be bound to the same token later without touching
 * callers.
 */
export interface FileStorage {
  put(key: string, bytes: Buffer, mimeType: string): Promise<void>;
  /** Null when the object does not exist. */
  stream(key: string): Promise<Readable | null>;
  remove(key: string): Promise<void>;
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');
