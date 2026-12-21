import { codeKeyOf, codeProblem, normaliseSize } from '../products/product-types';

/**
 * What a shop's Instagram caption says about the product, read by rules.
 * Nothing is guessed: a price or size that is not clear is left out with a
 * note, and the owner fills it in. Pure.
 *
 *   "New arrival 😍 Pure cotton kurti | MRP ₹1999 offer ₹1499 | Sizes S M L XL"
 */

export interface CaptionFacts {
  /** As written ("KUR-108", or "108" after "code"). */
  code: string | null;
  /** Paise. The regular price; the offer is separate. */
  price: number | null;
  offerPrice: number | null;
  sizes: string[];
  fabric: string | null;
  colours: string[];
  /** Why something was left out, for the owner. */
  notes: string[];
}

const MAX_PRICE = 100_000_000;
const LETTER_SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL'];

// ── Prices ────────────────────────────────────────────────────────────

const AMOUNT = String.raw`(\d{1,2},\d{2},\d{3}|\d{1,3}(?:,\d{3})+|\d{2,7})(?:\.\d{1,2})?`;
const RUPEE = String.raw`(?:₹|\brs\.?|\binr\b|\brupees?\b)`;
/** A number marked as money, with what is written just before it. */
const MONEY = new RegExp(
  String.raw`(?:${RUPEE}\s*[:.\-]?\s*${AMOUNT}|${AMOUNT}\s*(?:\/-|${RUPEE}))`,
  'gi',
);
const REGULAR_WORD = /\b(?:mrp|actual|original|orginal|regular|was|old)\b/i;
const OFFER_WORD =
  /\b(?:offer|sale|now|special|deal|discount(?:ed)?|festive|launch|today|just|only|intro(?:ductory)?)\b|@/i;
/** Money that is not the product's price. */
const OTHER_MONEY =
  /\b(?:ship(?:ping)?|deliver(?:y|ies)|courier|cod|extra|above|over|below|under|upto|up to|min(?:imum)?|order(?:s)? of|charges?|per (?:metre|meter|mtr)|emi)\b/i;
/** A bare number after a price word: "Price 1450", "@1450". */
const LABELLED = new RegExp(
  String.raw`(?:\b(?:price|prize|rate|cost|vilai|vela|daam|dam|kimat|keemat|mrp|offer(?: price)?|sale price)\b\s*(?:is|-|:|=)?\s*|@\s*)${AMOUNT}(?![\d%])`,
  'gi',
);
const STRUCK = /~~?\s*(?:₹|rs\.?)?\s*(\d[\d,]{1,9})\s*~~?/gi;

interface Money {
  paise: number;
  /** "regular" for MRP, "offer" for a sale price, null when not said. */
  kind: 'regular' | 'offer' | null;
  index: number;
}

function paiseOf(text: string): number | null {
  const value = Math.round(Number(text.replace(/,/g, '')) * 100);
  return value >= 100 && value <= MAX_PRICE ? value : null;
}

/** The words just before a price on its own line, so "Shipping 80" stays out. */
function before(text: string, index: number): string {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const segmentStart = Math.max(
    lineStart,
    ...['|', '•', '·', ';', '✅', '✨', '👉', '➡'].map(
      (mark) => text.lastIndexOf(mark, index - 1) + 1,
    ),
  );
  const lead = text.slice(Math.max(segmentStart, index - 40), index);
  // Only the words since the previous number: "MRP ₹1999 Offer ₹1499".
  return lead.replace(/^[\s\S]*\d/, '');
}

/** The rest of a price's line, so "999 above free shipping" stays out. */
function after(text: string, end: number): string {
  const lineEnd = text.indexOf('\n', end);
  const rest = text.slice(end, Math.min(lineEnd < 0 ? text.length : lineEnd, end + 24));
  // Only to the end of the phrase: "₹2450 only. Shipping ₹80" keeps ₹2450.
  return rest.split(/[.!|•,;]|₹|\brs\b/i)[0];
}

function findMoney(text: string): Money[] {
  const found = new Map<number, Money>();
  const add = (index: number, length: number, amount: string, kind: Money['kind']) => {
    const lead = before(text, index);
    if (OTHER_MONEY.test(lead) || OTHER_MONEY.test(after(text, index + length))) return;
    const paise = paiseOf(amount);
    if (paise === null || [...found.keys()].some((at) => Math.abs(at - index) < 3)) return;
    found.set(index, {
      paise,
      index,
      kind:
        kind ??
        (REGULAR_WORD.test(lead)
          ? 'regular'
          : OFFER_WORD.test(lead + ' ' + after(text, index + length))
            ? 'offer'
            : null),
    });
  };
  for (const match of text.matchAll(STRUCK)) {
    add(match.index ?? 0, match[0].length, match[1], 'regular');
  }
  for (const match of text.matchAll(MONEY)) {
    add(match.index ?? 0, match[0].length, match[1] ?? match[2], null);
  }
  for (const match of text.matchAll(LABELLED)) {
    const head = match[0].toLowerCase();
    add(
      match.index ?? 0,
      match[0].length,
      match[1],
      /mrp/.test(head) ? 'regular' : /offer|sale/.test(head) ? 'offer' : null,
    );
  }
  return [...found.values()].sort((a, b) => a.index - b.index);
}

