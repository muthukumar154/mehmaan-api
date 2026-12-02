import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * AES-256-GCM envelope for hotel-owned credentials (WhatsApp tokens, Djubo
 * keys). Values are stored as `v1.<iv>.<tag>.<ciphertext>`, all base64url.
 *
 * The key is a 32-byte value supplied as base64 in HOTEL_CONFIG_ENCRYPTION_KEY.
 * Rotation is out of scope for v1; the version prefix leaves room for it.
 */

const VERSION = 'v1';
const VERSION_SEPARATOR = '.';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretCryptoError';
  }
}

export function parseKey(keyBase64: string | undefined): Buffer {
  const value = keyBase64?.trim();
  if (!value) throw new SecretCryptoError('HOTEL_CONFIG_ENCRYPTION_KEY is not set.');

  let key: Buffer;
  try {
    key = Buffer.from(value, 'base64');
  } catch {
    throw new SecretCryptoError('HOTEL_CONFIG_ENCRYPTION_KEY is not valid base64.');
  }

  if (key.length !== 32) {
    throw new SecretCryptoError(
      `HOTEL_CONFIG_ENCRYPTION_KEY must decode to 32 bytes, got ${key.length}.`,
    );
  }
  return key;
}

export function isEncrypted(value: string): boolean {
  const parts = value.split(VERSION_SEPARATOR);
  return parts.length === 4 && parts[0] === VERSION;
}

export function encryptSecret(plaintext: string, keyBase64: string | undefined): string {
  if (!plaintext) throw new SecretCryptoError('Refusing to encrypt an empty secret.');

  const key = parseKey(keyBase64);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(VERSION_SEPARATOR);
}

export function decryptSecret(payload: string, keyBase64: string | undefined): string {
  const parts = payload.split(VERSION_SEPARATOR);
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new SecretCryptoError('Unrecognised ciphertext format.');
  }

  const [, ivPart, tagPart, dataPart] = parts;
  const key = parseKey(keyBase64);

  let iv: Buffer;
  let tag: Buffer;
  let data: Buffer;
  try {
    iv = Buffer.from(ivPart, 'base64url');
    tag = Buffer.from(tagPart, 'base64url');
    data = Buffer.from(dataPart, 'base64url');
  } catch {
    throw new SecretCryptoError('Ciphertext is not valid base64url.');
  }

  if (iv.length !== IV_BYTES) throw new SecretCryptoError('Invalid IV length.');
  if (tag.length !== TAG_BYTES) throw new SecretCryptoError('Invalid auth tag length.');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key or tampered ciphertext: never leak which one.
    throw new SecretCryptoError('Decryption failed: wrong key or corrupted ciphertext.');
  }
}

/** Constant-time comparison for webhook signing secrets and tokens. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
