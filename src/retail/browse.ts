import type { Meaning } from './product-search';
import { phrase } from './product-match';
import { codeKeyOf, isAvailable } from './products/product-types';
import { readAttributes, type CatalogueProduct } from './products/products.service';
import { inColour } from './replies';
import { isKnownWord, isProductNoun, understand, type Understood } from './understand';

/**
 * "Show me red kurtis", "cotton shirt under 1000", "something for a wedding":
 * finding the products a customer describes without naming one. Only
 * products in stock are offered. Pure.
 *
 * Type, who it is for, size and budget are never relaxed: when nothing fits
 * one of them, `missing` says which, and nothing is shown. Words, occasion and
 * colour only rank, colour giving way first: the customer is told when
 * nothing fits them all.
 */

/** Why nothing is shown. `what` is the kind asked for ("kurtis"), null for the whole shop. */
export type Missing =
  | { rule: 'type'; what: string; soldOut: boolean }
  | { rule: 'wearer'; what: string | null; wearer: string }
  | {
      rule: 'size';
      what: string | null;
      size: string;
      colour: string | null;
      /** Sizes in stock, of that kind. */
      sizes: string[];
      /** The one product made in that size, when none is left. */
      soldOut: CatalogueProduct | null;
    }
  /** `budget` in rupees, `from` in paise. */
  | { rule: 'budget'; what: string | null; budget: number; from: number };

export interface Found {
  /** Best first. */
  items: CatalogueProduct[];
  /** False when nothing is like that and these are only close. */
  exact: boolean;
  /** Just what was asked for, but none left in that colour or size. Also first in `items`. */
  soldOut: CatalogueProduct | null;
  /** Some of these have no colours written down, so the one asked for may exist. */
  unsure: boolean;
  colour: string | null;
  size: string | null;
  /** What this was found with: pass it on with the next message. */
  search: string;
  /** Set when nothing is shown. */
  missing: Missing | null;
  /** Described in words that a search by meaning can rank better. */
  open: boolean;
}

/** Other names for the same thing, after `root`. */
const SAME: Record<string, string> = {
  sari: 'saree',
  lehnga: 'lehenga',
  vesti: 'veshti',
  dhoti: 'veshti',
  mundu: 'veshti',
  jewelry: 'jewellery',
  jhumka: 'earring',
  valayal: 'bangle',
  kolusu: 'anklet',
  pajama: 'pyjama',
  nightdress: 'nighty',
  nightie: 'nighty',
  chappal: 'slipper',
  shoe: 'footwear',
};

/** Who it is for: a group of types, or one type. */
const WEARERS: Record<string, string> = {
  men: 'Men',
  mens: 'Men',
  gents: 'Men',
  women: 'Women',
  womens: 'Women',
  ladies: 'Women',
  kids: 'Kids',
  children: 'Kids',
  girls: 'girls',
  boys: 'boys',
};

/** In product details, but they describe nothing a customer searches for. */
const EMPTY = new Set('all over out two three six included not only with and length'.split(' '));

/** Shopping for someone else: who wears it. */
const RELATIONS: Record<string, string> = {
  mom: 'Women',
  mother: 'Women',
  amma: 'Women',
  wife: 'Women',
  husband: 'Men',
  dad: 'Men',
  father: 'Men',
  appa: 'Men',
};

/** Shopping without naming a product. */
const SHOPPING =
  / (show|dikhao|dikhaiye|kaattunga|kattunga|kaatunga|want|need|looking|chahiye|venum|vendum|wear|latest|arrivals) /;
/** The same, clear enough to mean other products while one is open. */
const BROWSING =
  / (suggest\w*|recommend\w*|gifts?|present|something|anything|options|collection|kuch|edhavadhu|ethavathu|outfits?) /;

/** Always plural, so "jeans price?" may still be about one pair. */
const PAIRED = new Set(
  'jean legging pant trouser palazzo churidar heel shoe sandal slipper jutti earring jhumka bangle'.split(
    ' ',
  ),
);
/** Said of any garment: "dress evlo?" can be about the kurti just shown. */
const LOOSE = new Set(['dress', 'top', 'suit']);

/** Kept under "Bag", but shown after the real bags when a bag is asked for. */
const HARDLY = new Set(['wallet']);

const THIS_ONE = / (this|it|its|these|same|idhu|ithu|idhula|yeh|ye|iska|iski|iske|isme) /;
const OTHERS =
  / (other|others|another|more|different|similar|vera|show|dikhao|dikhaiye|kaattunga|kattunga|kaatunga) /;
