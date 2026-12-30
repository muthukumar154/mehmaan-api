import { z } from 'zod';
import { languageOf, type Lang } from '../language';

/** Instagram's own limits for a feed caption. */
export const CAPTION_MAX = 2_200;
export const HASHTAG_MAX = 30;

/** Instagram accepts feed photos from 4:5 (tall) to 1.91:1 (wide), 320–1440 px wide. */
export const PHOTO_RULES = {
  minRatio: 0.8,
  maxRatio: 1.91,
  minWidth: 320,
  maxWidth: 1440,
  maxBytes: 8 * 1024 * 1024,
} as const;

/** A scheduled post: at least 5 minutes ahead, at most 75 days (Instagram's own window). */
export const SCHEDULE_RULES = { minAheadMs: 5 * 60_000, maxAheadMs: 75 * 24 * 3_600_000 };

/**
 * After a temporary failure, the next try is this long after the previous one:
 * about half an hour in all before the post is marked failed.
 */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];

/** How long one run waits for Instagram to read the photo before trying later. */
export const CONTAINER_WAIT = { polls: 10, everyMs: 3_000 };

/**
 * A photo with music goes out as a Reel: a silent 9:16 video of the photo with
 * a slow zoom, and Instagram adds the song. The owner picks the length.
 */
export const REEL_SECONDS = [7, 15, 30] as const;
export type ReelSeconds = (typeof REEL_SECONDS)[number];
export const REEL_SIZE = { width: 1080, height: 1920, fps: 30 } as const;
/** A Reel's photo may be as tall as 9:16 (the video's own shape). */
export const REEL_MIN_RATIO = 9 / 16;
/** Instagram takes longer to read a video than a photo. */
export const REEL_CONTAINER_WAIT = { polls: 40, everyMs: 5_000 };

/** Null when the song is long enough for the chosen length. */
export function reelProblem(seconds: number, trackMs: number): string | null {
  if (!REEL_SECONDS.includes(seconds as ReelSeconds)) return 'Pick 7, 15 or 30 seconds.';
  if (trackMs > 0 && trackMs < seconds * 1_000) {
    return `This song is only ${Math.floor(trackMs / 1_000)} seconds long. Pick a shorter length.`;
  }
  return null;
}

