import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../config/config.service';

/**
 * Instagram API with Unified Login transport: graph.facebook.com with a Business
 * Integration System User token. Every path names the IG account id explicitly;
 * with this token `/me` is the system user, not the Instagram account.
 *
 * Errors carry Meta's numeric code because the worker's retry decision depends
 * on it, as with WhatsApp: a closed 24h window must not be retried, a 429 must.
 */

export interface InstagramCall {
  /** The hotel's IG professional account id. */
  accountId: string;
  token: string;
  /** Guest IGSID. */
  to: string;
}

export interface InstagramProfile {
  name: string | null;
  username: string | null;
}

export interface InstagramTransport {
  sendText(call: InstagramCall, body: string): Promise<string | null>;
  senderAction(call: InstagramCall, action: 'mark_seen' | 'typing_on'): Promise<void>;
  profile(call: InstagramCall): Promise<InstagramProfile | null>;
}

export const INSTAGRAM_TRANSPORT = Symbol('INSTAGRAM_TRANSPORT');

/** Meta error codes we treat as permanent on Instagram. */
const PERMANENT_META_CODES = new Set([
  10, // permission denied, including "outside of allowed window" (subcode 2534022)
  100, // invalid parameter / unknown recipient
  190, // invalid or expired access token
  200, // permission not granted
  551, // this person isn't available right now
]);

export class InstagramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly subcode: number | null = null,
  ) {
    super(message);
    this.name = 'InstagramApiError';
  }

  get permanent(): boolean {
    if (this.code !== null && PERMANENT_META_CODES.has(this.code)) return true;
    if (this.status === 429) return false;
    return this.status >= 400 && this.status < 500;
  }
}

interface GraphResponse {
  message_id?: string;
  name?: string;
  username?: string;
  error?: { message?: string; code?: number; error_subcode?: number };
}

@Injectable()
export class CloudInstagramTransport implements InstagramTransport {
  private readonly logger = new Logger(CloudInstagramTransport.name);

  constructor(private readonly config: ConfigService) {}

  async sendText(call: InstagramCall, body: string): Promise<string | null> {
    const payload = await this.request('POST', `${call.accountId}/messages`, call.token, {
      recipient: { id: call.to },
      message: { text: body },
    });
    return payload.message_id ?? null;
  }

  async senderAction(call: InstagramCall, action: 'mark_seen' | 'typing_on'): Promise<void> {
    await this.request(
      'POST',
      `${call.accountId}/messages`,
      call.token,
      { recipient: { id: call.to }, sender_action: action },
      5_000,
    );
  }

  async profile(call: InstagramCall): Promise<InstagramProfile | null> {
    const payload = await this.request(
      'GET',
      `${call.to}?fields=name,username`,
      call.token,
      undefined,
      5_000,
    );
    return { name: payload.name ?? null, username: payload.username ?? null };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    token: string,
    body?: unknown,
    timeoutMs = 20_000,
  ): Promise<GraphResponse> {
    const url = `${this.config.instagramGraphBase}/${this.config.instagramApiVersion}/${path}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Network failure: no HTTP status, so the worker decides to retry.
      throw new InstagramApiError(`Instagram request failed: ${(error as Error).message}`, 0, null);
    }

    const payload = (await response.json().catch(() => ({}))) as GraphResponse;
    if (!response.ok || payload.error) {
      const code = payload.error?.code ?? null;
      const message = payload.error?.message ?? response.statusText;
      this.logger.warn(
        `Instagram ${method} failed (${response.status}, code ${code ?? 'n/a'}): ${message}`,
      );
      throw new InstagramApiError(
        `Instagram rejected the request: ${message}`,
        response.status,
        code,
        payload.error?.error_subcode ?? null,
      );
    }
    return payload;
  }
}