const PICTURE = / (photo|photos|pic|pics|picture|pictures|image|images) /;

const normal = (text: string) =>
  phrase(text)
    .replace(/ t shirt/g, ' tshirt')
    .replace(/ co ord/g, ' coord');

/** Messages that are kept of one search, the first one included. */
const MAX_WISHES = 6;

/** The words around an amount: "under 1000", "1000 ke andar". */
const AROUND_AMOUNT = new Set(
  'under below within less than upto around budget range max maximum rs inr kam andar kulla ulla tak'.split(
    ' ',
  ),
);

/** "1000" or "₹1,000" and nothing else, as an answer to "tell me a budget". */
function bareAmount(text: string): number | null {
  const match = /^ (?:rs |inr )?(\d{3,6})(?: rs| rupees)? $/.exec(phrase(text.replace(/,/g, '')));
  return match ? Number(match[1]) : null;
}

const firstOf = <T>(values: Array<T | null>): T | null =>
  values.find((value) => value !== null) ?? null;

const wordsOf = (text: string) => normal(text).trim().split(' ').filter(Boolean);

function root(word: string): string {
  const one = word.endsWith('sses')
    ? word.slice(0, -2)
    : word.length > 3 && !word.endsWith('ss')
      ? word.replace(/s$/, '')
      : word;
  return SAME[one] ?? one;
}

const roots = (text: string) => new Set(wordsOf(text).map(root));

interface Entry {
  product: CatalogueProduct;
  /** What it is: its name, and the item or style the owner picked. */
  is: Set<string>;
  label: Set<string>;
  /** Every word the owner wrote about it. */
  all: Set<string>;
  /** In its type only because there is no better one: a wallet among bags. */
  hardly: boolean;
}

function entryOf(product: CatalogueProduct): Entry {
  const details = readAttributes(product.attributes);
  // "Kurta Set with Dupatta" is a kurta set.
  const name = normal(product.name).split(' with ')[0];
  const is = roots([name, details.item, details.style].filter(Boolean).join(' '));
  const label = roots(product.typeInfo.label);
  // "Blue Anarkali" of type "Kurti or kurta set" is a kurti too, but an
  // "Evening Gown" of type "Lehenga or gown" is no lehenga.
  const [kind = '', ...rest] = label;
  // A type with a one-word name is that thing whatever the item: a tote is a bag.
  const onlyKind = !rest.length;
  const otherKind = details.item || rest.some((word) => isProductNoun(word) && is.has(word));
  if (onlyKind || !otherKind) is.add(kind);
  const all = roots([product.name, product.description ?? '', ...Object.values(details)].join(' '));
  return {
    product,
    is,
    label,
    all: new Set([...all, ...is, ...label]),
    hardly: [...is].some((word) => HARDLY.has(word)),
  };
}

const price = (product: CatalogueProduct) => product.offerPrice ?? product.price;

const hasColours = (product: CatalogueProduct) =>
  product.variants.some((variant) => variant.colour);

/** Made in this colour and size, sold out or not. */
function variantsIn(product: CatalogueProduct, colour: string | null, size: string | null) {
  // Without colours of its own, only the name can tell.
  if (colour && !hasColours(product)) {
    if (!phrase(product.name).includes(phrase(colour))) return [];
    colour = null;
  }
  return inColour(product.variants, colour).filter(
    (variant) => !size || variant.size.toLowerCase() === size.toLowerCase(),
  );
}

/** One colour and size that can be bought, not a colour here and a size there. */
const hasVariant = (product: CatalogueProduct, colour: string | null, size: string | null) =>
  variantsIn(product, colour, size).some(isAvailable);

/**
 * Null when the message describes no product this shop has in stock, or when
 * it is about `current`, the product being discussed.
 *
 * `search` is what the last list was found with. A message that names no
 * product but a colour, size, budget or detail ("under 1000") narrows it.
 */
