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
  contactName: string | null;
  username: string | null;
  /** Only channels keyed on a phone number know it. */
  phone: string | null;
  rawType: string;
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

export interface ChannelAdapter {
  readonly channel: ChannelName;
  /** Hard limit of one provider message; longer bodies are split. */
  readonly maxTextLength: number;
  /** Soft limit passed to the model, or null for the default prompt. */
  readonly maxReplyChars: number | null;

  /**
   * Sending identity for a hotel. Throws PermanentJobError when the hotel has
   * no account or credential for this channel: retrying cannot fix that.
   */
  target(hotel: Hotel, to: string): Promise<ChannelTarget>;

  /** Returns the provider message id. Throws on failure. */
  sendText(target: ChannelTarget, body: string): Promise<string | null>;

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
