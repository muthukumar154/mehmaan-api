import { Type, type FunctionDeclaration } from '@google/genai';
import type { OrderCart, OrderItem, ShopOrderPolicy } from '../generated/prisma-mongo';
import type { RetrievalService } from '../knowledge/retrieval.service';
import { browse } from '../retail/browse';
import { matchProducts } from '../retail/product-match';
import type { ProductSearchService } from '../retail/product-search';
import { codeKeyOf, isAvailable } from '../retail/products/product-types';
import type { CatalogueProduct, ProductsService } from '../retail/products/products.service';

/** What the voice agent may call. Every lookup is for the shop being called. */
export const VOICE_TOOLS: FunctionDeclaration[] = [
  {
    name: 'find_products',
    description:
      "Search the shop's products by code, name, type, colour or size (e.g. 'KUR-111', 'blue kurti', 'saree for a wedding', 'jeans size 32'). Returns each match with its price and what is in stock.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'What the caller is looking for, in English.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'product_details',
    description:
      'Everything about one product by its code: description, fabric and other details, price, and every size and colour with its stock.',
    parameters: {
      type: Type.OBJECT,
      properties: { code: { type: Type.STRING, description: 'The product code, e.g. KUR-111.' } },
      required: ['code'],
    },
  },
  {
    name: 'search_shop_info',
    description:
      "Search the shop's own information: timings, location, delivery, returns, exchange, payment, offers and other policies. Always call this before answering any question about the shop.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        question: { type: Type.STRING, description: "The caller's question, in English." },
      },
      required: ['question'],
    },
  },
  {
    name: 'place_order',
    description:
      'Place the order once the caller has clearly said yes to the full read-back: each item (code, size, colour if it has colours, quantity), their name, delivery or pickup, and for delivery the address and PIN code. The shop confirms it on WhatsApp.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        items: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              code: { type: Type.STRING },
              size: { type: Type.STRING },
              colour: { type: Type.STRING, description: 'Only when the product has colours.' },
              quantity: { type: Type.INTEGER },
            },
            required: ['code', 'size', 'quantity'],
          },
        },
        name: { type: Type.STRING, description: "The caller's name." },
        fulfilment: { type: Type.STRING, enum: ['delivery', 'pickup'] },
        address: { type: Type.STRING, description: 'For delivery: the full address.' },
        pin: { type: Type.STRING, description: 'For delivery: the 6-digit PIN code.' },
      },
      required: ['items', 'name', 'fulfilment'],
    },
  },
  {
    name: 'hand_off',
    description:
      'The caller wants a person, or you cannot answer from the tools. The shop owner is told after the call.',
    parameters: {
      type: Type.OBJECT,
      properties: { reason: { type: Type.STRING, description: 'What the caller needs.' } },
      required: ['reason'],
    },
  },
];

const rupees = (paise: number | null) => (paise === null ? null : Math.round(paise / 100));

/** A product as the agent should say it: rupees, and stock in words it can read out. */
export function spoken(product: CatalogueProduct, full = false) {
  const stock = product.variants.map((variant) => ({
    colour: variant.colour || null,
    size: variant.size,
    available: isAvailable(variant),
    piecesLeft: variant.count,
  }));
  return {
    code: product.code,
    name: product.name,
    type: product.typeInfo.label,
    priceRupees: rupees(product.price),
    offerPriceRupees: rupees(product.offerPrice ?? null),
    inStock: stock.filter((item) => item.available),
    soldOut: stock.filter((item) => !item.available).map(({ colour, size }) => ({ colour, size })),
    ...(full
      ? { description: product.description ?? null, details: product.attributes ?? null }
      : {}),
  };
}

export type OrderOutcome =
  | { ok: true; code: string; totalRupees: number; created: boolean }
  | { ok: false; soldOut: string[] };

export interface ToolContext {
  shopId: string;
  /** The caller's WhatsApp number: the order's phone. */
  phone: string;
  policy: Pick<ShopOrderPolicy, 'delivery' | 'pickup'>;
  /** Saves the cart as an order (one per call). */
  placeOrder: (cart: OrderCart, catalogue: CatalogueProduct[]) => Promise<OrderOutcome>;
  /** Each product the agent looked at, for the cards sent after the call. */
  onLooked: (codes: string[]) => void;
  products: Pick<ProductsService, 'visible'>;
  search: Pick<ProductSearchService, 'meaning'> | null;
  retrieval: Pick<RetrievalService, 'search'>;
  /** Called by hand_off. */
  onHandOff: (reason: string) => void;
}

