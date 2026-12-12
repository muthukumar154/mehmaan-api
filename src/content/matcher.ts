/**
 * Deterministic catalogue matching: "show me your restaurants" → the
 * Restaurants category, "tell me about Neem" → that item, anything else → null
 * so the agents answer from the knowledge base.
 *
 * Ported from the rules InnKraft runs in production. The guiding idea is that
 * a wrong card is worse than no card: every guard below exists to send an
 * unclear message to the agents instead of guessing. Pure, so the rules can be
 * evaluated without a database or a model.
 */

export interface MatchCategory {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
}

export interface MatchItem {
  id: string;
  categoryId: string;
  title: string;
  shortDescription: string;
  details: string;
}

export interface Catalogue<
  C extends MatchCategory = MatchCategory,
  I extends MatchItem = MatchItem,
> {
  /** Enabled categories only, in display order. */
  categories: C[];
  /** Enabled items only, in display order. */
  items: I[];
}

export type ContentMatch<C extends MatchCategory = MatchCategory, I extends MatchItem = MatchItem> =
  | { kind: 'category'; category: C; items: I[]; wants: MediaWants }
  | { kind: 'item'; category: C; item: I; wants: MediaWants };

export interface MediaWants {
  /** The guest asked for a menu, brochure or PDF. */
  document: boolean;
  /** The guest asked for photos. */
  photos: boolean;
}

const MIN_SCORE = 3;
const WEIGHT = { category: 3, title: 6, short: 3 } as const;

/** Words that carry no catalogue meaning, in English and common Hinglish. */
const STOP_WORDS = new Set(
  (
    'the and for with are was were has have had you your yours our ours their there here this that these those ' +
    'what which who whom whose when where why how can could would should will shall may might must does did doing ' +
    'about any some all more most other such only own same than too very just also from into onto over under again ' +
    'please pls plz thanks thank kindly need want like know tell show list give share send see let get got ' +
    'options option available availability offer offers provide provides hotel property place details detail info ' +
    'information much many one two each every something anything nothing them they its it him her she his hers ' +
    'type types kind kinds sort sorts good best nice great well okay yes yeah not but now then today ' +
    'hai hain kya aap apka apke apki aapka aapke aapki mujhe muje hume humein batao bataiye bata dikhao dikhaiye ' +
    'kaun kaunsa kaunse konsa konse kon wala wali wale ke ka ki ko mein main bhi aur ya nahi nahin hota hoti kar karo ' +
    'kitna kitne kitni price prices cost costs rate rates tariff charge charges fee fees rupees'
  ).split(/\s+/),
);

/** Media request words: removed from matching, remembered as a wish. */
const DOCUMENT_WORDS = new Set(['menu', 'menus', 'brochure', 'brochures', 'pdf', 'card']);
const PHOTO_WORDS = new Set([
  'photo',
  'photos',
  'picture',
  'pictures',
  'pic',
  'pics',
  'image',
  'images',
  'gallery',
  'tasveer',
  'photu',
]);

const PRICE_QUESTION =
  /\b(price|prices|cost|costs|rate|rates|tariff|charges?|fees?|how much|kitna|kitne|kitni)\b/i;
const PRICE_IN_TEXT = /(₹|\brs\.?\s?\d|\binr\b|\$\s?\d|\d[\d,]*\s?(?:\/-|rupees|per\s))/i;

export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC');
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const word of words) {
    // Two-letter acronyms ("AC", "TV") are meaningful; other short words are not.
    if (word.length === 2 && word === word.toUpperCase() && /\p{Lu}/u.test(word)) {
      tokens.push(word.toLowerCase());
      continue;
    }
    if (word.length < 3) continue;
    tokens.push(word.toLowerCase());
  }
  return tokens;
}

function contentTokens(text: string): string[] {
  return [...new Set(tokenize(text).filter((token) => !STOP_WORDS.has(token)))];
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('es') && /(ch|sh|x|ss)es$/.test(word))
    return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Equal, singular/plural, or one typo apart for words of five letters or more. */
export function wordsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const sa = stem(a);
  const sb = stem(b);
  if (sa === sb) return true;
  if (Math.min(sa.length, sb.length) < 5) return false;
  return withinOneEdit(sa, sb);
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function hits(token: string, words: string[]): boolean {
  return words.some((word) => wordsMatch(token, word));
}

function questionCount(text: string): number {
  return (text.match(/\?/g) ?? []).length;
}

