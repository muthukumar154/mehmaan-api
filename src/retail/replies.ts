import type { SizeChartRow } from '../generated/prisma-mongo';
import type { Lang } from './language';
import { isAvailable } from './products/product-types';
import type { ShopProduct } from './products/products.service';
import type { Measurement } from './understand';

/**
 * Everything the assistant says about products, in three languages. Facts
 * (price, sizes, stock) are put in by code from the shop's data; nothing here
 * is written by a model. Pure.
 */

type Variant = ShopProduct['variants'][number];

/** The shop's stock is told only when it is this low. */
export const LOW_STOCK = 3;

const TEXT = {
  en: {
    welcome: (shop: string) => `Hi! Welcome to ${shop}. What are you looking for today?`,
    closing: () => 'Thank you! Message us any time.',
    handover: (shop: string) =>
      `Thanks for your message! Someone from ${shop} will reply to you here.`,
    willCheck: (shop: string) => `I'll check this with ${shop} and confirm it here.`,
    willCheckRest: (shop: string) => `I'll check the rest with ${shop} and confirm it here.`,
    askProduct: () => 'Which product is this about? Please send its product code or its full name.',
    photoSimilar: () => 'These look similar to your photo:',
    photoNotFound: (shop: string) =>
      `I couldn't find this in our list. I'll check with ${shop} and reply here.`,
    cannotSee: () =>
      "Sorry, I can't tell which product this is. Please type the product code or its full name.",
    price: (name: string, price: string) => `${name} is ${price}.`,
    was: (price: string) => `(regular price ${price})`,
    sizes: 'Sizes',
    colours: 'Colours',
    available: 'Available',
    yes: (what: string) => `Yes, ${what} is available.`,
    inStock: () => 'Yes, it is available.',
    soldOutPart: (what: string) => `Sorry, ${what} is sold out.`,
    notMade: (what: string) => `Sorry, this one doesn't come in ${what}.`,
    soldOut: (name: string) => `Sorry, ${name} is sold out.`,
    soldOutIn: (name: string, what: string) => `Sorry, ${name} is sold out in ${what}.`,
    similar: () => 'You may like these, all in stock:',
    found: (shown: number, total: number) =>
      total > shown
        ? `Here are ${shown} of ${total}. Tell me a colour, size or budget to see others:`
        : 'Here is what we have in stock:',
    noMatch: () => 'Sorry, nothing in stock is exactly like that. You may like these:',
    unsure: (what: string) => `I'm not sure about ${what}. These are in stock:`,
    noKind: (what: string) => `Sorry, we don't have ${what} right now.`,
    kindSoldOut: (what: string) => `Sorry, our ${what} are all sold out right now.`,
    noneFor: (what: string | null, who: string) =>
      what
        ? `Sorry, we have no ${what} for ${who} right now.`
        : `Sorry, we have nothing for ${who} right now.`,
    noneInSize: (what: string | null, size: string) =>
      what ? `Sorry, no ${what} in ${size} right now.` : `Sorry, nothing in ${size} right now.`,
    sizesInStock: (sizes: string) => `Sizes in stock: ${sizes}.`,
    noneUnder: (what: string | null, budget: string) =>
      what
        ? `Sorry, no ${what} under ${budget} right now.`
        : `Sorry, nothing under ${budget} right now.`,
    startsAt: (what: string | null, from: string) =>
      what ? `Our ${what} start at ${from}.` : `Our prices start at ${from}.`,
    unknownCode: (code: string) =>
      `Sorry, I can't find the code ${code}. Please check it, or tell me what you are looking for.`,
    otherPhoto: () => 'The photo may show another colour.',
    otherPhotos: () => 'Some photos may show another colour.',
    left: (count: number) => `Only ${count} left.`,
    fits: (size: string, measure: string) => `For ${measure}, size ${size} should fit.`,
    noFit: (measure: string) => `Our size chart has no size for ${measure}.`,
    fixed: (name: string, price: string) => `Sorry, our prices are fixed. ${name} is ${price}.`,
    fixedGeneral: () =>
      'Sorry, our prices are fixed, but some products have an offer. Send me the code and I will check it.',
    offer: (regular: string) => `This is already the offer price (regular price ${regular}).`,
    sizesButton: 'Sizes',
    shopButton: 'Talk to shop',
  },
  hinglish: {
    welcome: (shop: string) => `Namaste! ${shop} mein aapka swagat hai. Aaj kya dekhna chahenge?`,
    closing: () => 'Shukriya ji! Kabhi bhi message kijiye.',
    handover: (shop: string) =>
      `Message ke liye shukriya! ${shop} se koi aapko yahin reply karega.`,
    willCheck: (shop: string) => `${shop} se check karke yahin batate hain.`,
    willCheckRest: (shop: string) => `Baaki ${shop} se check karke yahin batate hain.`,
    askProduct: () => 'Kaunsa product ji? Uska product code ya poora naam bhej dijiye.',
    photoSimilar: () => 'Aapki photo jaise yeh hain:',
    photoNotFound: (shop: string) =>
      `Yeh hamari list mein nahi mila. ${shop} se check karke yahin batata hoon.`,
    cannotSee: () =>
      'Isse product samajh nahi aa raha. Product code ya poora naam type kar dijiye.',
    price: (name: string, price: string) => `${name} ka price ${price} hai.`,
    was: (price: string) => `(regular price ${price})`,
    sizes: 'Sizes',
    colours: 'Colours',
    available: 'Stock mein',
    yes: (what: string) => `Haan ji, ${what} available hai.`,
    inStock: () => 'Haan ji, yeh available hai.',
    soldOutPart: (what: string) => `Sorry ji, ${what} sold out hai.`,
    notMade: (what: string) => `Sorry ji, yeh ${what} mein nahi aata.`,
    soldOut: (name: string) => `Sorry ji, ${name} sold out hai.`,
    soldOutIn: (name: string, what: string) => `Sorry ji, ${name} ${what} mein sold out hai.`,
    similar: () => 'Yeh dekhiye, sab stock mein hain:',
    found: (shown: number, total: number) =>
      total > shown
        ? `${total} mein se yeh ${shown} dekhiye. Aur ke liye colour, size ya budget bataiye:`
        : 'Yeh sab stock mein hain:',
    noMatch: () => 'Sorry ji, bilkul waisa abhi stock mein nahi hai. Yeh dekhiye:',
    unsure: (what: string) => `${what} ka pakka nahi pata. Yeh stock mein hain:`,
    noKind: (what: string) => `Sorry ji, abhi ${what} nahi hain.`,
    kindSoldOut: (what: string) => `Sorry ji, abhi saare ${what} sold out hain.`,
    noneFor: (what: string | null, who: string) =>
      what
        ? `Sorry ji, abhi ${who} ke liye ${what} nahi hain.`
        : `Sorry ji, abhi ${who} ke liye kuch nahi hai.`,
    noneInSize: (what: string | null, size: string) =>
      what
        ? `Sorry ji, abhi ${size} mein ${what} nahi hain.`
        : `Sorry ji, abhi ${size} mein kuch nahi hai.`,
    sizesInStock: (sizes: string) => `Stock mein sizes: ${sizes}.`,
    noneUnder: (what: string | null, budget: string) =>
      what
        ? `Sorry ji, abhi ${budget} se kam mein ${what} nahi hain.`
        : `Sorry ji, abhi ${budget} se kam mein kuch nahi hai.`,
    startsAt: (what: string | null, from: string) =>
      what
        ? `Hamare ${what} ${from} se shuru hote hain.`
        : `Hamare products ${from} se shuru hote hain.`,
    unknownCode: (code: string) =>
      `Sorry ji, ${code} code nahi mila. Ek baar check kijiye, ya bataiye kya dekhna hai.`,
    otherPhoto: () => 'Photo doosre colour ki ho sakti hai.',
    otherPhotos: () => 'Kuch photos doosre colour ki ho sakti hain.',
    left: (count: number) => `Sirf ${count} bache hain.`,
    fits: (size: string, measure: string) => `${measure} ke liye ${size} size sahi rahega.`,
    noFit: (measure: string) => `Hamare size chart mein ${measure} ka size nahi hai.`,
    fixed: (name: string, price: string) =>
      `Sorry ji, price fixed hai. ${name} ka price ${price} hai.`,
    fixedGeneral: () =>
      'Sorry ji, price fixed hai, par kuch products pe offer hai. Code bhejiye, check karke batate hain.',
    offer: (regular: string) => `Yeh already offer price hai (regular price ${regular}).`,
    sizesButton: 'Sizes',
    shopButton: 'Shop se baat',
  },
  tanglish: {
    welcome: (shop: string) => `Vanakkam! ${shop} ku varaverkirom. Innaiku enna paakanum?`,
    closing: () => 'Nandri! Eppo venumnaalum message pannunga.',
    handover: (shop: string) =>
      `Message ku nandri! ${shop} la irundhu ungaluku inga reply pannuvaanga.`,
    willCheck: (shop: string) => `${shop} kitta check panni inga solren.`,
    willCheckRest: (shop: string) => `Meedhi ${shop} kitta check panni inga solren.`,
    askProduct: () => 'Endha product nu sollunga? Adhoda product code illa full name anupunga.',
    photoSimilar: () => 'Unga photo maadhiri idhu iruku:',
    photoNotFound: (shop: string) =>
      `Idhu engaloda list la kidaikala. ${shop} kitta check panni inga solren.`,
    cannotSee: () => 'Idhu endha product nu theriyala. Product code illa full name type pannunga.',
    price: (name: string, price: string) => `${name} price ${price}.`,
    was: (price: string) => `(regular price ${price})`,
    sizes: 'Sizes',
    colours: 'Colours',
    available: 'Stock la iruku',
    yes: (what: string) => `Iruku, ${what} available.`,
    inStock: () => 'Iruku, available.',
    soldOutPart: (what: string) => `Sorry, ${what} sold out aagiduchu.`,
    notMade: (what: string) => `Sorry, idhu ${what} la varadhu.`,
    soldOut: (name: string) => `Sorry, ${name} sold out aagiduchu.`,
    soldOutIn: (name: string, what: string) => `Sorry, ${name} ${what} la sold out aagiduchu.`,
    similar: () => 'Idhu paarunga, ellam stock la iruku:',
    found: (shown: number, total: number) =>
      total > shown
        ? `${total} la indha ${shown} paarunga. Vera venumna colour, size illa budget sollunga:`
        : 'Idhellam stock la iruku:',
    noMatch: () => 'Sorry, adhe maadhiri ippo stock la illa. Idhu paarunga:',
    unsure: (what: string) => `${what} iruka nu theriyala. Idhellam stock la iruku:`,
    noKind: (what: string) => `Sorry, ippo ${what} illa.`,
    kindSoldOut: (what: string) => `Sorry, ippo ella ${what} um sold out aagiduchu.`,
    noneFor: (what: string | null, who: string) =>
      what ? `Sorry, ippo ${who} ku ${what} illa.` : `Sorry, ippo ${who} ku edhum illa.`,
    noneInSize: (what: string | null, size: string) =>
      what ? `Sorry, ippo ${size} la ${what} illa.` : `Sorry, ippo ${size} la edhum illa.`,
    sizesInStock: (sizes: string) => `Stock la irukura sizes: ${sizes}.`,
    noneUnder: (what: string | null, budget: string) =>
      what
        ? `Sorry, ippo ${budget} kulla ${what} illa.`
        : `Sorry, ippo ${budget} kulla edhum illa.`,
    startsAt: (what: string | null, from: string) =>
      what
        ? `Engaloda ${what} ${from} la irundhu start aagudhu.`
        : `Engaloda products ${from} la irundhu start aagudhu.`,
    unknownCode: (code: string) =>
      `Sorry, ${code} code kidaikala. Konjam check pannunga, illa enna venum nu sollunga.`,
    otherPhoto: () => 'Photo vera colour la irukalam.',
    otherPhotos: () => 'Sila photos vera colour la irukalam.',
    left: (count: number) => `${count} dhaan iruku.`,
    fits: (size: string, measure: string) => `${measure} ku ${size} size correct ah irukum.`,
    noFit: (measure: string) => `Enga size chart la ${measure} ku size illa.`,
    fixed: (name: string, price: string) => `Sorry, price fixed dhaan. ${name} ${price}.`,
    fixedGeneral: () =>
      'Sorry, price fixed dhaan, aana sila products ku offer iruku. Code anupunga, check panren.',
    offer: (regular: string) => `Idhu already offer price (regular price ${regular}).`,
    sizesButton: 'Sizes',
    shopButton: 'Shop kitta pesa',
  },
} as const;

