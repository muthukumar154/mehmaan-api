import type { Hotel } from '../generated/prisma-mongo';
import { industryOf, type Industry } from '../hotels/industry';
import type { InteractiveOption } from './channel.types';
import type { ContentPayload } from './rich';

/**
 * The hotel's welcome: sent once, before the first reply to a new guest on
 * WhatsApp or Instagram. Text is the persona greeting (or a default line); the
 * optional media is one uploaded photo, MP4 or PDF, delivered like a catalogue
 * item so every channel's fallbacks (caption limits, PDF as a link) apply.
 */

export interface WelcomeMessage {
  text: string;
  /**
   * Stored on the outbound message. send.service delivers `content` (the
   * media) and `options` (Book a room + catalogue categories) together.
   */
  payload: { intent: 'welcome'; content?: ContentPayload; options?: WelcomeOption[] };
}

export type WelcomeOption = Pick<InteractiveOption, 'title' | 'value'>;

export const BOOK_A_ROOM: WelcomeOption = {
  title: 'Book a room',
  value: "I'd like to book a room",
};

/** Reply buttons are at most 20 characters on WhatsApp and Instagram. */
const TITLE_CHARS = 20;
/** A WhatsApp list holds 10 rows: Book a room + 9 categories. */
export const MAX_WELCOME_CATEGORIES = 9;

/**
 * Book a room, then one button per catalogue category. A tap sends the full
 * category name, which the catalogue answers with that category's cards.
 * Only a hotel takes room bookings or answers from the hotel catalogue, so any
 * other business has no buttons here.
 */
export function welcomeOptions(
  categories: string[],
  industry: Industry = 'hotel',
): WelcomeOption[] {
  if (industry !== 'hotel') return [];
  const seen = new Set([BOOK_A_ROOM.title.toLowerCase()]);
  const options = [BOOK_A_ROOM];
  for (const raw of categories) {
    const name = raw.trim();
    const title = clipTitle(name);
    if (!name || seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    options.push({ title, value: name });
    if (options.length > MAX_WELCOME_CATEGORIES) break;
  }
  return options;
}

function clipTitle(name: string): string {
  if (name.length <= TITLE_CHARS) return name;
  const cut = name.slice(0, TITLE_CHARS - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > TITLE_CHARS * 0.6 ? cut.slice(0, space) : cut).trim()}…`;
}

const OPENER: Record<Industry, string> = {
  hotel: 'How can I help with your stay?',
  retail: 'What are you looking for today?',
  realty: 'Looking to buy or rent? Tell me the area and budget.',
};

export type MediaUrl = (fileId: string, name: string) => string;

export function welcomeMessage(
  hotel: Hotel,
  mediaUrl: MediaUrl | null,
  categories: string[] = [],
): WelcomeMessage | null {
  const persona = hotel.persona;
  if (persona.welcomeEnabled !== true) return null;
  const industry = industryOf(hotel);
  // Doubled spaces from the settings box ("Welcome  to") are collapsed; line breaks stay.
  const text =
    persona.greeting?.replace(/[ \t]{2,}/g, ' ').trim() ||
    `Hi! I'm ${persona.agentName}, the virtual assistant for ${hotel.name}. ${OPENER[industry]}`;

  const options = welcomeOptions(categories, industry);
  const media = persona.welcomeMedia;
  if (!media || !mediaUrl) return { text, payload: { intent: 'welcome', options } };
  const url = mediaUrl(media.fileId, media.name);
  const content: ContentPayload = {
    kind: 'item',
    categoryId: 'welcome',
    categoryName: 'Welcome',
    itemIds: [],
    intro: text,
    cards: [],
    images: media.kind === 'image' ? [{ url, caption: null }] : [],
    document:
      media.kind === 'pdf' ? { url, filename: media.name, label: documentLabel(media.name) } : null,
    video: media.kind === 'video' ? { url } : null,
  };
  return { text, payload: { intent: 'welcome', content, options } };
}

/** "hotel-brochure.pdf" → "Hotel brochure". */
export function documentLabel(name: string): string {
  const stem = name
    .replace(/\.[^.]*$/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!stem) return 'Brochure';
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}