/**
 * One amount is the price. Two are a regular price and an offer when the
 * caption says which, or when the higher one comes first ("₹1999 ₹1499").
 * Anything else is left for the owner.
 */
function readPrices(text: string, notes: string[]): Pick<CaptionFacts, 'price' | 'offerPrice'> {
  const money = findMoney(text);
  const amounts = [...new Set(money.map((item) => item.paise))];
  if (!amounts.length) return { price: null, offerPrice: null };
  if (amounts.length === 1) return { price: amounts[0], offerPrice: null };

  const tagged = (kind: Money['kind']) => [
    ...new Set(money.filter((item) => item.kind === kind).map((item) => item.paise)),
  ];
  const regular = tagged('regular');
  const offer = tagged('offer').filter((amount) => !regular.includes(amount));
  let pair: [number, number] | null = null;
  if (amounts.length === 2) {
    const [first, second] = amounts;
    if (regular.length === 1) pair = [regular[0], amounts.find((a) => a !== regular[0]) as number];
    else if (offer.length === 1) pair = [amounts.find((a) => a !== offer[0]) as number, offer[0]];
    else if (!regular.length && first > second && !/\p{L}/u.test(between(text, money)))
      pair = [first, second];
  }
  // An offer below a fifth of the price is a misread, not a sale.
  if (pair && pair[1] < pair[0] && pair[1] * 5 >= pair[0])
    return { price: pair[0], offerPrice: pair[1] };
  notes.push('The caption has several prices. Type the price.');
  return { price: null, offerPrice: null };
}

/** The words between the first two prices: "Kurti ₹899 Dupatta ₹450" has some. */
function between(text: string, money: Money[]): string {
  const [first, second] = money;
  const firstEnd = text.slice(first.index).search(/\d\D/) + first.index + 1;
  return text.slice(firstEnd, second.index).replace(/\b(?:rs|inr)\b|\/-/gi, '');
}

// ── Sizes ─────────────────────────────────────────────────────────────

const SIZE_LINE =
  /\b(?:sizes?|saiz|size available|available sizes?)\b\s*(?:available|avl|:|-|=|–|is|are|in)*\s*(.+)/i;
const FREE_SIZE = /\b(?:free ?size|freesize|one ?size)\b/i;
const SIZE_TOKEN = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|XXXXL|[2-5]XL|\d{2})$/i;

function letterRange(from: string, to: string): string[] | null {
  const start = LETTER_SIZES.indexOf(normaliseSize(from));
  const end = LETTER_SIZES.indexOf(normaliseSize(to));
  return start >= 0 && end > start ? LETTER_SIZES.slice(start, end + 1) : null;
}

function numberRange(from: string, to: string): string[] | null {
  const start = Number(from);
  const end = Number(to);
  // Even chest and waist sizes: 28-36, 38-44.
  if (start % 2 || end % 2 || end <= start || end - start > 16 || start < 20 || end > 60) {
    return null;
  }
  const sizes: string[] = [];
  for (let size = start; size <= end; size += 2) sizes.push(String(size));
  return sizes;
}

/** The sizes in a stretch of text that is known to be about sizes. */
function sizesIn(text: string): string[] | null {
  const clean = text
    .replace(/\(.*?\)/g, ' ')
    .replace(/\b(?:and|&|n|till|upto|up to)\b/gi, ' ')
    .replace(/[,/|+]/g, ' ')
    .replace(/[–—]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+to\s+/gi, '-')
    .trim();
  const sizes: string[] = [];
  for (const word of clean.split(/\s+/)) {
    const range = /^([a-z0-9]{1,5})-([a-z0-9]{1,5})$/i.exec(word);
    if (range) {
      const expanded = letterRange(range[1], range[2]) ?? numberRange(range[1], range[2]);
      if (!expanded) return null;
      sizes.push(...expanded);
    } else if (SIZE_TOKEN.test(word)) {
      sizes.push(normaliseSize(word));
    } else if (sizes.length) {
      break; // "S M L XL only", "S M L XL available"
    } else if (!/^(?:available|avl|in|all|from)$/i.test(word)) {
      return null;
    }
  }
  return sizes.length ? [...new Set(sizes)] : null;
}

