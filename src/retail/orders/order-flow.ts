import type { OrderCart, OrderItem } from '../../generated/prisma-mongo';
import type { Lang } from '../language';
import { phrase } from '../product-match';
import { codeKeyOf, isAvailable } from '../products/product-types';
import type { CatalogueProduct } from '../products/products.service';
import { inColour, rupees } from '../replies';
import { understand } from '../understand';
import { ORDER_TAPS, orderText } from './order-replies';

/**
 * Taking an order in the chat, one question at a time: the item (size,
 * colour, how many), more items, then delivery or pickup, name, phone and
 * address. Nothing is sent to the shop until the customer taps Send order.
 *
 * Null means the message is not about the order: the turn goes on as usual
 * (a product question, a search) and the cart stays as it was. Pure.
 */

export interface OrderTurn {
  text: string;
  cart: OrderCart | null;
  /** Named in this message, or the one being discussed. */
  product: CatalogueProduct | null;
  /** Named in this message (a code or a shared post); never one from before. */
  named?: CatalogueProduct | null;
  catalogue: CatalogueProduct[];
  /** "I want to order this", "order pannanum". */
  wantsToOrder: boolean;
  policy: { delivery: boolean; pickup: boolean };
  /** Known from WhatsApp; never asked there. */
  phone: string | null;
  shop: string;
  lang: Lang;
  now?: Date;
}

export interface OrderReply {
  reply: string;
  buttons: Array<{ title: string; value: string }>;
  /** What to keep; null forgets the cart. */
  cart: OrderCart | null;
  /** The customer tapped Send order: the shop gets it now. */
  send?: boolean;
}

/** A cart nobody touched for this long is forgotten. */
export const CART_TTL_MS = 24 * 60 * 60 * 1000;

const tap = (value: string) => ` ${phrase(value).trim()} `;
const CHECKOUT = new RegExp(
  `^(${tap(ORDER_TAPS.checkout)}|( (check out|done|that s all|thats all|thats it|bas|bas itna|podhum|pothum|next|place order|place my order) )+)$`,
);
const ADD_MORE =
  /^ ((i )?(want to |wanna |need to )?add (more|another|one more|something|something else|more items?|items?)( please| pls)?|more|one more|another one|aur|aur bhi|aur chahiye|aur ek|ek aur|aur add( karein| karna hai| karna| karo| karunga| karungi| kar do)?|innum( add| onnu| konjam)?( venum| pannanum| pannunga| panren)?) $/;
const SEND =
  /^ (send order|send|send it|confirm|confirm order|yes|ok|okay|haan|haan ji|sari|seri|correct|order anupunga|order bhejiye) $/;
const CHANGE = /^ (change order|change|edit|maathanum|maatthanum|badlein|badalna hai) $/;
const CANCEL =
  /^ (cancel order|cancel|cancel it|cancel pannunga|cancel karo|cancel kar do|order cancel|venam|vendam) $/;
const DELIVERY = /\b(delivery|deliver|courier|ship|home delivery|veetuku|ghar pe|ghar par)\b/;
const PICKUP =
  /\b(pick ?up|collect|self pickup|shop la|shop se|store se|naane vandhu|main aaungi|main aaunga)\b/;
const ADD_THIS =
  /\b(add this|add it|add to (my )?order|idhum|idhu um|yeh bhi|this also|this too)\b/;
const REMOVE = / (?:remove|delete|hata do|hatao|eduthudunga|vendam) ([a-z]{2,6})[ -]?(\d{2,6}) /;
/** "order" on its own, after a product was shown. */
const JUST_ORDER =
  /^ (order|buy|buy it|order it|order pannanum|order panren|order karna hai|order karo) $/;
const CARD_ORDER = /^ order ([a-z]{2,6})[ -]?(\d{2,6}) $/;

const fresh = (cart: OrderCart | null, now: Date) =>
  cart && now.getTime() - new Date(cart.updatedAt).getTime() < CART_TTL_MS ? cart : null;

