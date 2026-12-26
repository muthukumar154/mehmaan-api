import { Injectable, Logger } from '@nestjs/common';
import { downloadPhoto, MAX_PHOTO_BYTES } from '../channels/media-download';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import type { InteractiveHeader, OutboundInteractive } from '../channels/channel.types';
import type { OutboundRich } from '../channels/rich';
import { ConfigService } from '../config/config.service';

/**
 * WhatsApp Cloud API transport.
 *
 * One method, no SDK: the payload is small and stable, and a dependency here
 * would only add a version to track. Errors carry Meta's numeric code because
 * the worker's retry decision depends on it (a closed 24h window must not be
 * retried, a 429 must be).
 */

export interface SendTextInput {
  phoneNumberId: string;
  token: string;
  /** Guest id: digits, country code included (no plus sign). */
  to: string;
  body: string;
}

export interface SendTextResult {
  providerMessageId: string | null;
}

export interface SendInteractiveInput {
  phoneNumberId: string;
  token: string;
  to: string;
  message: OutboundInteractive;
}

export interface SendRichInput {
  phoneNumberId: string;
  token: string;
  to: string;
  /** cards, image or document; text and links go through the other methods. */
  message: Extract<OutboundRich, { kind: 'cards' | 'image' | 'video' | 'document' }>;
}

export interface SendTemplateInput {
  phoneNumberId: string;
  token: string;
  to: string;
  /** An approved template on the business's WhatsApp account. */
  name: string;
  /** e.g. "en" or "en_US", as the template was approved. */
  language: string;
  /** Body variables {{1}}, {{2}}…, in order. */
  bodyParams: string[];
}

export interface TypingIndicatorInput {
  phoneNumberId: string;
  token: string;
  /** The inbound message being answered: Meta marks it read and shows "typing…". */
  waMessageId: string;
}

export interface WhatsAppTransport {
  sendText(input: SendTextInput): Promise<SendTextResult>;
  /** Sends one interactive message (buttons, list or CTA URL). */
  sendInteractive(input: SendInteractiveInput): Promise<SendTextResult>;
  /** Sends a catalogue carousel, photo or PDF. Optional: without it, text only. */
  sendRich?(input: SendRichInput): Promise<SendTextResult>;
  /**
   * Shows the guest a typing indicator (and blue ticks on their message). Meta
   * clears it when our reply lands or after ~25 seconds, whichever comes first.
   */
  showTyping(input: TypingIndicatorInput): Promise<void>;
  /** A template message, allowed outside the 24-hour window. Optional. */
  sendTemplate?(input: SendTemplateInput): Promise<SendTextResult>;
  /** A photo the guest sent (by its media id). Optional: without it photos are not read. */
  downloadMedia?(input: { mediaId: string; token: string }): Promise<ImagePhoto | null>;
}

/** Injection token: the interface cannot be a Nest provider on its own. */
export const WHATSAPP_TRANSPORT = Symbol('WHATSAPP_TRANSPORT');

/** Meta error codes we treat as permanent: retrying cannot fix them. */
const PERMANENT_META_CODES = new Set([
  100, // invalid parameter
  190, // invalid/expired access token
  368, // temporarily blocked for policy violations
  131026, // message undeliverable
  131047, // re-engagement required: outside the 24h window
  131051, // unsupported message type
  131053, // media upload error
]);

export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly subcode: number | null = null,
  ) {
    super(message);
    this.name = 'WhatsAppApiError';
  }

  /** 4xx (except rate limiting) and known business errors are not retryable. */
  get permanent(): boolean {
    if (this.code !== null && PERMANENT_META_CODES.has(this.code)) return true;
    if (this.status === 429) return false;
    return this.status >= 400 && this.status < 500;
  }
}

interface GraphSendResponse {
  messages?: Array<{ id?: string }>;
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    type?: string;
  };
}

/** Meta rejects a carousel card body of 160 characters or more. */
export const WHATSAPP_CARD_BODY_MAX = 159;

/**
 * Graph API body for one catalogue message. Pure for the same reason as the
 * interactive payload: a 160-character card body or a missing image header
 * is a rejected send.
 *
 * The carousel is the raw interactive kind (no template approval). Its card
 * images must be links: Meta rejects uploaded media ids there.
 */
export function buildRichPayload(
  to: string,
  message: SendRichInput['message'],
): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
  if (message.kind === 'image') {
    return {
      ...base,
      type: 'image',
      image: {
        link: message.url,
        ...(message.caption ? { caption: message.caption.slice(0, 1_024) } : {}),
      },
    };
  }
  if (message.kind === 'video') {
    return {
      ...base,
      type: 'video',
      video: {
        link: message.url,
        ...(message.caption ? { caption: message.caption.slice(0, 1_024) } : {}),
      },
    };
  }
  if (message.kind === 'document') {
    return {
      ...base,
      type: 'document',
      document: {
        link: message.url,
        filename: message.filename,
        ...(message.caption ? { caption: message.caption.slice(0, 1_024) } : {}),
      },
    };
  }
  if (message.cards.length < 2 || message.cards.length > 10) {
    throw new Error(`A WhatsApp carousel needs 2-10 cards, got ${message.cards.length}.`);
  }
  return {
    ...base,
    type: 'interactive',
    interactive: {
      type: 'carousel',
      body: { text: message.body || 'Swipe to explore:' },
      action: {
        cards: message.cards.map((card, index) => ({
          card_index: index,
          type: 'BUTTON',
          header: { type: 'image', image: { link: card.imageUrl } },
          body: { text: cardBody(card.title, card.subtitle) },
          action: {
            buttons: [
              {
                type: 'quick_reply',
                quick_reply: { id: card.id, title: message.buttonLabel.slice(0, 20) },
              },
            ],
          },
        })),
      },
    },
  };
}

