import type { Hotel } from '../generated/prisma-mongo';

/**
 * Contract between the shared conversation pipeline and a messaging channel.
 *
 * The pipeline (inbound turn, outbox, send) knows nothing about Meta payloads
 * or endpoints. Each channel parses its own webhook into an `InboundTurn` and
 * implements a `ChannelAdapter` for delivery.
 */

export const CHANNELS = ['whatsapp', 'instagram'] as const;
export type ChannelName = (typeof CHANNELS)[number];

export function isChannelName(value: string): value is ChannelName {
  return (CHANNELS as readonly string[]).includes(value);
}

/** Job type that delivers a stored outbound message on a channel. */
export function sendJobType(channel: ChannelName): string {
  return `${channel}.send`;
}

/**
 * - text: answered by the bot
 * - media: photo/voice/etc., answered with a fixed "text only" line
 * - story: story mention or story reply, stored silently
 * - echo: a message the business sent from outside this app (e.g. staff typing
 *   in the Instagram app); stored as staff and pauses the bot
 * - flow: a completed WhatsApp Flow form, converted into booking details
 * - unsupported: anything the channel could not represent
 */
export type InboundKind = 'text' | 'media' | 'story' | 'echo' | 'flow' | 'unsupported';

export interface InboundTurn {
  channel: ChannelName;
  hotelId: string;
  /** The hotel's receiving account on the channel (phone number id, IG account id). */
  accountId: string;
  /** The guest's id on the channel (wa_id, IGSID). */
  userId: string;
  providerMessageId: string;
  /** ISO string. */
  receivedAt: string;
  kind: InboundKind;
  text: string | null;
  mediaType: string | null;
  mediaId: string | null;
  contactName: string | null;
  username: string | null;
  /** Only channels keyed on a phone number know it. */
  phone: string | null;
  rawType: string;
  /** Id of the interactive option the guest tapped, if any. */
  choiceId: string | null;
  /** Provider id of the message being replied to (`context.id`). */
  replyToProviderMessageId: string | null;
  /** Parsed `nfm_reply.response_json` for a completed Flow. */
  flowResponse: Record<string, unknown> | null;
  /** Raw `response_json` string, kept when it could not be parsed. */
  flowResponseRaw: string | null;
}

export interface ChannelTarget {
  accountId: string;
  token: string;
  /** The guest's id on the channel. */
  to: string;
}

export interface ChannelProfile {
  name: string | null;
  username: string | null;
}

/** One guest-facing choice. `value` is the message the guest would have typed. */
export interface InteractiveOption {
  id: string;
  title: string;
  value: string;
  description?: string | null;
}

/** Per-channel limits for interactive messages. */
export interface InteractiveLimits {
  bodyChars: number;
  maxButtons: number;
  buttonTitleChars: number;
  maxRows: number;
  rowTitleChars: number;
  rowDescriptionChars: number;
  listButtonChars: number;
  ctaLabelChars: number;
  flowCtaChars: number;
}

/** A planned interactive message, independent of the provider payload. */
export type OutboundInteractive =
  | { kind: 'buttons'; body: string; options: InteractiveOption[] }
  | { kind: 'list'; body: string; buttonLabel: string; options: InteractiveOption[] }
  | { kind: 'cta_url'; body: string; cta: { label: string; url: string } }
  | { kind: 'flow'; body: string; flow: { id: string; token: string; cta: string } };

/** What was actually offered, stored in the outbound message payload. */
export interface StoredInteractive {
  kind: OutboundInteractive['kind'];
  options?: InteractiveOption[];
  cta?: { label: string; url: string };
  flow?: { id: string; token: string; cta: string };
}

export interface ChannelAdapter {
  readonly channel: ChannelName;
  /** Hard limit of one provider message; longer bodies are split. */
  readonly maxTextLength: number;
  /** Soft limit passed to the model, or null for the default prompt. */
  readonly maxReplyChars: number | null;
  /** Present when the channel can render choices; absent means text only. */
  readonly interactive?: InteractiveLimits | null;

  /**
   * Sending identity for a hotel. Throws PermanentJobError when the hotel has
   * no account or credential for this channel: retrying cannot fix that.
   */
  target(hotel: Hotel, to: string): Promise<ChannelTarget>;

  /** Returns the provider message id. Throws on failure. */
  sendText(target: ChannelTarget, body: string): Promise<string | null>;

  /** Optional: channels without it always get the text fallback. */
  sendInteractive?(target: ChannelTarget, message: OutboundInteractive): Promise<string | null>;

  /** Read receipt + typing indicator for the message being answered. */
  showTyping(target: ChannelTarget, providerMessageId: string): Promise<void>;

  /** Best-effort profile lookup for a new contact. */
  profile?(target: ChannelTarget): Promise<ChannelProfile | null>;

  /**
   * A short reason (e.g. `meta_131047`) when the error can never succeed on
   * retry, or null when the job should be retried.
   */
  permanentReason(error: unknown): string | null;
}