export function orderTurn(input: OrderTurn): OrderReply | null {
  const now = input.now ?? new Date();
  const t = orderText(input.lang);
  const said = phrase(input.text);
  let cart = fresh(input.cart, now);
  const empty: OrderCart = {
    items: [],
    step: 'item',
    productId: null,
    size: null,
    colour: null,
    quantity: 1,
    fulfilment: null,
    customer: null,
    updatedAt: now,
  };
  const save = (next: Partial<OrderCart>): OrderCart => ({
    ...(cart ?? empty),
    ...next,
    updatedAt: now,
  });

  // An Order button on a product card, or "I want to order this".
  const card = CARD_ORDER.exec(said);
  const tapped = card
    ? input.catalogue.find((item) => item.codeKey === codeKeyOf(`${card[1]}${card[2]}`))
    : undefined;
  const adding = cart !== null && ADD_THIS.test(said);
  const wants = input.wantsToOrder || JUST_ORDER.test(said);
  const start = tapped ?? (wants || adding ? input.product : null);
  if (start)
    return chooseItem(
      input,
      save({ step: 'item', productId: start.id, size: null, colour: null, quantity: 1 }),
      start,
      true,
      now,
    );
  if (wants) {
    return { reply: t.whichProduct(), buttons: [], cart: save({ step: 'item', productId: null }) };
  }
  if (!cart) return null;

  if (CANCEL.test(said)) return { reply: t.cancelled(), buttons: [], cart: null };
  const removing = REMOVE.exec(said);
  if (removing && cart.items.length) {
    const key = codeKeyOf(`${removing[1]}${removing[2]}`);
    const gone = cart.items.filter((item) => codeKeyOf(item.code) === key);
    if (gone.length) {
      const items = cart.items.filter((item) => !gone.includes(item));
      cart = save({ items, step: items.length ? 'more' : 'item', productId: null });
      if (!items.length)
        return { reply: `${t.removed(itemLine(gone[0]))} ${t.empty()}`, buttons: [], cart };
      return {
        reply: `${t.removed(itemLine(gone[0]))}\n${t.added(itemLines(items), rupees(subtotal(items))).split('\n')[1]}`,
        buttons: moreButtons(input.lang),
        cart,
      };
    }
  }

  switch (cart.step) {
    case 'item': {
      const product = input.catalogue.find((item) => item.id === cart?.productId) ?? null;
      if (!product) {
        // "Which product?" was asked: a product named now is the one.
        const next = input.named === undefined ? input.product : input.named;
        if (next) return chooseItem(input, save({ productId: next.id }), next, true, now);
        // Asked to add more, then changed their mind.
        if (cart.items.length && CHECKOUT.test(said)) return nextDetail(input, cart, now);
        return null;
      }
      return chooseItem(input, cart, product, false, now);
    }
    case 'more':
      if (CHECKOUT.test(said)) return nextDetail(input, cart, now);
      if (ADD_MORE.test(said)) {
        return { reply: t.addMore(), buttons: [], cart: save({ step: 'item', productId: null }) };
      }
      return null;
    case 'fulfilment': {
      const way =
        PICKUP.test(said) && input.policy.pickup
          ? 'pickup'
          : DELIVERY.test(said) && input.policy.delivery
            ? 'delivery'
            : null;
      if (!way) return null;
      return nextDetail(input, save({ fulfilment: way }), now);
    }
    case 'name': {
      const name = nameIn(input.text);
      if (!name) return null;
      return nextDetail(input, save({ customer: { ...customerOf(cart), name } }), now);
    }
    case 'phone': {
      const phone = phoneIn(input.text);
      if (phone) return nextDetail(input, save({ customer: { ...customerOf(cart), phone } }), now);
      if ((input.text.match(/\d/g) ?? []).length >= 4)
        return { reply: t.badPhone(), buttons: [], cart: save({}) };
      return null;
    }
    case 'address': {
      const text = input.text.replace(/\s+/g, ' ').trim();
      if (text.length < 8 || !/\p{L}/u.test(text) || /\?\s*$/.test(text)) return null;
      const pin = pinIn(text);
      return nextDetail(
        input,
        save({
          customer: { ...customerOf(cart), address: text.slice(0, 300), ...(pin ? { pin } : {}) },
        }),
        now,
      );
    }
    case 'pin': {
      const pin = pinIn(input.text);
      if (pin) return nextDetail(input, save({ customer: { ...customerOf(cart), pin } }), now);
      if (/\d/.test(input.text)) return { reply: t.badPin(), buttons: [], cart: save({}) };
      return null;
    }
    case 'review':
      if (SEND.test(said)) return { reply: '', buttons: [], cart, send: true };
      if (CHANGE.test(said))
        return {
          reply: t.changed(),
          buttons: moreButtons(input.lang),
          cart: save({ step: 'more', fulfilment: null, customer: null }),
        };
      return null;
    default:
      return null;
  }
}

