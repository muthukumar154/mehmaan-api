import type { ConfigService } from '../config/config.service';
import type { MetaAppCredentials } from '../hotels/meta-app.service';

/** What Meta reports about an Instagram (Unified Login) access token. */
export interface InstagramTokenInfo {
  valid: boolean;
  /** Null when the token never expires. */
  expiresAt: Date | null;
  neverExpires: boolean;
  scopes: string[];
  /** Meta's reason when the token is invalid. */
  error: string | null;
}

interface DebugTokenResponse {
  data?: {
    is_valid?: boolean;
    expires_at?: number;
    scopes?: string[];
    error?: { message?: string };
  };
  error?: { message?: string };
}

/**
 * Inspects a token with `GET /debug_token`, authenticated as the Meta app.
 * Business Integration System User tokens either never expire (`expires_at: 0`)
 * or carry a fixed expiry; they cannot be refreshed without
 * `business_management`, so callers only report the date.
 */
export async function inspectInstagramToken(
  config: ConfigService,
  app: MetaAppCredentials | null,
  token: string,
): Promise<InstagramTokenInfo> {
  if (!app) throw new Error('No Meta app is set for this business.');

  const url = new URL(`${config.instagramGraphBase}/${config.instagramApiVersion}/debug_token`);
  url.searchParams.set('input_token', token);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${app.id}|${app.secret}` },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await response.json().catch(() => ({}))) as DebugTokenResponse;
  if (!response.ok || !payload.data) {
    throw new Error(payload.error?.message ?? `debug_token failed with HTTP ${response.status}`);
  }

  const expiresAtSeconds = payload.data.expires_at ?? 0;
  const neverExpires = expiresAtSeconds === 0;
  return {
    valid: payload.data.is_valid === true,
    expiresAt: neverExpires ? null : new Date(expiresAtSeconds * 1_000),
    neverExpires,
    scopes: payload.data.scopes ?? [],
    error: payload.data.error?.message ?? null,
  };
}