const MAX_RESULTS = 5;

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<Record<string, unknown>> {
  const text = (key: string) => (typeof args[key] === 'string' ? args[key].trim() : '');
  switch (name) {
    case 'find_products': {
      const query = text('query');
      if (!query) return { error: 'Say what to search for.' };
      const catalogue = await context.products.visible(context.shopId);
      const products = findProducts(query, catalogue, await meaningOf(context, query, catalogue));
      context.onLooked(products.slice(0, 1).map((product) => product.code));
      return { products };
    }
    case 'product_details': {
      const key = codeKeyOf(text('code'));
      const catalogue = await context.products.visible(context.shopId);
      const product = catalogue.find((item) => item.codeKey === key);
      if (product) context.onLooked([product.code]);
      return product
        ? { product: spoken(product, true) }
        : { error: `No product with code ${text('code')}.` };
    }
    case 'search_shop_info': {
      const question = text('question');
      if (!question) return { error: 'Say the question.' };
      const found = await context.retrieval.search(context.shopId, question, { limit: 6 });
      return {
        notices: found.overrides.map(({ title, body }) => ({ title, body })),
        passages: found.chunks.map((chunk) => ({ source: chunk.sourceTitle, text: chunk.content })),
        found: found.overrides.length + found.chunks.length > 0,
      };
    }
    case 'place_order': {
      const catalogue = await context.products.visible(context.shopId);
      const built = buildCart(args, catalogue, context.policy, context.phone);
      if ('error' in built) return { error: built.error };
      const placed = await context.placeOrder(built.cart, catalogue);
      if (!placed.ok) {
        return {
          error: `Sold out since: ${placed.soldOut.join(', ')}. Tell the caller and offer what is in stock.`,
        };
      }
      return {
        ok: true,
        orderCode: placed.code,
        totalRupees: placed.totalRupees,
        alreadyPlaced: !placed.created,
        say: 'Order sent to the shop. They will confirm it and the delivery charge on WhatsApp.',
      };
    }
    case 'hand_off': {
      context.onHandOff(text('reason') || 'The caller asked for the shop.');
      return { ok: true, say: 'The shop will call or message them back.' };
    }
    default:
      return { error: `Unknown tool ${name}.` };
  }
}

async function meaningOf(context: ToolContext, query: string, catalogue: CatalogueProduct[]) {
  return context.search ? context.search.meaning(context.shopId, query, catalogue) : null;
}

/** A code first; then the chat's own search (words, then meaning). */
export function findProducts(
  query: string,
  catalogue: CatalogueProduct[],
  meaning: Awaited<ReturnType<ProductSearchService['meaning']>> = null,
) {
  // "KUR-111", and as speech often comes out, "KUR 111".
  const words = query.split(/[\s,]+/).filter(Boolean);
  const keys = new Set(
    [...words, ...words.slice(1).map((word, i) => words[i] + word)]
      .map(codeKeyOf)
      .filter((key) => key.length >= 3),
  );
  const byCode = catalogue.filter((product) => keys.has(product.codeKey));
  if (byCode.length) return byCode.slice(0, MAX_RESULTS).map((product) => spoken(product));
  const found = browse(query, catalogue, null, null, meaning);
  const items = found?.items.length ? found.items : matchProducts(query, catalogue).products;
  return items.slice(0, MAX_RESULTS).map((product) => spoken(product));
}

/**
 * The cart for place_order, as the chat would build it, or what is missing.
 * Prices are left at 0: the order service takes them from the catalogue.
 */
export function buildCart(
  args: Record<string, unknown>,
  catalogue: CatalogueProduct[],
  policy: Pick<ShopOrderPolicy, 'delivery' | 'pickup'>,
  phone: string,
): { cart: OrderCart } | { error: string } {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const name = text(args.name);
  const fulfilment = text(args.fulfilment) === 'pickup' ? 'pickup' : 'delivery';
  const address = text(args.address);
  const pin = text(args.pin).replace(/\D/g, '');
  if (!name) return { error: "Ask for the caller's name." };
  if (fulfilment === 'pickup' && !policy.pickup) {
    return { error: 'This shop does not offer pickup; ask for the delivery address.' };
  }
  if (fulfilment === 'delivery' && !policy.delivery) {
    return { error: 'This shop does not deliver; offer pickup from the shop.' };
  }
  if (fulfilment === 'delivery' && (!address || pin.length !== 6)) {
    return { error: 'Ask for the full delivery address and the 6-digit PIN code.' };
  }
  const wanted = Array.isArray(args.items) ? (args.items as Array<Record<string, unknown>>) : [];
  if (!wanted.length) return { error: 'Ask which product, size and how many.' };

  const items: OrderItem[] = [];
  for (const line of wanted) {
    const product = catalogue.find((item) => item.codeKey === codeKeyOf(text(line.code)));
    if (!product) return { error: `No product with code ${text(line.code)}; check the code.` };
    const size = text(line.size).toUpperCase();
    const colour = text(line.colour).toLowerCase();
    const sized = product.variants.filter((variant) => variant.size.toUpperCase() === size);
    if (!sized.length) {
      const sizes = [...new Set(product.variants.map((variant) => variant.size))].join(', ');
      return { error: `${product.code} has no size ${text(line.size)}. Sizes: ${sizes}.` };
    }
    const colours = [...new Set(sized.map((variant) => variant.colour).filter(Boolean))];
    const variant =
      sized.find((item) => item.colour.toLowerCase() === colour) ??
      (colours.length <= 1 ? sized[0] : undefined);
    if (!variant) return { error: `Ask which colour of ${product.code}: ${colours.join(', ')}.` };
    if (!isAvailable(variant)) {
      return { error: `${product.code} in ${variant.size} is sold out. Offer what is in stock.` };
    }
    const quantity = Math.max(1, Math.min(10, Math.round(Number(line.quantity) || 1)));
    items.push({
      productId: product.id,
      variantId: variant.id,
      code: product.code,
      name: product.name,
      colour: variant.colour,
      size: variant.size,
      quantity,
      unitPrice: 0,
      confirmedQuantity: null,
    });
  }
  return {
    cart: {
      items,
      step: 'review',
      productId: null,
      size: null,
      colour: null,
      quantity: 1,
      fulfilment,
      customer: {
        name,
        phone,
        address: fulfilment === 'delivery' ? address : null,
        pin: fulfilment === 'delivery' ? pin : null,
      },
      updatedAt: new Date(),
    },
  };
}