/** The size, colour and number of one product; asks for whatever is missing. */
function chooseItem(
  input: OrderTurn,
  cart: OrderCart,
  product: CatalogueProduct,
  starting: boolean,
  now: Date,
): OrderReply | null {
  const t = orderText(input.lang);
  const available = product.variants.filter(isAvailable);
  if (!available.length) {
    return {
      reply: t.allSoldOut(product.name),
      buttons: [],
      cart: { ...cart, step: cart.items.length ? 'more' : 'item', productId: null, updatedAt: now },
    };
  }
  const sizes = unique(product.variants.map((variant) => variant.size));
  const colours = unique(product.variants.map((variant) => variant.colour));
  const asked = understand(input.text, sizes, [], colours);
  const quantity = quantityIn(input.text, sizes);
  const size =
    asked.size ??
    cart.size ??
    (unique(available.map((variant) => variant.size)).length === 1 ? available[0].size : null);
  const colour = asked.colour ?? cart.colour ?? null;
  // Nothing about this item in the message: a question about it, not an answer.
  if (!starting && !asked.size && !asked.colour && quantity === null) return null;

  const keep = (next: Partial<OrderCart>): OrderCart => ({
    ...cart,
    step: 'item',
    productId: product.id,
    size,
    colour,
    quantity: quantity ?? cart.quantity ?? 1,
    ...next,
    updatedAt: now,
  });
  const sizesLeft = (inColourOf: string | null) =>
    unique(inColour(available, inColourOf).map((variant) => variant.size));
  const inStock = (inColourOf: string | null) => sizesLeft(inColourOf).join(', ');
  /** The sizes still to be had, to tap instead. */
  const sizeButtons = (inColourOf: string | null) =>
    sizesLeft(inColourOf)
      .slice(0, 10)
      .map((value) => ({ title: value, value }));

  if (!size) {
    const offered = unique(inColour(available, colour).map((variant) => variant.size));
    return {
      reply: t.whichSize(product.name, offered.join(', ')),
      buttons: offered.slice(0, 10).map((value) => ({ title: value, value })),
      cart: keep({}),
    };
  }
  const made = product.variants.filter(
    (variant) => variant.size.toLowerCase() === size.toLowerCase(),
  );
  if (!made.length) {
    return {
      reply: t.notMade(size, inStock(colour)),
      buttons: sizeButtons(colour),
      cart: keep({ size: null }),
    };
  }
  const left = made.filter(isAvailable);
  const coloursLeft = unique(left.map((variant) => variant.colour));
  let variant = colour
    ? inColour(made, colour)[0]
    : left.length === 1 || coloursLeft.length <= 1
      ? (left[0] ?? made[0])
      : undefined;
  if (!variant) {
    return {
      reply: t.whichColour(product.name, coloursLeft.join(', ')),
      buttons: coloursLeft.slice(0, 10).map((value) => ({ title: value, value })),
      cart: keep({}),
    };
  }
  if (colour && !inColour(made, colour).length) {
    return { reply: t.notMade(colour, inStock(null)), buttons: [], cart: keep({ colour: null }) };
  }
  if (!isAvailable(variant)) {
    variant = undefined;
    const what = [colour, size].filter(Boolean).join(' / ');
    return {
      reply: t.soldOut(what, inStock(colour)),
      buttons: sizeButtons(colour),
      cart: keep({ size: null }),
    };
  }
  const count = quantity ?? cart.quantity ?? 1;
  const already = cart.items.find((item) => item.variantId === variant.id)?.quantity ?? 0;
  if (variant.count !== null && already + count > variant.count) {
    const what = [variant.colour, variant.size].filter(Boolean).join(' / ');
    return { reply: t.onlyLeft(variant.count - already, what), buttons: [], cart: keep({}) };
  }

  const line: OrderItem = {
    productId: product.id,
    variantId: variant.id,
    code: product.code,
    name: product.name,
    colour: variant.colour,
    size: variant.size,
    quantity: count,
    unitPrice: product.offerPrice ?? product.price,
    confirmedQuantity: null,
  };
  const items = already
    ? cart.items.map((item) =>
        item.variantId === variant.id ? { ...item, quantity: item.quantity + count } : item,
      )
    : [...cart.items, line];
  const next: OrderCart = {
    ...cart,
    items,
    step: 'more',
    productId: null,
    size: null,
    colour: null,
    quantity: 1,
    updatedAt: now,
  };
  return {
    reply: t.added(itemLine(line), rupees(subtotal(items))),
    buttons: moreButtons(input.lang),
    cart: next,
  };
}

