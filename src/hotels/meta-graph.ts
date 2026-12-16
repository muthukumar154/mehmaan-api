import { Injectable } from '@nestjs/common';

/**
 * Minimal Graph API client for channel setup (connect, status, webhooks).
 * Separate from the message transports: setup calls are rare, admin-driven
 * and need Meta's error text shown to the admin verbatim. Injectable so the
 * connect flow can be evaluated against a fake Meta.
 */

export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'MetaGraphError';
  }
}

interface GraphErrorBody {
  error?: { message?: string; code?: number; error_user_msg?: string };
}

@Injectable()
export class MetaGraph {
  async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    params: Record<string, string> = {},
    bearer?: string,
  ): Promise<T> {
    const body = new URLSearchParams(params);
    const query = body.toString();
    let response: Response;
    try {
      response = await fetch(method !== 'POST' && query ? `${url}?${query}` : url, {
        method,
        headers: {
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: method === 'POST' ? body : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new MetaGraphError(`Could not reach Meta: ${(error as Error).message}`, 0, null);
    }
    const payload = (await response.json().catch(() => ({}))) as T & GraphErrorBody;
    if (!response.ok || payload.error) {
      const error = payload.error;
      throw new MetaGraphError(
        error?.error_user_msg ?? error?.message ?? response.statusText ?? 'Meta request failed',
        response.status,
        error?.code ?? null,
      );
    }
    return payload;
  }

  /** Meta's own GET handshake against our webhook, to catch a dead tunnel early. */
  async handshake(
    callbackUrl: string,
    verifyToken: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const challenge = `mehmaan-${Date.now()}`;
    const url = new URL(callbackUrl);
    url.searchParams.set('hub.mode', 'subscribe');
    url.searchParams.set('hub.verify_token', verifyToken);
    url.searchParams.set('hub.challenge', challenge);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      const text = await response.text();
      if (response.status === 403) {
        return { ok: false, detail: 'The server rejected its own verify token (403).' };
      }
      if (!response.ok || text !== challenge) {
        return { ok: false, detail: `Handshake failed: HTTP ${response.status}.` };
      }
      return { ok: true, detail: 'Handshake ok.' };
    } catch (error) {
      return {
        ok: false,
        detail: `Could not reach ${url.origin} (${(error as Error).message}). Is the tunnel up?`,
      };
    }
  }
}
