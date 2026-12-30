import type { Hotel } from '../generated/prisma-mongo';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import type { OutboundRich, RichLimits } from './rich';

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
 * - unsupported: anything the channel could not represent
 */
export type InboundKind = 'text' | 'media' | 'story' | 'echo' | 'unsupported';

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
  /** Instagram: where Meta serves the attachment (a photo's CDN link). */
  mediaUrl?: string | null;
  contactName: string | null;
  username: string | null;
  /** Only channels keyed on a phone number know it. */
  phone: string | null;
  rawType: string;
  /** Id of the interactive option the guest tapped, if any. */
  choiceId: string | null;
  /** Provider id of the message being replied to (`context.id`). */
  replyToProviderMessageId: string | null;
  /** Instagram: the shop's post or reel the customer shared into the chat. */
  sharedPostId?: string | null;
  /** WhatsApp: a location pin the guest sent. */
  location?: { lat: number; lng: number; label: string | null } | null;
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
  /** Longest body a link button may carry, when stricter than bodyChars (Instagram). */
  ctaBodyChars?: number;
  /** True when reply buttons can carry a photo/video/PDF header (WhatsApp). */
  buttonHeader?: boolean;
}

export interface InteractiveHeader {
  kind: 'image' | 'video' | 'document';
  url: string;
  filename?: string | null;
}

/** A planned interactive message, independent of the provider payload. */
export type OutboundInteractive =
  | {
      kind: 'buttons';
      body: string;
      options: InteractiveOption[];
      /** A photo, MP4 or PDF above the buttons (WhatsApp only; see `buttonHeader`). */
      header?: InteractiveHeader | null;
    }
  | { kind: 'list'; body: string; buttonLabel: string; options: InteractiveOption[] }
  | { kind: 'cta_url'; body: string; cta: { label: string; url: string } };

/** What was actually offered, stored in the outbound message payload. */
export interface StoredInteractive {
  /** `cards` is a catalogue carousel; its options resolve taps like buttons. */
  kind: OutboundInteractive['kind'] | 'cards';
  options?: InteractiveOption[];
  cta?: { label: string; url: string };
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

  /** Present when the channel can show catalogue cards, photos or PDFs. */
  readonly rich?: RichLimits | null;

  /** Sends one planned rich message (cards, image, document). Text and links use the other methods. */
  sendRich?(target: ChannelTarget, message: OutboundRich): Promise<string | null>;

  /** Read receipt + typing indicator for the message being answered. */
  showTyping(target: ChannelTarget, providerMessageId: string): Promise<void>;

  /** A photo the guest sent, for shop photo search. Null when it cannot be read. */
  downloadMedia?(
    target: ChannelTarget,
    media: { mediaId: string | null; url: string | null },
  ): Promise<ImagePhoto | null>;

  /** Best-effort profile lookup for a new contact. */
  profile?(target: ChannelTarget): Promise<ChannelProfile | null>;

  /**
   * A short reason (e.g. `meta_131047`) when the error can never succeed on
   * retry, or null when the job should be retried.
   */
  permanentReason(error: unknown): string | null;
}