export function say(lang: Lang) {
  return TEXT[lang];
}

/** Integer paise as "₹1,450" or "₹1,450.50". */
export function rupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: paise % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

export function priceText(product: ShopProduct, lang: Lang): string {
  return product.offerPrice === null
    ? rupees(product.price)
    : `${rupees(product.offerPrice)} ${TEXT[lang].was(rupees(product.price))}`;
}

export const title = (product: Pick<ShopProduct, 'name' | 'code'>) =>
  `${product.name} (${product.code})`;

const inStock = (product: ShopProduct) => product.variants.filter(isAvailable);

const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

/** "M, L, XL", or "Blue: M, L; Pink: S" when colours differ in their sizes. */
export function availableSizes(product: ShopProduct, colour?: string | null): string {
  const variants = inColour(product.variants, colour).filter(isAvailable);
  const bySet = new Map<string, string>();
  for (const name of unique(variants.map((variant) => variant.colour))) {
    const sizes = variants.filter((variant) => variant.colour === name).map((v) => v.size);
    bySet.set(name, sizes.join(', '));
  }
  if (new Set(bySet.values()).size <= 1) return unique(variants.map((v) => v.size)).join(', ');
  return [...bySet].map(([name, sizes]) => `${name} (${sizes})`).join(', ');
}

