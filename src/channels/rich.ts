import type { InteractiveOption, StoredInteractive } from './channel.types';

/**
 * Rich catalogue messages: image cards, an item photo, a menu PDF.
 *
 * The turn stores a channel-neutral `ContentPayload` on the outbound message.
 * At send time `planRich` turns it into the messages one channel can show,
 * within that channel's limits. Anything it cannot plan is left to the
 * ordinary interactive/text path, which always carries the full answer. Pure,
 * so the limits can be evaluated without Meta.
 */

export interface ContentCard {
  /** Choice id the guest's tap comes back with (c1, c2…). */
  id: string;
  itemId: string;
  title: string;
  subtitle: string;
  imageUrl: string | null;
  /** What the guest would have typed; resolved on tap. */
  value: string;
  /** Room cards only: the parts the web widget lays out (additive). */
  room?: RoomCardDetail | null;
  /** Product cards only: what can be tapped instead of one Explore button. */
  buttons?: CardButton[];
}

export interface CardButton {
  id: string;
  title: string;
  /** What the customer would have typed. */
  value: string;
}

export interface RoomCardDetail {
  name: string;
  /** "With breakfast"; null when the provider names no plan. */
  mealPlan: string | null;
  currency: string;
  /** Null when prices are hidden. */
  nightlyRate: number | null;
  /** Whole stay incl. taxes; null when hidden or unknown. */
  total: number | null;
  nights: number | null;
  /** Shown as "Only N left" when low. */
  roomsLeft: number | null;
}

export interface ContentImage {
  url: string;
  caption: string | null;
}

export interface ContentDocument {
  url: string;
  filename: string;
  label: string;
}

/** Stored in the outbound message payload as `content` (additive). */
export interface ContentPayload {
  /**
   * `rooms`: available rooms from the booking provider, shown like a category.
   * `product`: one card with its own buttons; the reply text goes with it.
   */
  kind: 'category' | 'item' | 'rooms' | 'product';
  categoryId: string;
  categoryName: string;
  itemIds: string[];
  /** Short opener shown above cards. */
  intro: string;
  cards: ContentCard[];
  images: ContentImage[];
  document: ContentDocument | null;
  /** One MP4 (the welcome message); sent like the photo. */
  video?: { url: string } | null;
}

/** What one channel can show. Absent on an adapter means text only. */
export interface RichLimits {
  maxCards: number;
  /** Fewer imaged cards than this falls back to a list or text. */
  minCards: number;
  cardTitleChars: number;
  cardSubtitleChars: number;
  cardButtonChars: number;
  /** True when a card message carries its own body text (WhatsApp carousel). */
  cardsHaveBody: boolean;
  cardBodyChars: number;
  /** 0 means an image cannot carry a caption. */
  captionChars: number;
  /** True when a PDF can be sent as a file; otherwise it goes as a link. */
  document: boolean;
  /** Longest text one message may carry. */
  textChars: number;
  /**
   * True when one imaged card can go as a photo with a button under it
   * (WhatsApp, where a carousel needs two cards).
   */
  singleCard?: boolean;
}

export interface RichCardMessage {
  kind: 'cards';
  /** Empty when the channel's cards carry no body. */
  body: string;
  buttonLabel: string;
  cards: Array<{
    id: string;
    title: string;
    subtitle: string;
    imageUrl: string;
    /** Replaces the one button called `buttonLabel`. */
    buttons?: Array<{ id: string; title: string }>;
  }>;
}

export type OutboundRich =
  | RichCardMessage
  | { kind: 'image'; url: string; caption: string | null }
  | { kind: 'video'; url: string; caption: string | null }
  | { kind: 'document'; url: string; filename: string; caption: string | null }
  | { kind: 'text'; body: string }
  /** One card: its photo above the text, with buttons (sent as interactive). */
  | {
      kind: 'photoButton';
      imageUrl: string;
      body: string;
      buttons: Array<{ id: string; title: string }>;
    }
  | { kind: 'link'; body: string; label: string; url: string };

export interface RichPlan {
  messages: OutboundRich[];
  /** What the guest can tap, stored for resolving their choice. */
  stored: StoredInteractive | null;
}

const EXPLORE = 'Explore';
const BOOK_NOW = 'Book now';

export function planRich(
  content: ContentPayload,
  reply: string,
  limits: RichLimits | null | undefined,
): RichPlan | null {
  if (!limits) return null;
  const body = reply.trim();
  if (!body) return null;
  if (content.kind === 'product') return planProduct(content, body, limits);
  return content.kind === 'item' ? planItem(content, body, limits) : planCategory(content, limits);
}