export function browse(
  text: string,
  catalogue: CatalogueProduct[],
  current: CatalogueProduct | null,
  search: string | null = null,
  /** From a search by meaning; without it, words alone rank. */
  meaning: Meaning | null = null,
): Found | null {
  const said = normal(text);
  const entries = catalogue.map(entryOf);

  // "Sneakers" is in no word list, but the shop has "White Casual Sneakers".
  const ends = new Set(
    catalogue.map(({ name }) => root(wordsOf(normal(name).split(' with ')[0]).at(-1) ?? '')),
  );
  const own = new Set(
    catalogue
      .filter(({ typeInfo }) => typeInfo.custom)
      .flatMap(({ typeInfo }) => [...roots(typeInfo.label)]),
  );
  const isNoun = (word: string) =>
    isProductNoun(word) ||
    (!isKnownWord(word) && word.length > 2 && (ends.has(root(word)) || own.has(root(word))));

  // Newest first: "blue" and then "red" means red.
  // "Gift for amma" after a list starts a new search; "under 1000" narrows it.
  const narrows =
    !current && search !== null && !wordsOf(text).some(isNoun) && !BROWSING.test(said);
  const texts = narrows ? [text, ...search.split('\n').reverse()] : [text];
  const tokens = texts.flatMap(wordsOf);
  const nounWords = tokens.filter(isNoun);
  const nouns = [...new Set(nounWords.map(root))];
  const plain = texts.map((line) => understand(line));
  const lines = texts.map(normal);
  const wearer =
    tokens.map((word) => WEARERS[word]).find(Boolean) ??
    tokens.map((word) => RELATIONS[word]).find(Boolean);
  // The newest message that names an occasion.
  const occasions = plain.find((line) => line.occasions.length)?.occasions ?? [];
  // "Something for a wedding", "gift for amma", "under 1000": the whole shop.
  const wholeShop =
    !nouns.length &&
    (current
      ? !THIS_ONE.test(said) && (BROWSING.test(said) || plain[0].budget !== null)
      : occasions.length > 0 ||
        wearer !== undefined ||
        plain.some((line) => line.budget !== null) ||
        lines.some((line) => BROWSING.test(line)) ||
        (SHOPPING.test(said) && !plain[0].price));
  if (!nouns.length && !wholeShop) return null;

  const nothing = (missing: Missing): Found => ({
    items: [],
    exact: false,
    soldOut: null,
    unsure: false,
    colour: null,
    size: null,
    search: remembered(narrows ? search : null, text),
    missing,
    open: false,
  });

  // "Festival ku dress venum": a dress is anything to wear, when no dress is left.
  const loose =
    !current &&
    nouns.length > 0 &&
    nouns.every((noun) => LOOSE.has(noun)) &&
    !entries.some(
      ({ is, product }) => nouns.some((noun) => is.has(noun)) && product.variants.some(isAvailable),
    );
  const what = nounWords.length && !loose ? plural(root(nounWords[0])) : null;
  let kind = entries;
  if (nouns.length && !loose) {
    const named = entries.filter(({ is }) => nouns.some((noun) => is.has(noun)));
    const full = named.filter(({ all }) => nouns.every((noun) => all.has(noun)));
    const found = [
      full,
      named,
      entries.filter(({ label }) => nouns.some((noun) => label.has(noun))),
    ].find((list) => list.length);
    if (!found) {
      // "Shirts?" in a shop of sarees deserves a plain no.
      const typed = nounWords.find((word) => isProductNoun(word) && !LOOSE.has(root(word)));
      const looking =
        plain[0].unknown.length === 0 || SHOPPING.test(said) || plain[0].price || plain[0].stock;
      if (current || narrows || !typed || !looking) return null;
      return nothing({ rule: 'type', what: plural(root(typed)), soldOut: false });
    }
    kind = found;
  }

  const forWearer = kind.filter(({ product }) => fitsWearer(product, wearer));
  if (!forWearer.length) {
    return current ? null : nothing({ rule: 'wearer', what, wearer: wearer as string });
  }
  const candidates = forWearer.filter(({ product }) => product.variants.some(isAvailable));
  if (!candidates.length) {
    return current || !what ? null : nothing({ rule: 'type', what, soldOut: true });
  }

  const variants = candidates.flatMap(({ product }) => product.variants);
  const knownSizes = [...new Set(variants.map((variant) => variant.size))];
  const knownColours = [...new Set(variants.map((variant) => variant.colour))];
  const asked = texts.map((line) => understand(line, knownSizes, [], knownColours));
  const colour = firstOf(asked.map((line) => line.colour));
  const sizeLine = asked.find((line) => line.size !== null);
  // "Small bag": a size in words is a size only for what is made in it.
  const size =
    sizeLine?.size &&
    !(
      sizeLine.sizeInWords &&
      !candidates.some(({ product }) => variantsIn(product, null, sizeLine.size).length)
    )
      ? sizeLine.size
      : null;
  const budget = firstOf(
    asked.map((line, index) => line.budget ?? (narrows ? bareAmount(texts[index]) : null)),
  );

  const vocabulary = new Set(entries.flatMap(({ all }) => [...all]));
  const described = (word: string) =>
    word.length > 2 && !EMPTY.has(word) && vocabulary.has(root(word));
  const extraOf = ({ unknown }: Understood) =>
    unknown.filter((word) => !nouns.includes(root(word)) && !WEARERS[word] && !RELATIONS[word]);
  const extra = [...new Set(asked.flatMap(extraOf))];

  if (narrows) {
    const [latest] = asked;
    const details = extraOf(latest).filter(
      (word) => latest.budget === null || !AROUND_AMOUNT.has(word),
    );
    const wish =
      latest.colour !== null ||
      latest.size !== null ||
      latest.budget !== null ||
      latest.occasions.length > 0 ||
      bareAmount(text) !== null ||
      details.length > 0 ||
      wordsOf(text).some((word) => WEARERS[word] || RELATIONS[word]);
    // "Does the blue one have pockets?" is a question, not a wish.
    if (!wish || !details.every(described)) return null;
  }

  if (current && nouns.length) {
    if (THIS_ONE.test(said)) return null;
    const plural = nounWords.some(
      (word) => word.endsWith('s') && root(word) !== word && !PAIRED.has(root(word)),
    );
    const others = plural || (OTHERS.test(said) && !PICTURE.test(said));
    const anotherKind =
      !kind.some(({ product }) => product.id === current.id) &&
      !nouns.some((noun) => LOOSE.has(noun)) &&
      extra.every(described);
    // "Silk saree under 5000" while an organza saree is open looks for others;
    // "saree price?" and "saree silk ah?" are about the open one.
    const open = kind.find(({ product }) => product.id === current.id);
    const notThisOne =
      open !== undefined &&
      ((colour !== null && hasColours(current) && !inColour(current.variants, colour).length) ||
        tokens.some(
          (word, index) =>
            nounWords.includes(tokens[index + 1]) &&
            extra.includes(word) &&
            described(word) &&
            !open.all.has(root(word)),
        ));
    if (!others && !anotherKind && !notThisOne && budget === null) return null;
  }

  // Never relaxed: the size, then the budget.
  const sized = size
    ? candidates.filter(({ product }) => hasVariant(product, null, size))
    : candidates;
  if (size && !sized.length) {
    const inColour = candidates.filter(
      ({ product }) => variantsIn(product, colour, size).length > 0,
    );
    const made = inColour.length
      ? inColour
      : candidates.filter(({ product }) => variantsIn(product, null, size).length > 0);
    return nothing({
      rule: 'size',
      what,
      size,
      colour: inColour.length ? colour : null,
      sizes: sizesOf(candidates.map(({ product }) => product)),
      soldOut: made.length === 1 ? made[0].product : null,
    });
  }
  const affordable = (list: Entry[]) =>
    budget === null ? list : list.filter(({ product }) => price(product) <= budget * 100);
  const pool = affordable(sized);
  if (budget !== null && !pool.length) {
    const from = Math.min(...sized.map(({ product }) => price(product)));
    return nothing({ rule: 'budget', what, budget, from });
  }

  // Ranked by words, then occasion, then colour: colour gives way first.
  const wishes = extra.filter(described).map(
    (word) =>
      ({ all }: Entry) =>
        all.has(root(word)),
  );
  const score = (entry: Entry) => ({
    entry,
    met: wishes.filter((wish) => wish(entry)).length,
    occasion: occasionScore(entry.product, occasions),
    colour: !colour || hasVariant(entry.product, colour, size) ? 1 : 0,
    // A saree before a "Half Saree Set", a kurti before a girl's kurti.
    main: nouns.some((noun) => entry.label.has(noun)) && !entry.hardly ? 1 : 0,
    meaning: meaning?.scores.get(entry.product.id) ?? null,
  });
  type Scored = ReturnType<typeof score>;
  const tier = (a: Scored, b: Scored) =>
    b.met - a.met || b.occasion - a.occasion || b.colour - a.colour || b.main - a.main;
  const fits = (item: Scored) =>
    item.met === wishes.length && item.occasion > 0 && item.colour === 1;

  let scored = pool.map(score);
  // Across the whole shop, only what is like the message, if anything is.
  if (!nouns.length && meaning) {
    const close = scored.filter(
      (item) => item.met > 0 || item.occasion === 2 || (item.meaning ?? -1) >= meaning.floor,
    );
    if (close.length) scored = close;
  }
  // Words decide first; among products the words cannot tell apart, meaning
  // does. Their order within a tie is only the catalogue's, so it is not mixed in.
  const ranked = [...scored].sort((a, b) => tier(a, b) || (b.meaning ?? -1) - (a.meaning ?? -1));
  const exact = ranked.filter(fits);
  // Everything fits except that this colour is gone in that size.
  const soldOut =
    !exact.length && colour
      ? (affordable(candidates)
          .map(score)
          .find(
            (item) =>
              item.met === wishes.length &&
              item.occasion > 0 &&
              !hasVariant(item.entry.product, colour, size) &&
              variantsIn(item.entry.product, colour, size).length > 0,
          )?.entry.product ?? null)
      : null;
  // The shop never wrote some colours down, so "we have none" may be untrue.
  const unsure =
    !exact.length &&
    !soldOut &&
    colour !== null &&
    candidates.some(({ product }) => !hasColours(product));
  if (unsure && !narrows) return null;
  const items = (exact.length ? exact : ranked).map(({ entry }) => entry.product);
  return {
    items: soldOut ? [soldOut, ...items.filter((product) => product !== soldOut)] : items,
    exact: exact.length > 0,
    soldOut,
    unsure,
    colour,
    size,
    search: remembered(narrows ? search : null, text),
    missing: null,
    open: !nouns.length || extra.length > 0 || occasions.length > 0,
  };
}