export function mediaWants(text: string): MediaWants {
  const words = tokenize(text);
  return {
    document: words.some((word) => DOCUMENT_WORDS.has(word)),
    photos: words.some((word) => PHOTO_WORDS.has(word)),
  };
}

export function matchContent<C extends MatchCategory, I extends MatchItem>(
  message: string,
  catalogue: Catalogue<C, I>,
): ContentMatch<C, I> | null {
  const text = message.trim();
  if (!text || text.length > 300) return null;

  // Two questions in one message need a composed answer, not a card.
  if (questionCount(text) >= 2) return null;

  const wants = mediaWants(text);
  const tokens = contentTokens(text).filter(
    (token) => !DOCUMENT_WORDS.has(token) && !PHOTO_WORDS.has(token),
  );
  if (!tokens.length) return null;

  const itemsByCategory = new Map<string, I[]>();
  for (const item of catalogue.items) {
    const list = itemsByCategory.get(item.categoryId) ?? [];
    list.push(item);
    itemsByCategory.set(item.categoryId, list);
  }
  const categories = catalogue.categories.filter((category) => itemsByCategory.has(category.id));
  if (!categories.length) return null;

  const priceQuestion = PRICE_QUESTION.test(text);

  // ── Category browse: every content word names the category.
  const browse = categories.filter((category) => {
    const nameWords = contentTokens(category.name);
    return nameWords.length > 0 && tokens.every((token) => hits(token, nameWords));
  });
  if (browse.length === 1) {
    const category = browse[0];
    const items = itemsByCategory.get(category.id) ?? [];
    if (priceQuestion && !items.some((item) => PRICE_IN_TEXT.test(itemText(item)))) return null;
    return { kind: 'category', category, items, wants };
  }
  if (browse.length > 1) return null;

  // ── Item: score every item, then check the winner survives every guard.
  const scored = categories.flatMap((category) => {
    const categoryWords = contentTokens(`${category.name} ${category.description ?? ''}`);
    const siblings = itemsByCategory.get(category.id) ?? [];
    return siblings.map((item) => {
      const titleWords = contentTokens(item.title);
      const shortWords = contentTokens(item.shortDescription);
      let score = 0;
      const covered = new Set<string>();
      const titleHits: string[] = [];
      for (const token of tokens) {
        if (hits(token, categoryWords)) {
          score += WEIGHT.category;
          covered.add(token);
        }
        if (hits(token, titleWords)) {
          score += WEIGHT.title;
          covered.add(token);
          titleHits.push(token);
        }
        if (hits(token, shortWords)) {
          score += WEIGHT.short;
          covered.add(token);
        }
      }
      return { category, item, score, covered, titleHits, titleWords, siblings };
    });
  });

  const ranked = scored
    .filter((entry) => entry.score >= MIN_SCORE && entry.titleHits.length > 0)
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return null;
  if (ranked[1] && ranked[1].score === best.score) return null;

  // The title word that matched must tell this item apart from its siblings:
  // "Neem Restaurant" vs "Tulsi Restaurant" is decided by Neem, not Restaurant.
  const discriminating = best.titleHits.some(
    (token) =>
      !best.siblings.some(
        (sibling) => sibling.id !== best.item.id && hits(token, contentTokens(sibling.title)),
      ),
  );
  if (!discriminating) return null;

  // Most of what the guest said must be about this item, or they named it:
  // every title word that sets it apart ("Neem" in "Neem Restaurant", all of
  // "Free Hand Climbing") appears in the message.
  const categoryWords = contentTokens(best.category.name);
  const distinctive = best.titleWords.filter(
    (word) =>
      !hits(word, categoryWords) &&
      !best.siblings.some(
        (sibling) => sibling.id !== best.item.id && hits(word, contentTokens(sibling.title)),
      ),
  );
  const namedItem =
    distinctive.length > 0 &&
    distinctive.every((word) => tokens.some((token) => wordsMatch(token, word)));
  if (!namedItem && best.covered.size * 2 <= tokens.length) return null;

  // Every remaining word must appear somewhere in the item's own text:
  // "Is the spa open on Sunday?" only returns the spa when it mentions Sunday.
  const ownWords = contentTokens(itemText(best.item));
  const leftover = tokens.filter((token) => !best.covered.has(token));
  if (!leftover.every((token) => hits(token, ownWords))) return null;

  if (priceQuestion && !PRICE_IN_TEXT.test(itemText(best.item))) return null;

  return { kind: 'item', category: best.category, item: best.item, wants };
}

function itemText(item: MatchItem): string {
  return `${item.title} ${item.shortDescription} ${item.details}`;
}