function planCategory(content: ContentPayload, limits: RichLimits): RichPlan | null {
  const cards = content.cards;
  const only = cards.length === 1 ? cards[0] : null;
  if (only?.imageUrl && cards.length < limits.minCards && limits.singleCard) {
    return planSingleCard(content, only, limits);
  }
  // Cards are all-or-nothing: an item without a photo would silently vanish.
  if (cards.length < limits.minCards || cards.some((card) => !card.imageUrl)) return null;

  const batches = chunkCards(cards, limits.maxCards, limits.minCards);
  const messages: OutboundRich[] = [];
  // "Tap Explore on any card" reads oddly when there is one.
  const opener = cards.length === 1 ? content.intro.replace(/ on any card/i, '') : content.intro;
  const intro = clip(opener, limits.cardsHaveBody ? limits.cardBodyChars : limits.textChars);
  if (!limits.cardsHaveBody) messages.push({ kind: 'text', body: intro });

  let start = 0;
  for (const batch of batches) {
    const end = start + batch.length;
    const heading =
      start === 0 ? intro : `${content.categoryName} ${start + 1}-${end} of ${cards.length}`;
    messages.push({
      kind: 'cards',
      body: limits.cardsHaveBody ? clip(heading, limits.cardBodyChars) : '',
      buttonLabel: clip(content.kind === 'rooms' ? BOOK_NOW : EXPLORE, limits.cardButtonChars),
      cards: batch.map((card) => ({
        id: card.id,
        title: clip(card.title, limits.cardTitleChars),
        subtitle: clip(card.subtitle, limits.cardSubtitleChars),
        imageUrl: card.imageUrl as string,
      })),
    });
    start = end;
  }

  const options: InteractiveOption[] = cards.map((card) => ({
    id: card.id,
    title: card.title,
    value: card.value,
  }));
  return { messages, stored: { kind: 'cards', options } };
}

/** One card: photo header, its name and description, and an Explore / Book now button. */
function planSingleCard(content: ContentPayload, card: ContentCard, limits: RichLimits): RichPlan {
  const details = [card.title, card.subtitle].filter(Boolean).join('\n');
  // "Tap Explore on any card" reads oddly when there is one.
  const intro = content.intro.replace(/ on any card/i, '');
  const body = [intro, details].filter(Boolean).join('\n\n');
  return {
    messages: [
      {
        kind: 'photoButton',
        imageUrl: card.imageUrl as string,
        body: clip(body, Math.min(limits.textChars, 1024)),
        buttons: [
          {
            id: card.id,
            title: clip(content.kind === 'rooms' ? BOOK_NOW : EXPLORE, limits.cardButtonChars),
          },
        ],
      },
    ],
    stored: { kind: 'cards', options: [{ id: card.id, title: card.title, value: card.value }] },
  };
}

/**
 * One product: its photo with the answer and buttons in a single message where
 * the channel can do that (WhatsApp), else the answer and then the card.
 */
function planProduct(content: ContentPayload, body: string, limits: RichLimits): RichPlan | null {
  const card = content.cards[0];
  if (!card?.imageUrl || !card.buttons?.length || body.length > limits.textChars) return null;
  const buttons = card.buttons.map(({ id, title }) => ({
    id,
    title: clip(title, limits.cardButtonChars),
  }));
  const stored: StoredInteractive = {
    kind: 'cards',
    options: card.buttons.map(({ id, title, value }) => ({ id, title, value })),
  };
  if (limits.singleCard) {
    if (body.length > 1_024) return null;
    return {
      messages: [{ kind: 'photoButton', imageUrl: card.imageUrl, body, buttons }],
      stored,
    };
  }
  return {
    messages: [
      { kind: 'text', body },
      {
        kind: 'cards',
        body: '',
        buttonLabel: '',
        cards: [
          {
            id: card.id,
            title: clip(card.title, limits.cardTitleChars),
            subtitle: clip(card.subtitle, limits.cardSubtitleChars),
            imageUrl: card.imageUrl,
            buttons,
          },
        ],
      },
    ],
    stored,
  };
}

function planItem(content: ContentPayload, body: string, limits: RichLimits): RichPlan | null {
  const image = content.images[0];
  const video = content.video ?? null;
  if (!image && !content.document && !video) return null;

  const messages: OutboundRich[] = [];
  if (video) {
    if (limits.captionChars > 0 && body.length <= limits.captionChars) {
      messages.push({ kind: 'video', url: video.url, caption: body });
    } else {
      messages.push({ kind: 'video', url: video.url, caption: null });
      messages.push({ kind: 'text', body });
    }
  } else if (image) {
    if (limits.captionChars > 0 && body.length <= limits.captionChars) {
      messages.push({ kind: 'image', url: image.url, caption: body });
    } else {
      messages.push({ kind: 'image', url: image.url, caption: null });
      messages.push({ kind: 'text', body });
    }
    for (const extra of content.images.slice(1)) {
      messages.push({
        kind: 'image',
        url: extra.url,
        caption:
          extra.caption && limits.captionChars > 0
            ? clip(extra.caption, limits.captionChars)
            : null,
      });
    }
  } else {
    messages.push({ kind: 'text', body });
  }

  const document = content.document;
  if (document) {
    messages.push(
      limits.document
        ? {
            kind: 'document',
            url: document.url,
            filename: document.filename,
            caption: document.label,
          }
        : {
            kind: 'link',
            body: document.label,
            label: linkLabel(document.label),
            url: document.url,
          },
    );
  }
  return { messages, stored: null };
}