const GROUPS = new Set(['Men', 'Women', 'Kids']);

/** Bags and jewellery are for anyone. */
function fitsWearer(product: CatalogueProduct, wearer: string | undefined): boolean {
  if (!wearer) return true;
  const { group, id } = product.typeInfo;
  return group === wearer || id === wearer || !group || !GROUPS.has(group);
}

/** 2 when made for it, 1 when nobody wrote down what it is for, 0 when made for something else. */
function occasionScore(product: CatalogueProduct, occasions: string[]): number {
  if (!occasions.length) return 1;
  const own = readAttributes(product.attributes).occasion?.toLowerCase();
  if (!own) return 1;
  return occasions.some((occasion) => own.includes(occasion.toLowerCase())) ? 2 : 0;
}

const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

/** Sizes in stock, smallest first. */
export function sizesOf(products: CatalogueProduct[]): string[] {
  const sizes = [
    ...new Set(
      products.flatMap(({ variants }) => variants.filter(isAvailable).map(({ size }) => size)),
    ),
  ].filter(Boolean);
  const rank = (size: string) => {
    const index = SIZE_ORDER.indexOf(size.toUpperCase());
    if (index >= 0) return index;
    const number = Number.parseFloat(size);
    return Number.isNaN(number) ? 1_000 : 100 + number;
  };
  return sizes.sort((a, b) => rank(a) - rank(b));
}