function readSizes(text: string, notes: string[]): string[] {
  if (FREE_SIZE.test(text)) return ['Free size'];
  for (const line of text.split('\n')) {
    for (const part of line.split(/[|•·]/)) {
      const labelled = SIZE_LINE.exec(part);
      if (!labelled) continue;
      if (
        /\b(?:chart|guide|bust|chest|waist|hip|length)\b/i.test(part.slice(0, labelled.index + 12))
      ) {
        continue;
      }
      const sizes = sizesIn(labelled[1]);
      if (sizes) return sizes;
      notes.push('The sizes in the caption are not clear. Add them.');
      return [];
    }
  }
  // "S M L XL" on its own, with no label: at least three in a row.
  for (const line of text.split('\n')) {
    const words = line.trim().replace(/[,/|]/g, ' ').split(/\s+/);
    if (words.length >= 3 && words.every((word) => LETTER_SIZES.includes(normaliseSize(word)))) {
      return words.map(normaliseSize);
    }
  }
  return [];
}

// ── Fabric, colours, code ─────────────────────────────────────────────

const FABRICS = [
  'cotton',
  'mul cotton',
  'mulmul',
  'rayon',
  'viscose',
  'georgette',
  'chiffon',
  'silk',
  'art silk',
  'semi silk',
  'soft silk',
  'raw silk',
  'tussar',
  'linen',
  'crepe',
  'organza',
  'net',
  'velvet',
  'chanderi',
  'muslin',
  'satin',
  'polyester',
  'khadi',
  'denim',
  'modal',
  'lycra',
  'tissue',
  'jacquard',
  'brocade',
  'kota',
  'cambric',
];
const FABRIC_LABEL =
  /\b(?:fabric|material|meterial|cloth|kapda)\b\s*(?:is|:|-|–|=)?\s*([^\n|•·,.!]+)/i;
const FABRIC_WORD = new RegExp(
  String.raw`\b(?:(?:pure|soft|premium|fine|heavy|pure soft|kanjivaram|kanchipuram|banarasi|mysore|maheshwari|jaipuri|south)\s+)*(?:${FABRICS.sort((a, b) => b.length - a.length).join('|')})\b`,
  'gi',
);

function title(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    .trim();
}

function readFabric(text: string): string | null {
  const labelled = FABRIC_LABEL.exec(text);
  if (labelled) {
    const value = labelled[1].replace(/[^\p{L}\p{N}\s&+-]/gu, '').trim();
    if (value.length >= 3 && value.length <= 40) return title(value);
  }
  const words = [
    ...new Set([...text.matchAll(FABRIC_WORD)].map((match) => match[0].toLowerCase())),
  ];
  // "Cotton kurti with silk dupatta": two fabrics, so neither is the product's.
  return words.length === 1 ? title(words[0]) : null;
}

const COLOUR_LINE =
  /\b(?:colou?rs?|shades?|kalar)\b\s*(?:available|avl|options?)?\s*(?:in|is|are|:|-|–|=)?\s*([^\n|•·]+)/i;

function readColours(text: string): string[] {
  const labelled = COLOUR_LINE.exec(text);
  if (!labelled) return [];
  const colours = labelled[1]
    .replace(/\(.*?\)/g, ' ')
    .split(/\s*(?:,|\/|&|\band\b|\+)\s*/i)
    .map((part) => part.replace(/[^\p{L}\s-]/gu, '').trim())
    .filter((part) => part.length >= 3 && part.length <= 30 && part.split(/\s+/).length <= 3);
  // "3 colours available" says how many, not which.
  if (
    !colours.length ||
    colours.some((part) => /\b(?:available|more|other|many|dm)\b/i.test(part))
  ) {
    return [];
  }
  return [...new Set(colours.map(title))];
}

const CODE_LABEL =
  /\b(?:code|product code|item code|style code|design no\.?|design|art no\.?)\s*(?:no\.?|number|#)?\s*[:=#-]?\s*([a-z]{0,6}[\s-]?\d{2,6}[a-z]?)\b/i;
const CODE_ALONE = /(?:^|[\s(#])([A-Z]{2,6}-?\d{2,5})(?=$|[\s),.!])/m;

function readCode(text: string): string | null {
  const labelled = CODE_LABEL.exec(text);
  if (labelled) {
    const code = labelled[1].trim().toUpperCase().replace(/\s+/, '-');
    if (/^\d+$/.test(code) || !codeProblem(code)) return code;
  }
  const alone = CODE_ALONE.exec(text);
  if (alone && !codeProblem(alone[1])) return alone[1];
  return null;
}

export function readCaption(caption: string | null | undefined): CaptionFacts {
  const text = (caption ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ');
  const notes: string[] = [];
  const facts: CaptionFacts = {
    code: readCode(text),
    ...readPrices(text, notes),
    sizes: readSizes(text, notes),
    fabric: readFabric(text),
    colours: readColours(text),
    notes,
  };
  if (facts.code && codeKeyOf(facts.code).length < 2) facts.code = null;
  return facts;
}