export const hashtagsOf = (text: string): string[] => text.match(/#[\p{L}\p{N}_]+/gu) ?? [];

/** Null when Instagram will take it. */
export function captionProblem(caption: string): string | null {
  if (!caption.trim()) return 'Write a caption.';
  if (caption.length > CAPTION_MAX) {
    return `Instagram captions can be at most ${CAPTION_MAX.toLocaleString('en-IN')} characters.`;
  }
  if (hashtagsOf(caption).length > HASHTAG_MAX) {
    return `Instagram allows at most ${HASHTAG_MAX} hashtags.`;
  }
  return null;
}

/** A JPEG's pixel size, read from its frame header. Null when it isn't a readable JPEG. */
export function jpegSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    // Fill bytes and markers without a length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    if (marker === 0xda || length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/** Null when the cropped photo is one Instagram takes. */
export function photoProblem(bytes: Buffer, forReel = false): string | null {
  const size = jpegSize(bytes);
  if (!size) return 'The photo must be a JPEG. Crop it again.';
  if (bytes.length > PHOTO_RULES.maxBytes) return 'The photo can be at most 8 MB.';
  const ratio = size.width / size.height;
  const minRatio = forReel ? REEL_MIN_RATIO : PHOTO_RULES.minRatio;
  if (ratio < minRatio - 0.005 || ratio > PHOTO_RULES.maxRatio + 0.005) {
    return forReel
      ? 'A Reel needs a shape between 9:16 (tall) and 1.91:1 (wide). Crop it again.'
      : 'Instagram needs a shape between 4:5 (tall) and 1.91:1 (wide). Crop it again.';
  }
  if (size.width < PHOTO_RULES.minWidth) {
    return `The photo is too small for Instagram (at least ${PHOTO_RULES.minWidth} pixels wide).`;
  }
  if (size.width > PHOTO_RULES.maxWidth) {
    return `The photo is too big for Instagram (at most ${PHOTO_RULES.maxWidth} pixels wide).`;
  }
  return null;
}

/** Null when the time is allowed. `now` is passed for tests. */
export function scheduleProblem(at: Date, now = new Date()): string | null {
  const ahead = at.getTime() - now.getTime();
  if (ahead < SCHEDULE_RULES.minAheadMs) return 'Pick a time at least 5 minutes from now.';
  if (ahead > SCHEDULE_RULES.maxAheadMs) return 'Pick a time within the next 75 days.';
  return null;
}

/**
 * The language the shop's customers mostly write in, from their recent
 * messages: Hinglish or Tanglish when at least a quarter of the messages that
 * show a language are in it, otherwise English.
 */
export function shopLanguage(texts: string[]): Lang {
  const langs = texts.map(languageOf).filter((lang): lang is Lang => lang !== null);
  if (!langs.length) return 'en';
  const share = (lang: Lang) => langs.filter((item) => item === lang).length / langs.length;
  const hinglish = share('hinglish');
  const tanglish = share('tanglish');
  if (Math.max(hinglish, tanglish) < 0.25) return 'en';
  return tanglish > hinglish ? 'tanglish' : 'hinglish';
}

export interface CaptionProduct {
  code: string;
  name: string;
  description: string | null;
  /** Paise. */
  price: number;
  offerPrice: number | null;
  sizes: string[];
  colours: string[];
  typeLabel: string;
}

const LANG_RULE: Record<Lang, string> = {
  en: 'Write in simple Indian English.',
  hinglish:
    'Write in Hinglish: Hindi in Latin letters mixed with English, the way Indian shoppers text. No Devanagari.',
  tanglish:
    'Write in Tanglish: Tamil in Latin letters mixed with English, the way Tamil shoppers text. No Tamil script.',
};

export function captionPrompt(lang: Lang): string {
  return [
    "You write Instagram captions for a small Indian clothing shop's product posts.",
    LANG_RULE[lang],
    'Return JSON: {"caption": string, "hashtags": string[]}.',
    'caption: 2 to 5 short lines. Open with a hook about the product, then the sizes and colours. Use at most 3 emojis.',
    'Never mention a price, an offer price or a discount: customers ask for it in a DM.',
    'Only use facts given. Never invent fabric, delivery times or stock.',
    'Do not write hashtags or the product code in caption; they are added after it.',
    'hashtags: 5 to 10 relevant ones, lower case, without spaces, each starting with #.',
  ].join('\n');
}

/** For a photo post with no product: the caption comes from the photo alone. */
export function photoCaptionPrompt(lang: Lang): string {
  return [
    "You write Instagram captions for a small Indian clothing shop's posts.",
    LANG_RULE[lang],
    'You get one photo the shop will post: a product, an offer, new arrivals or a greeting.',
    'Return JSON: {"caption": string, "hashtags": string[]}.',
    'caption: 2 to 4 short lines about what the photo shows, inviting people to message the shop. Use at most 3 emojis.',
    'You may use words printed in the photo (a date, "new arrivals"), but never a price, an amount in rupees or a discount, even if the photo shows one.',
    'Never invent product codes, fabric, delivery times or stock.',
    'Do not write hashtags in caption; they are added after it.',
    'hashtags: 5 to 10 relevant ones, lower case, without spaces, each starting with #.',
  ].join('\n');
}

/**
 * For a real-estate listing's post. Unlike a shop's, the price may be shown:
 * it comes from the listing itself, and buyers expect it in property posts.
 */
export function listingCaptionPrompt(lang: Lang): string {
  return [
    "You write Instagram captions for an Indian real-estate business's property posts.",
    LANG_RULE[lang],
    'Return JSON: {"caption": string, "hashtags": string[]}.',
    'caption: 3 to 6 short lines. Open with a hook (the kind of home and the area), then the size, the price or rent exactly as given, and two or three highlights. Use at most 4 emojis.',
    'Only use facts given. Never invent a price, an area, amenities, approvals or nearby places.',
    'Never mention the property owner, and do not write the map link or the full street address; the locality and city are enough.',
    'Do not write hashtags or the listing code in caption; they are added after it.',
    'hashtags: 5 to 10 relevant ones (the city, the locality, the kind of property), lower case, without spaces, each starting with #.',
  ].join('\n');
}

export const captionAnswerSchema = z.object({
  caption: z.string().min(1).max(1_500),
  hashtags: z.array(z.string().max(60)).max(20),
});

/**
 * A line that tells a price: ₹, Rs, INR, "price", "MRP", "% off". Captions
 * never show one (the owner's rule: customers ask in a DM). Exported for tests.
 */
export const PRICE_LINE =
  /₹|\brs\.?\s*\d|\binr\b|\bprice\b|\bmrp\b|\d+\s*%\s*off\b|\brate\b|\bvilai\b|\bdaam\b|\bkeemat\b/i;

/** The caption text without any line that tells a price. */
export function withoutPrices(text: string): string {
  return text
    .split('\n')
    .filter((line) => !PRICE_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The facts the model gets, one per line. No price: captions never show one. */
export function captionFacts(product: CaptionProduct): string {
  return [
    `Product: ${product.name} (${product.typeLabel})`,
    product.sizes.length ? `Sizes: ${product.sizes.join(', ')}` : null,
    product.colours.length ? `Colours: ${product.colours.join(', ')}` : null,
    product.description ? `Description: ${product.description}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

const DETAILS_LINE: Record<Lang, (code: string) => string> = {
  en: (code) => `DM "${code}" for details and a site visit 📩`,
  hinglish: (code) => `Details aur site visit ke liye DM karein "${code}" 📩`,
  tanglish: (code) => `Details-um site visit-um ku DM pannunga "${code}" 📩`,
};

const DM_LINE: Record<Lang, (code: string) => string> = {
  en: (code) => `DM "${code}" to order 📩`,
  hinglish: (code) => `Order ke liye DM karein "${code}" 📩`,
  tanglish: (code) => `Order panna DM pannunga "${code}" 📩`,
};

/**
 * The final caption: the model's text, the "DM <code> to order" line our DM
 * assistant understands, then the shop's own hashtags and the model's, with no
 * repeats, within Instagram's limits.
 */
export function finishCaption(input: {
  text: string;
  /** Null for a photo post with no product: no "DM … to order" line. */
  code: string | null;
  lang: Lang;
  shopHashtags: string[];
  suggested: string[];
  /** A real-estate listing: the price stays, and the DM line asks for details. */
  listing?: boolean;
}): string {
  const clean = (tag: string) => {
    // A phrase with spaces is not one hashtag; it is dropped, not glued together.
    const word = tag.trim().replace(/^#+/, '');
    return /^[\p{L}\p{N}_]+$/u.test(word) ? `#${word}` : null;
  };
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of [...input.shopHashtags, ...input.suggested]) {
    const cleaned = clean(tag);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    tags.push(cleaned);
  }
  // Hashtags the model slipped into the text count towards the limit too.
  // The owner's rule: no prices in captions, even if the model wrote one.
  const body = input.listing ? input.text.trim() : withoutPrices(input.text);
  const room = Math.max(0, HASHTAG_MAX - hashtagsOf(body).length);
  const line = input.listing ? DETAILS_LINE : DM_LINE;
  const head = input.code ? `${body}\n\n${line[input.lang](input.code)}` : body;
  let caption = head;
  for (const tag of tags.slice(0, room)) {
    const next = caption === head ? `${caption}\n\n${tag}` : `${caption} ${tag}`;
    if (next.length > CAPTION_MAX) break;
    caption = next;
  }
  return caption.slice(0, CAPTION_MAX);
}