/**
 * Batches of at most `max`. A lone last card cannot form a carousel, so it
 * borrows one from the batch before it (11 → 9 + 2, 18 → 10 + 8).
 */
export function chunkCards<T>(cards: T[], max: number, min: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < cards.length; index += max) {
    batches.push(cards.slice(index, index + max));
  }
  const last = batches[batches.length - 1];
  const previous = batches[batches.length - 2];
  if (last && previous && last.length < min) {
    const moved = previous.splice(previous.length - (min - last.length));
    batches[batches.length - 1] = [...moved, ...last];
  }
  return batches;
}

/** Text that still answers the guest when no rich message could be sent. */
export function textWithDocumentLink(body: string, content: ContentPayload | null): string {
  let text = body;
  if (content?.video && !text.includes(content.video.url)) {
    text = `${text}\n\nVideo: ${content.video.url}`;
  }
  if (content?.document && !text.includes(content.document.url)) {
    text = `${text}\n\n${content.document.label}: ${content.document.url}`;
  }
  return text;
}

function linkLabel(label: string): string {
  return /menu/i.test(label) ? 'View menu' : 'Open PDF';
}

function clip(text: string, max: number): string {
  const value = text.trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max * 0.6 ? space : cut.length).trim()}…`;
}

// ── stored payload reader ────────────────────────────────────────────────

/** The content payload of a stored message, or null when absent or malformed. */
export function readContentPayload(payload: unknown): ContentPayload | null {
  if (!isRecord(payload) || !isRecord(payload.content)) return null;
  const content = payload.content;
  if (
    content.kind !== 'category' &&
    content.kind !== 'item' &&
    content.kind !== 'rooms' &&
    content.kind !== 'product'
  ) {
    return null;
  }
  const categoryId = asString(content.categoryId);
  const categoryName = asString(content.categoryName);
  if (!categoryId || !categoryName) return null;

  const cards = (Array.isArray(content.cards) ? content.cards : []).flatMap((card) => {
    if (!isRecord(card)) return [];
    const id = asString(card.id);
    const itemId = asString(card.itemId);
    const title = asString(card.title);
    const value = asString(card.value);
    if (!id || !itemId || !title || !value) return [];
    return [
      {
        id,
        itemId,
        title,
        subtitle: asString(card.subtitle) ?? '',
        imageUrl: asString(card.imageUrl),
        value,
        room: readRoomDetail(card.room),
        ...(Array.isArray(card.buttons) ? { buttons: readButtons(card.buttons) } : {}),
      },
    ];
  });
  const images = (Array.isArray(content.images) ? content.images : []).flatMap((image) => {
    if (!isRecord(image)) return [];
    const url = asString(image.url);
    return url ? [{ url, caption: asString(image.caption) }] : [];
  });
  const document = isRecord(content.document)
    ? (() => {
        const doc = content.document;
        const url = asString(doc.url);
        if (!url) return null;
        return {
          url,
          filename: asString(doc.filename) ?? 'document.pdf',
          label: asString(doc.label) ?? 'PDF',
        };
      })()
    : null;

  return {
    kind: content.kind,
    categoryId,
    categoryName,
    itemIds: Array.isArray(content.itemIds)
      ? content.itemIds.filter((id): id is string => typeof id === 'string')
      : [],
    intro: asString(content.intro) ?? categoryName,
    cards,
    images,
    document,
    video: readVideo(content.video),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readRoomDetail(raw: unknown): RoomCardDetail | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw.name);
  const currency = asString(raw.currency);
  if (!name || !currency) return null;
  const num = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    name,
    mealPlan: asString(raw.mealPlan),
    currency,
    nightlyRate: num(raw.nightlyRate),
    total: num(raw.total),
    nights: num(raw.nights),
    roomsLeft: num(raw.roomsLeft),
  };
}

function readButtons(raw: unknown[]): CardButton[] {
  return raw.flatMap((button) => {
    if (!isRecord(button)) return [];
    const id = asString(button.id);
    const title = asString(button.title);
    const value = asString(button.value);
    return id && title && value ? [{ id, title, value }] : [];
  });
}

function readVideo(raw: unknown): { url: string } | null {
  if (!isRecord(raw)) return null;
  const url = asString(raw.url);
  return url ? { url } : null;
}