/** The next detail still missing, or the summary to check. */
function nextDetail(input: OrderTurn, cart: OrderCart, now: Date): OrderReply {
  const t = orderText(input.lang);
  const b = t.buttons;
  const customer = customerOf(cart);
  const ask = (step: string, reply: string, buttons: OrderReply['buttons'] = []): OrderReply => ({
    reply,
    buttons,
    cart: { ...cart, customer, step, updatedAt: now },
  });

  if (!cart.fulfilment) {
    const ways = [input.policy.delivery && 'delivery', input.policy.pickup && 'pickup'].filter(
      Boolean,
    ) as string[];
    if (ways.length !== 1) {
      return ask('fulfilment', t.askFulfilment(), [
        { title: b.delivery, value: ORDER_TAPS.delivery },
        { title: b.pickup, value: ORDER_TAPS.pickup },
      ]);
    }
    cart = { ...cart, fulfilment: ways[0] };
  }
  if (!customer.name) return ask('name', t.askName());
  if (!customer.phone && input.phone) customer.phone = phoneIn(input.phone);
  if (!customer.phone) return ask('phone', t.askPhone());
  const delivery = cart.fulfilment === 'delivery';
  if (delivery && !customer.address) return ask('address', t.askAddress());
  if (delivery && !customer.pin) return ask('pin', t.askPin());

  const who = [
    customer.name,
    customer.phone,
    delivery
      ? `${customer.address ?? ''}${customer.address?.includes(customer.pin ?? '') ? '' : ` - ${customer.pin}`}`
      : null,
  ]
    .filter(Boolean)
    .join(', ');
  const reply = [
    t.check(),
    itemLines(cart.items),
    t.subtotal(rupees(subtotal(cart.items))),
    delivery ? t.deliveryTo(who) : t.pickupBy(who),
    t.willConfirm(input.shop, delivery),
  ].join('\n');
  return ask('review', reply, [
    { title: b.send, value: ORDER_TAPS.send },
    { title: b.change, value: ORDER_TAPS.change },
    { title: b.cancel, value: ORDER_TAPS.cancel },
  ]);
}

function moreButtons(lang: Lang) {
  const b = orderText(lang).buttons;
  return [
    { title: b.checkout, value: ORDER_TAPS.checkout },
    { title: b.addMore, value: ORDER_TAPS.addMore },
    { title: b.cancel, value: ORDER_TAPS.cancel },
  ];
}

const customerOf = (cart: OrderCart) => ({
  name: cart.customer?.name ?? null,
  phone: cart.customer?.phone ?? null,
  address: cart.customer?.address ?? null,
  pin: cart.customer?.pin ?? null,
});

const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

export const subtotal = (items: Array<Pick<OrderItem, 'unitPrice' | 'quantity'>>) =>
  items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

/** "Embroidered Navy Kurti (KUR-111), Navy Blue / M × 2: ₹1,400" */
export function itemLine(
  item: Pick<OrderItem, 'name' | 'code' | 'colour' | 'size' | 'quantity' | 'unitPrice'>,
  quantity = item.quantity,
): string {
  const variant = [item.colour, item.size].filter(Boolean).join(' / ');
  return `${item.name} (${item.code}), ${variant} × ${quantity}: ${rupees(item.unitPrice * quantity)}`;
}

export const itemLines = (items: OrderItem[]) =>
  items.map((item) => `• ${itemLine(item)}`).join('\n');

/** "2 pieces", "qty 3", "x2"; a bare number only when it is no size of this product. */
export function quantityIn(text: string, sizes: string[] = []): number | null {
  const said = phrase(text);
  const match =
    / (\d{1,2}) (?:pieces?|pcs|nos|no s|qty|quantity|piece venum|venum) | (?:qty|quantity|x) ?(\d{1,2}) /.exec(
      said,
    );
  const bare = /^ (\d{1,2}) $/.exec(said);
  const value = match
    ? Number(match[1] ?? match[2])
    : bare && !sizes.includes(bare[1])
      ? Number(bare[1])
      : null;
  return value && value > 0 ? value : null;
}

/** A 10-digit Indian mobile number, without +91. */
export function phoneIn(text: string): string | null {
  const digits = text.replace(/[^\d]/g, '');
  const local =
    digits.length === 12 && digits.startsWith('91')
      ? digits.slice(2)
      : digits.length === 11 && digits.startsWith('0')
        ? digits.slice(1)
        : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}

export function pinIn(text: string): string | null {
  // "600 040" is written as two halves.
  const joined = text.replace(/(?<!\d)(\d{3}) (\d{3})(?!\d)/g, '$1$2');
  return /(?<!\d)([1-9]\d{5})(?!\d)/.exec(joined)?.[1] ?? null;
}

/** "Muthu Kumar": letters, at most four words, and not something the assistant understands. */
export function nameIn(text: string): string | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 60 || /[\d?@]/.test(clean)) return null;
  const words = clean.split(' ');
  if (words.length > 4) return null;
  const asked = understand(clean);
  if (
    asked.greeting ||
    asked.closing ||
    asked.policy ||
    asked.handoff ||
    asked.price ||
    asked.productWord
  )
    return null;
  const named = clean
    .replace(/^(my name is|i am|im|name|naan|mera naam|main) /i, '')
    .replace(/ (hai|here)$/i, '');
  return /^[\p{L} .'-]+$/u.test(named) ? named : null;
}
