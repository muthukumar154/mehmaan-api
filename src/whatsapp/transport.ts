import { Injectable, Logger } from '@nestjs/common';
import type { OutboundInteractive } from '../channels/channel.types';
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

export interface TypingIndicatorInput {
  phoneNumberId: string;
  token: string;
  /** The inbound message being answered: Meta marks it read and shows "typing…". */
  waMessageId: string;
}

export interface WhatsAppTransport {
  sendText(input: SendTextInput): Promise<SendTextResult>;
  /** Sends one interactive message (buttons, list, CTA URL or Flow). */
  sendInteractive(input: SendInteractiveInput): Promise<SendTextResult>;
  /**
   * Shows the guest a typing indicator (and blue ticks on their message). Meta
   * clears it when our reply lands or after ~25 seconds, whichever comes first.
   */
  showTyping(input: TypingIndicatorInput): Promise<void>;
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
    case 'flow':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'flow',
          body: { text: message.body },
          action: {
            name: 'flow',
            parameters: {
              flow_message_version: '3',
              flow_id: message.flow.id,
              flow_token: message.flow.token,
              flow_cta: message.flow.cta,
              flow_action: 'navigate',
            },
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