function cardBody(title: string, subtitle: string): string {
  const text = subtitle ? `*${title}*\n${subtitle}` : `*${title}*`;
  if (text.length <= WHATSAPP_CARD_BODY_MAX) return text;
  return `${text.slice(0, WHATSAPP_CARD_BODY_MAX - 1).trimEnd()}…`;
}

/**
 * Graph API body for one interactive message. Pure so the exact payload can be
 * asserted without a network call: a wrong button count or row shape is a
 * rejected send, not a cosmetic bug.
 */
export function buildInteractivePayload(
  to: string,
  message: OutboundInteractive,
): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };

  switch (message.kind) {
    case 'buttons':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          ...(message.header ? { header: buttonHeader(message.header) } : {}),
          body: { text: message.body },
          action: {
            buttons: message.options.map((option) => ({
              type: 'reply',
              reply: { id: option.id, title: option.title },
            })),
          },
        },
      };
    case 'list':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: message.body },
          action: {
            button: message.buttonLabel,
            sections: [
              {
                rows: message.options.map((option) => ({
                  id: option.id,
                  title: option.title,
                  ...(option.description ? { description: option.description } : {}),
                })),
              },
            ],
          },
        },
      };
    case 'cta_url':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: message.body },
          action: {
            name: 'cta_url',
            parameters: { display_text: message.cta.label, url: message.cta.url },
          },
        },
      };
    default: {
      const unreachable: never = message;
      throw new Error(`Unsupported interactive kind: ${JSON.stringify(unreachable)}`);
    }
  }
}

@Injectable()
export class CloudApiTransport implements WhatsAppTransport {
  private readonly logger = new Logger(CloudApiTransport.name);

  constructor(private readonly config: ConfigService) {}

  async sendText(input: SendTextInput): Promise<SendTextResult> {
    return this.post(
      `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/messages`,
      input.token,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: 'text',
        // Preview URLs let a guest see the link target before tapping it.
        text: { preview_url: false, body: input.body },
      },
    );
  }

  async sendInteractive(input: SendInteractiveInput): Promise<SendTextResult> {
    return this.post(
      `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/messages`,
      input.token,
      buildInteractivePayload(input.to, input.message),
    );
  }

  async sendRich(input: SendRichInput): Promise<SendTextResult> {
    return this.post(
      `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/messages`,
      input.token,
      buildRichPayload(input.to, input.message),
    );
  }

  async sendTemplate(input: SendTemplateInput): Promise<SendTextResult> {
    return this.post(
      `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/messages`,
      input.token,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: 'template',
        template: {
          name: input.name,
          language: { code: input.language },
          components: input.bodyParams.length
            ? [
                {
                  type: 'body',
                  // Meta refuses new lines and long runs of spaces in variables.
                  parameters: input.bodyParams.map((text) => ({
                    type: 'text',
                    text: text.replace(/\s+/g, ' ').trim().slice(0, 900),
                  })),
                },
              ]
            : [],
        },
      },
    );
  }

  private async post(
    url: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<SendTextResult> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      // Network failure: no HTTP status, so the worker decides to retry.
      throw new WhatsAppApiError(`WhatsApp request failed: ${(error as Error).message}`, 0, null);
    }

    const payload = (await response.json().catch(() => ({}))) as GraphSendResponse;

    if (!response.ok || payload.error) {
      const code = payload.error?.code ?? null;
      const message = payload.error?.message ?? response.statusText;
      this.logger.warn(`Send failed (${response.status}, code ${code ?? 'n/a'}): ${message}`);
      throw new WhatsAppApiError(
        `WhatsApp rejected the message: ${message}`,
        response.status,
        code,
        payload.error?.error_subcode ?? null,
      );
    }

    return { providerMessageId: payload.messages?.[0]?.id ?? null };
  }

  async downloadMedia(input: { mediaId: string; token: string }): Promise<ImagePhoto | null> {
    const headers = { authorization: `Bearer ${input.token}` };
    const response = await fetch(
      `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${encodeURIComponent(input.mediaId)}`,
      { headers, signal: AbortSignal.timeout(8_000) },
    );
    if (!response.ok) return null;
    const media = (await response.json().catch(() => ({}))) as {
      url?: string;
      mime_type?: string;
      file_size?: number;
    };
    if (!media.url || !media.mime_type?.startsWith('image/')) return null;
    if ((media.file_size ?? 0) > MAX_PHOTO_BYTES) return null;
    return downloadPhoto(media.url, headers);
  }

  async showTyping(input: TypingIndicatorInput): Promise<void> {
    const url = `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/messages`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: input.waMessageId,
        typing_indicator: { type: 'text' },
      }),
      signal: AbortSignal.timeout(5_000),
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as GraphSendResponse;
      throw new WhatsAppApiError(
        `Typing indicator rejected: ${payload.error?.message ?? response.statusText}`,
        response.status,
        payload.error?.code ?? null,
        payload.error?.error_subcode ?? null,
      );
    }
  }
}

/** Graph `interactive.header` for reply buttons: a linked photo, MP4 or PDF. */
function buttonHeader(header: InteractiveHeader): Record<string, unknown> {
  if (header.kind === 'document') {
    return {
      type: 'document',
      document: { link: header.url, ...(header.filename ? { filename: header.filename } : {}) },
    };
  }
  return { type: header.kind, [header.kind]: { link: header.url } };
}