/** "kurti" → "kurtis", "dress" → "dresses". */
function plural(word: string): string {
  if (word.endsWith('ss')) return `${word}es`;
  return word.endsWith('s') ? word : `${word}s`;
}

/** The first message names the product, so it is always kept. */
function remembered(search: string | null, text: string): string {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (search === null) return line;
  const [first, ...wishes] = search.split('\n');
  return [first, ...[...wishes, line].slice(1 - MAX_WISHES)].join('\n');
}

/** "KUR-999" in a shop whose codes start with KUR but has no such product. */
export function unknownCode(text: string, catalogue: CatalogueProduct[]): string | null {
  const prefixes = new Set(
    catalogue.map(({ codeKey }) => /^[A-Z]{2,}(?=\d)/.exec(codeKey)?.[0]).filter(Boolean),
  );
  for (const [code, letters, gap] of text.matchAll(
    /(?<![\p{L}\p{N}])([a-z]{2,})([\s\-_/.]{0,2})\d{2,6}(?![\p{L}\p{N}])/giu,
  )) {
    if (!prefixes.has(letters.toUpperCase())) continue;
    // "bag 500" is a bag for 500.
    if (/\s/.test(gap) && isProductNoun(letters.toLowerCase())) continue;
    const key = codeKeyOf(code);
    if (catalogue.some((product) => product.codeKey === key)) continue;
    return `${letters.toUpperCase()}-${key.slice(letters.length)}`;
  }
  return null;
}
