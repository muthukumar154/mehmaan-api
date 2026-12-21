import { Injectable, Logger } from '@nestjs/common';
import type { OutboundInteractive } from '../channels/channel.types';
import type { OutboundRich } from '../channels/rich';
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
  /** Quick replies or a link button; see instagramMessagePayload. */
  sendInteractive(call: InstagramCall, message: OutboundInteractive): Promise<string | null>;
  /** Catalogue cards or a photo. Optional: without it, text only. */
  sendRich?(call: InstagramCall, message: InstagramRichMessage): Promise<string | null>;
  senderAction(call: InstagramCall, action: 'mark_seen' | 'typing_on'): Promise<void>;
  profile(call: InstagramCall): Promise<InstagramProfile | null>;
  /**
   * A DM to whoever wrote the comment (`call.to` is the comment id). Meta
   * allows one, within 7 days. Returns the person's id for the chat.
   */
  privateReply?(
    call: InstagramCall,
    body: string,
  ): Promise<{ messageId: string | null; recipientId: string | null }>;
  /** A public reply under the comment (`call.to` is the comment id). */
  replyToComment?(call: InstagramCall, body: string): Promise<string | null>;
}

export const INSTAGRAM_TRANSPORT = Symbol('INSTAGRAM_TRANSPORT');

/**
 * The Graph `message` object for a planned interactive reply.
 *
 * - choices → text with quick-reply chips; the chip payload is the option id,
 *   echoed back as `message.quick_reply.payload` when the guest taps it
 * - link → a button template with one web_url button
 *
 * Lists do not exist on Instagram; the channel limits make the
 * planner never produce them, so reaching one here is a bug.
 */
export function instagramMessagePayload(message: OutboundInteractive): Record<string, unknown> {
  switch (message.kind) {
    case 'buttons':
      return {
        text: message.body,
        quick_replies: message.options.map((option) => ({
          content_type: 'text',
          title: option.title,
          payload: option.id,
        })),
      };
    case 'cta_url':
      return {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'button',
            text: message.body,
            buttons: [{ type: 'web_url', url: message.cta.url, title: message.cta.label }],
          },
        },
      };
    default:
      throw new Error(`Instagram cannot send a ${message.kind} message.`);
  }
}

export type InstagramRichMessage = Extract<OutboundRich, { kind: 'cards' | 'image' | 'video' }>;

/**
 * The Graph `message` object for catalogue cards or a photo.
 *
 * Cards are a generic template (up to 10 elements, swipeable). Each element's
 * postback button carries the card id, which comes back as `postback.payload`
 * when tapped. Generic templates carry no body text; the intro is sent as a
 * text message before them.
 */
export function instagramRichPayload(message: InstagramRichMessage): Record<string, unknown> {
  if (message.kind === 'image' || message.kind === 'video') {
    return { attachment: { type: message.kind, payload: { url: message.url } } };
  }
  if (!message.cards.length || message.cards.length > 10) {
    throw new Error(`An Instagram generic template needs 1-10 cards, got ${message.cards.length}.`);
  }
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'generic',
        elements: message.cards.map((card) => ({
          title: card.title,
          ...(card.subtitle ? { subtitle: card.subtitle } : {}),
          image_url: card.imageUrl,
          buttons: (card.buttons ?? [{ id: card.id, title: message.buttonLabel }]).map(
            (button) => ({ type: 'postback', title: button.title, payload: button.id }),
          ),
        })),
      },
    },
  };
}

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
  id?: string;
  message_id?: string;
  recipient_id?: string;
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

  async sendInteractive(call: InstagramCall, message: OutboundInteractive): Promise<string | null> {
    const payload = await this.request('POST', `${call.accountId}/messages`, call.token, {
      recipient: { id: call.to },
      message: instagramMessagePayload(message),
    });
    return payload.message_id ?? null;
  }

  async sendRich(call: InstagramCall, message: InstagramRichMessage): Promise<string | null> {
    const payload = await this.request('POST', `${call.accountId}/messages`, call.token, {
      recipient: { id: call.to },
      message: instagramRichPayload(message),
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

  async privateReply(call: InstagramCall, body: string) {
    const payload = await this.request('POST', `${call.accountId}/messages`, call.token, {
      recipient: { comment_id: call.to },
      message: { text: body },
    });
    return { messageId: payload.message_id ?? null, recipientId: payload.recipient_id ?? null };
  }

  async replyToComment(call: InstagramCall, body: string): Promise<string | null> {
    const payload = await this.request(
      'POST',
      `${encodeURIComponent(call.to)}/replies`,
      call.token,
      { message: body },
    );
    return payload.id ?? null;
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
