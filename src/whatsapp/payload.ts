/**
 * WhatsApp Cloud API webhook payload → a small, channel-specific shape.
 *
 * Pure and dependency-free: no database, no network, no logging. Meta changes
 * payload details quietly, so this must never throw on an unexpected shape — an
 * unrecognised message is counted and skipped, and the webhook still acks.
 */

import { normalizePhone } from '../common/text.util';

export type InboundKind = 'text' | 'media' | 'unsupported';

export interface InboundMessage {
  phoneNumberId: string;
  /** Guest WhatsApp id: digits only, country code included. */
  waId: string;
  waMessageId: string;
  receivedAt: Date;
  kind: InboundKind;
  /** Text to answer. Null for media. */
  text: string | null;
  mediaType: string | null;
  mediaId: string | null;
  contactName: string | null;
  /** Original Meta type, kept for support and future handling. */
  rawType: string;
  /** Id of the reply button or list row the guest tapped. */
  choiceId: string | null;
  /** The message the guest replied to (`context.id`), used to resolve a tap. */
  replyToProviderMessageId: string | null;
  /** A location pin the guest sent; real-estate customers search near it. */
  location?: InboundLocation | null;
}

export interface InboundLocation {
  lat: number;
  lng: number;
  /** The place's name or address, when WhatsApp sent one. */
  label: string | null;
}

export interface InboundStatus {
  waMessageId: string;
  status: string;
  recipientId: string;
  timestamp: Date;
  /** Receiving number, used to attribute the status to a hotel. */
  phoneNumberId: string;
  errorCode: number | null;
  errorTitle: string | null;
}

/** A WhatsApp voice call the customer started (`calls` webhook field). */
export interface InboundCall {
  phoneNumberId: string;
  callId: string;
  /** The caller: digits only, country code included. */
  waId: string;
  /** "connect" carries the caller's SDP offer; "terminate" ends the call. */
  event: string;
  /** The SDP offer on "connect". */
  sdp: string | null;
  contactName: string | null;
  at: Date;
  /** On "terminate": Completed, Failed… */
  status: string | null;
  durationSeconds: number | null;
}

export interface ParsedWebhook {
  wabaId: string | null;
  messages: InboundMessage[];
  statuses: InboundStatus[];
  calls: InboundCall[];
  /** Entries we understood but do not act on (reactions, system events, ...). */
  ignored: number;
}

export const WHATSAPP_OBJECT =
  'whatsapp_business_account'; /** Message types we turn into text. Everything else is media or unsupported. */
const MEDIA_TYPES = new Set(['image', 'audio', 'video', 'document', 'sticker']);

export function parseWhatsappWebhook(payload: unknown): ParsedWebhook {
  const result: ParsedWebhook = {
    wabaId: null,
    messages: [],
    statuses: [],
    calls: [],
    ignored: 0,
  };

  const root = asRecord(payload);
  if (!root || root.object !== WHATSAPP_OBJECT) return result;

  for (const entry of asArray(root.entry)) {
    const entryRecord = asRecord(entry);
    if (!entryRecord) continue;
    result.wabaId ??= asString(entryRecord.id);

    for (const change of asArray(entryRecord.changes)) {
      // Other subscribed events (alerts, templates, history…) are not chats.
      const field = asString(asRecord(change)?.field);
      if (field && field !== 'messages' && field !== 'calls') continue;
      const value = asRecord(asRecord(change)?.value);
      if (!value) continue;

      const metadata = asRecord(value.metadata);
      const phoneNumberId = asString(metadata?.phone_number_id);
      if (!phoneNumberId) continue;

      const contacts = asArray(value.contacts);
      const contactName =
        contacts
          .map((contact) => asString(asRecord(asRecord(contact)?.profile)?.name))
          .find((name): name is string => Boolean(name)) ?? null;

      for (const message of asArray(value.messages)) {
        const parsed = parseMessage(asRecord(message), phoneNumberId, contactName);
        if (parsed) result.messages.push(parsed);
        else result.ignored += 1;
      }

      for (const status of asArray(value.statuses)) {
        const parsed = parseStatus(asRecord(status), phoneNumberId);
        if (parsed) result.statuses.push(parsed);
        else result.ignored += 1;
      }

      for (const call of asArray(value.calls)) {
        const parsed = parseCall(asRecord(call), phoneNumberId, contactName);
        if (parsed) result.calls.push(parsed);
        else result.ignored += 1;
      }
    }
  }

  return result;
}

