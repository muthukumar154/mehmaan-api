import type { InboundKind } from '../channels/channel.types';

/**
 * Instagram messaging webhook (Unified Login, Meta app `instagram` object):
 *
 *   { object: 'instagram', entry: [{ id: <IG account id>, time, messaging: [{
 *       sender: { id }, recipient: { id }, timestamp,
 *       message: { mid, text?, attachments?, is_echo?, is_deleted?,
 *                  is_unsupported?, reply_to?: { story? },
 *                  attachments?: [{ type: 'ig_post', payload: { ig_post_media_id } }
 *                               | { type: 'ig_reel', payload: { reel_video_id } }],
 *                  quick_reply?: { payload } }
 *   }] }] }
 *
 * `message` events and `postback` events (a tapped catalogue card button:
 * `postback: { mid, title, payload }`) matter here. Reactions, read receipts,
 * deletions and unsupported messages are acknowledged and dropped.
 */

export interface InstagramInbound {
  /** The hotel's IG account (entry.id). */
  accountId: string;
  /** The guest: sender for a guest message, recipient for an echo. */
  userId: string;
  mid: string;
  receivedAt: Date;
  kind: Exclude<InboundKind, 'unsupported'>;
  text: string | null;
  mediaType: string | null;
  /** Echoes carry the sending app's id when Meta provides it. */
  appId: string | null;
  rawType: string;
  /** Payload of the quick-reply chip the guest tapped (our option id). */
  choiceId: string | null;
  /** The post or reel the customer shared into the chat, when Meta names it. */
  sharedPostId: string | null;
  /** A photo the customer sent: where Meta serves it (expires after a while). */
  mediaUrl?: string | null;
}

/**
 * A comment under one of the account's posts (`changes[{ field: 'comments' }]`):
 *   value: { id, text, from: { id, username }, media: { id, media_product_type },
 *            parent_id? }
 */
export interface InstagramComment {
  accountId: string;
  commentId: string;
  mediaId: string;
  text: string;
  fromId: string;
  username: string | null;
  receivedAt: Date;
}

export interface ParsedInstagramWebhook {
  messages: InstagramInbound[];
  comments: InstagramComment[];
  ignored: number;
}

type Json = Record<string, unknown>;

export function parseInstagramWebhook(body: unknown): ParsedInstagramWebhook {
  const result: ParsedInstagramWebhook = { messages: [], comments: [], ignored: 0 };
  if (!isObject(body) || body.object !== 'instagram' || !Array.isArray(body.entry)) return result;

  for (const entry of body.entry) {
    if (!isObject(entry)) continue;
    const accountId = str(entry.id);
    // Messages normally arrive as `entry.messaging[]`; Meta's dashboard test
    // (and some deliveries) use `entry.changes[{ field: 'messages', value }]`
    // with the same event inside `value`. Both are read.
    const changes = Array.isArray(entry.changes)
      ? entry.changes
          .filter((change) => isObject(change) && change.field === 'messages')
          .map((change) => (change as Json).value)
      : [];
    const messaging: unknown[] = Array.isArray(entry.messaging) ? entry.messaging : [];
    const events: unknown[] = [...messaging, ...changes];

    const commentChanges = Array.isArray(entry.changes)
      ? entry.changes.filter((change) => isObject(change) && change.field === 'comments')
      : [];
    for (const change of commentChanges) {
      const comment = accountId
        ? parseComment(accountId, (change as Json).value, entry.time)
        : null;
      if (comment) result.comments.push(comment);
      else result.ignored += 1;
    }

    for (const event of events) {
      const parsed = accountId && isObject(event) ? parseEvent(accountId, event) : null;
      if (parsed) result.messages.push(parsed);
      else result.ignored += 1;
    }
  }

  return result;
}