/** Colours with different sizes are already named next to their sizes. */
function namesColours(sizes: string, colours: string[]): boolean {
  return colours.length > 1 && sizes.startsWith(`${colours[0]} (`);
}

/**
 * "Blue" is asked for and "Navy Blue" is sold: that is a blue one. But when
 * plain "White" is sold too, "White and Green" is not what was asked for.
 */
export function inColour(variants: Variant[], colour?: string | null): Variant[] {
  if (!colour) return variants;
  const asked = colour.toLowerCase();
  const same = variants.filter((variant) => variant.colour.toLowerCase() === asked);
  if (same.length) return same;
  return variants.filter((variant) => ` ${variant.colour.toLowerCase()} `.includes(` ${asked} `));
}

/** Pieces left when every one of these is counted and few remain. */
function lowStock(variants: Variant[]): number | null {
  if (!variants.length || variants.some((variant) => variant.count === null)) return null;
  const total = variants.reduce((sum, variant) => sum + (variant.count ?? 0), 0);
  return total > 0 && total <= LOW_STOCK ? total : null;
}

/** The whole product in a few lines: the photo card's text. */
export function cardText(product: ShopProduct, lang: Lang): string {
  const t = TEXT[lang];
  const variants = inStock(product);
  const colours = unique(variants.map((variant) => variant.colour));
  const sizes = availableSizes(product);
  const left = lowStock(variants);
  return [
    title(product),
    priceText(product, lang),
    `${t.sizes}: ${sizes}`,
    colours.length && !namesColours(sizes, colours) ? `${t.colours}: ${colours.join(', ')}` : null,
    left ? t.left(left) : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Short facts under a card's title where space is tight. */
export function cardSubtitle(product: ShopProduct, colour?: string | null): string {
  const price = rupees(product.offerPrice ?? product.price);
  const found = colour ? inColour(product.variants, colour).filter(isAvailable) : [];
  const names = unique(found.map((variant) => variant.colour));
  const sizes = availableSizes(product, found.length ? colour : null);
  return [product.code, price, namesColours(sizes, names) ? null : names.join(', '), sizes]
    .filter(Boolean)
    .join(' · ');
}

export function priceLine(product: ShopProduct, lang: Lang): string {
  return TEXT[lang].price(title(product), priceText(product, lang));
}

export const isSoldOut = (product: ShopProduct) => inStock(product).length === 0;

/** "Red / M": the colour and size asked for. */
export const wanted = (asked: { size: string | null; colour: string | null }) =>
  [asked.colour ? capital(asked.colour) : null, asked.size].filter(Boolean).join(' / ');

/** Is this size and/or colour there? Always ends with what is. */
export function stockLine(
  product: ShopProduct,
  asked: { size: string | null; colour: string | null },
  lang: Lang,
): string {
  const t = TEXT[lang];
  const matching = inColour(product.variants, asked.colour).filter(
    (variant) => !asked.size || variant.size.toLowerCase() === asked.size.toLowerCase(),
  );
  const what = wanted(asked);
  const available = matching.filter(isAvailable);
  if (available.length) {
    const left = lowStock(available);
    const colours = unique(available.map((variant) => variant.colour));
    const sizes = asked.size ? null : availableSizes(product, asked.colour);
    return [
      what ? t.yes(what) : t.inStock(),
      // Say which colours it is there in, unless that is just what was asked.
      colours.some((name) => name.toLowerCase() !== asked.colour?.toLowerCase()) &&
      !namesColours(sizes ?? '', colours)
        ? `${t.colours}: ${colours.join(', ')}.`
        : null,
      sizes ? `${t.sizes}: ${sizes}.` : null,
      left ? t.left(left) : null,
    ]
      .filter(Boolean)
      .join(' ');
  }
  const answer = matching.length ? t.soldOutPart(what) : t.notMade(what);
  return `${answer} ${t.available}: ${describeAvailable(product)}.`;
}

/** Sizes with their colours, for "what is left?". */
function describeAvailable(product: ShopProduct): string {
  const sizes = availableSizes(product);
  const colours = unique(inStock(product).map((variant) => variant.colour));
  return colours.length && !namesColours(sizes, colours)
    ? `${colours.join(', ')} (${sizes})`
    : sizes;
}

export function sizesLine(product: ShopProduct, lang: Lang): string {
  return `${title(product)}. ${TEXT[lang].available}: ${describeAvailable(product)}.`;
}

/** Null when the shop has no chart for this, so nothing may be promised. */
export function sizeAdvice(
  product: ShopProduct,
  chart: SizeChartRow[],
  measurement: Measurement,
  lang: Lang,
): string | null {
  const { part, word, inches } = measurement;
  // One number in a row means exactly that measurement.
  const rows = chart
    .flatMap((row) => {
      const min = row[`${part}Min`] ?? row[`${part}Max`];
      const max = row[`${part}Max`] ?? row[`${part}Min`];
      return min === null || max === null ? [] : [{ size: row.size, min, max }];
    })
    .sort((a, b) => a.max - b.max);
  if (!rows.length) return null;
  const t = TEXT[lang];
  const measure = `${word} ${inches}`;
  // Between two sizes the larger one is right: it can be worn.
  const size =
    inches >= Math.min(...rows.map((row) => row.min))
      ? rows.find((row) => inches <= row.max)?.size
      : undefined;
  if (!size) return t.noFit(measure);
  return `${t.fits(size, measure)} ${stockLine(product, { size, colour: null }, lang)}`;
}

export function fixedPrice(product: ShopProduct | null, lang: Lang): string {
  const t = TEXT[lang];
  if (!product) return t.fixedGeneral();
  const line = t.fixed(title(product), rupees(product.offerPrice ?? product.price));
  return product.offerPrice === null ? line : `${line} ${t.offer(rupees(product.price))}`;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