function parseCall(
  call: Record<string, unknown> | null,
  phoneNumberId: string,
  contactName: string | null,
): InboundCall | null {
  const callId = asString(call?.id);
  const event = asString(call?.event);
  const waId = normalizePhone(asString(call?.from) ?? '');
  if (!call || !callId || !event || !waId) return null;
  const session = asRecord(call.session);
  const duration = Number(call.duration);
  return {
    phoneNumberId,
    callId,
    waId,
    event,
    // Kept exactly as sent: SDP lines end in CRLF, which trimming would cut.
    sdp:
      asString(session?.sdp_type) === 'offer' && typeof session?.sdp === 'string'
        ? session.sdp
        : null,
    contactName,
    at: toDate(call.timestamp),
    status: asString(call.status),
    durationSeconds: Number.isFinite(duration) && call.duration !== undefined ? duration : null,
  };
}

function parseMessage(
  message: Record<string, unknown> | null,
  phoneNumberId: string,
  contactName: string | null,
): InboundMessage | null {
  if (!message) return null;

  const rawWaId = asString(message.from);
  const waMessageId = asString(message.id);
  if (!rawWaId || !waMessageId) return null;
  const waId = normalizePhone(rawWaId);
  if (!waId) return null;

  const type = asString(message.type) ?? 'unknown';
  const receivedAt = toDate(message.timestamp);
  const base = {
    phoneNumberId,
    waId,
    waMessageId,
    receivedAt,
    contactName,
    rawType: type,
    choiceId: null as string | null,
    replyToProviderMessageId: asString(asRecord(message.context)?.id),
  };

  if (type === 'text') {
    const text = asString(asRecord(message.text)?.body)?.trim();
    return text ? { ...base, kind: 'text', text, mediaType: null, mediaId: null } : null;
  }

  // Template quick replies and interactive taps are choices, not media: the
  // title is what the guest saw, the id is what they actually tapped.
  if (type === 'button') {
    const button = asRecord(message.button);
    const text = asString(button?.text)?.trim();
    return text
      ? {
          ...base,
          kind: 'text',
          text,
          mediaType: null,
          mediaId: null,
          choiceId: asString(button?.payload),
        }
      : null;
  }

  if (type === 'interactive') {
    const interactive = asRecord(message.interactive);

    const buttonReply = asRecord(interactive?.button_reply);
    const listReply = asRecord(interactive?.list_reply);
    const text = asString(buttonReply?.title) ?? asString(listReply?.title);
    const choiceId = asString(buttonReply?.id) ?? asString(listReply?.id);
    const trimmed = text?.trim();
    return trimmed
      ? { ...base, kind: 'text', text: trimmed, mediaType: null, mediaId: null, choiceId }
      : null;
  }

  if (MEDIA_TYPES.has(type)) {
    const media = asRecord(message[type]);
    return {
      ...base,
      kind: 'media',
      // A photo's caption is the customer's question about it ("M size iruka?").
      text: asString(media?.caption)?.trim() || null,
      mediaType: type,
      mediaId: asString(media?.id),
    };
  }

  // Reactions, system events and delivery errors never need a guest-facing
  // answer: drop them so nobody gets spammed for tapping an emoji.
  if (type === 'reaction' || type === 'system' || type === 'errors') return null;

  if (type === 'location') {
    const pin = asRecord(message.location);
    const lat = Number(pin?.latitude);
    const lng = Number(pin?.longitude);
    const valid =
      Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const label = asString(pin?.name) ?? asString(pin?.address);
    return {
      ...base,
      kind: 'unsupported',
      // Shown in the inbox; only real estate answers a pin.
      text: label ? `Location: ${label}` : 'Location pin',
      mediaType: null,
      mediaId: null,
      location: valid ? { lat, lng, label: label ?? null } : null,
    };
  }

  // Location, contacts and anything Meta adds later: recorded as unsupported so
  // the caller can send one polite line instead of guessing.
  return {
    ...base,
    kind: 'unsupported',
    text: null,
    mediaType: null,
    mediaId: null,
  };
}

function parseStatus(
  status: Record<string, unknown> | null,
  phoneNumberId: string,
): InboundStatus | null {
  if (!status) return null;

  const waMessageId = asString(status.id);
  const state = asString(status.status);
  if (!waMessageId || !state) return null;

  const errors = asArray(status.errors);
  const firstError = asRecord(errors[0]);

  return {
    waMessageId,
    status: state,
    recipientId: normalizePhone(asString(status.recipient_id) ?? ''),
    timestamp: toDate(status.timestamp),
    phoneNumberId,
    errorCode: typeof firstError?.code === 'number' ? firstError.code : null,
    errorTitle: asString(firstError?.title),
  };
}

// ── tolerant navigation helpers ───────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Meta sends Unix seconds as a string. Anything unparseable becomes "now". */
function toDate(value: unknown): Date {
  const seconds =
    typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date();
  return new Date(seconds * 1_000);
}