function parseEvent(accountId: string, event: Json): InstagramInbound | null {
  if (!isObject(event.message) && isObject(event.postback)) return parsePostback(accountId, event);
  const message = event.message;
  if (!isObject(message)) return null;
  if (message.is_deleted === true || message.is_unsupported === true) return null;

  const mid = str(message.mid);
  const sender = isObject(event.sender) ? str(event.sender.id) : null;
  const recipient = isObject(event.recipient) ? str(event.recipient.id) : null;
  if (!mid || !sender || !recipient) return null;

  // A message sent by the business account itself is an echo, flagged or not.
  const echo = message.is_echo === true || sender === accountId;
  const userId = echo ? recipient : sender;

  const text = str(message.text);
  const attachments = Array.isArray(message.attachments)
    ? message.attachments.filter(isObject)
    : [];
  const firstType = attachments.length ? (str(attachments[0].type) ?? 'attachment') : null;
  const storyReply = isObject(message.reply_to) && isObject(message.reply_to.story);
  const storyMention = attachments.some((attachment) => attachment.type === 'story_mention');
  const sharedPostId = sharedPost(attachments);

  let kind: InstagramInbound['kind'];
  let rawType: string;
  if (echo) {
    kind = 'echo';
    rawType = text ? 'text' : (firstType ?? 'unknown');
  } else if (storyMention || storyReply) {
    kind = 'story';
    rawType = storyMention ? 'story_mention' : 'story_reply';
  } else if (text) {
    kind = 'text';
    rawType = 'text';
  } else if (firstType === 'template') {
    // Customers cannot send templates: this is a card Instagram makes from
    // something they just typed (a phone number, an address), and the text
    // itself already came as its own message.
    return null;
  } else if (firstType) {
    kind = 'media';
    rawType = firstType;
  } else {
    return null;
  }

  return {
    accountId,
    userId,
    mid,
    receivedAt: toDate(event.timestamp),
    kind,
    text,
    mediaType: kind === 'media' ? firstType : null,
    appId: str(message.app_id),
    rawType,
    choiceId:
      kind === 'text' && isObject(message.quick_reply) ? str(message.quick_reply.payload) : null,
    sharedPostId: echo ? null : sharedPostId,
    mediaUrl: kind === 'media' && firstType === 'image' ? imageUrl(attachments[0]) : null,
  };
}

function imageUrl(attachment: Json): string | null {
  return isObject(attachment.payload) ? str(attachment.payload.url) : null;
}

/** The shop's own comments and replies inside a thread are not questions to answer. */
function parseComment(accountId: string, value: unknown, time: unknown): InstagramComment | null {
  if (!isObject(value)) return null;
  const from = isObject(value.from) ? value.from : null;
  const media = isObject(value.media) ? value.media : null;
  const commentId = str(value.id);
  const fromId = from ? str(from.id) : null;
  const mediaId = media ? str(media.id) : null;
  const text = str(value.text);
  if (!commentId || !fromId || !mediaId || !text) return null;
  if (fromId === accountId || str(value.parent_id)) return null;
  return {
    accountId,
    commentId,
    mediaId,
    text,
    fromId,
    username: from ? str(from.username) : null,
    // `entry.time` is in seconds for change events.
    receivedAt: toDate(time),
  };
}

/** A shared post names its media id; a reel its video id. Old "share" links name neither. */
function sharedPost(attachments: Json[]): string | null {
  for (const attachment of attachments) {
    const payload = isObject(attachment.payload) ? attachment.payload : null;
    if (!payload) continue;
    if (attachment.type === 'ig_post') return str(payload.ig_post_media_id);
    if (attachment.type === 'ig_reel') return str(payload.reel_video_id);
  }
  return null;
}

/**
 * A tapped card button. It reads as the guest typing the button title, with
 * the card id as the choice so the pipeline resolves what the card meant.
 */
function parsePostback(accountId: string, event: Json): InstagramInbound | null {
  const postback = event.postback as Json;
  const sender = isObject(event.sender) ? str(event.sender.id) : null;
  const payload = str(postback.payload);
  if (!sender || sender === accountId || !payload) return null;
  const title = str(postback.title) ?? payload;
  return {
    accountId,
    userId: sender,
    // Postbacks may arrive without a mid; the payload and time keep them unique.
    mid:
      str(postback.mid) ??
      `postback_${sender}_${typeof event.timestamp === 'number' ? event.timestamp : Date.now()}`,
    receivedAt: toDate(event.timestamp),
    kind: 'text',
    text: title,
    mediaType: null,
    appId: null,
    rawType: 'postback',
    choiceId: payload,
    sharedPostId: null,
  };
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Instagram timestamps are milliseconds (WhatsApp's are seconds). */
function toDate(value: unknown): Date {
  const ms = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return new Date();
  return new Date(ms < 1e12 ? ms * 1_000 : ms);
}
