import { createHmac } from 'node:crypto';
import { safeEqual } from '../common/crypto.util';

/**
 * Meta signs the raw request body with the app secret (WhatsApp and Instagram alike):
 *   X-Hub-Signature-256: sha256=<hex hmac>
 *
 * The comparison must be over the bytes Meta sent, before any JSON parsing or
 * re-serialisation, which is why `main.ts` keeps `req.rawBody`.
 */

export function expectedSignature(rawBody: Buffer, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

export function verifyMetaSignature(input: {
  rawBody: Buffer | undefined;
  header: string | undefined;
  appSecret: string | undefined;
}): boolean {
  const { rawBody, header, appSecret } = input;
  if (!rawBody || !rawBody.length || !header || !appSecret) return false;

  const provided = header.trim().toLowerCase();
  if (!provided.startsWith('sha256=')) return false;

  return safeEqual(expectedSignature(rawBody, appSecret).toLowerCase(), provided);
}

/** Constant-time check of Meta's subscription handshake token. */
export function verifyHandshakeToken(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  return safeEqual(provided, expected);
}
