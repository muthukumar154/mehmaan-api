import type { ContentPayload } from '../channels/rich';
import type { Lang } from '../retail/language';
import { orderText } from '../retail/orders/order-replies';
import { productChoiceId } from '../retail/product-choice';
import { isAvailable } from '../retail/products/product-types';
import type { CatalogueProduct } from '../retail/products/products.service';
import { cardSubtitle, say } from '../retail/replies';

/** Most cards sent after a call. */
export const MAX_CARDS = 3;

const THANKS: Record<Lang, (shop: string) => string> = {
  en: (shop) => `Thanks for calling ${shop}! Here is what we talked about.`,
  hinglish: (shop) => `${shop} ko call karne ke liye thanks! Jo humne baat ki, woh yahan hai.`,
  tanglish: (shop) => `${shop}-ku call pannadhuku nandri! Pesuna products inga irukku.`,
};

const ORDER_LINE: Record<Lang, (code: string) => string> = {
  en: (code) => `Your order ${code} is with the shop; they will confirm it here.`,
  hinglish: (code) => `Aapka order ${code} shop ke paas hai; woh yahin confirm karenge.`,
  tanglish: (code) => `Unga order ${code} shop-ku poyiduchu; inga confirm pannuvanga.`,
};

/**
 * The WhatsApp message after a call: a thank-you, the order if one was
 * placed, and a card for each product discussed (with Order and Sizes, as
 * in the chat). Null when there is nothing to send. Pure.
 */
export function followUp(input: {
  shopName: string;
  lang: Lang;
  products: CatalogueProduct[];
  photos: Map<string, { url: string }>;
  orderCode: string | null;
  canOrder: boolean;
}): { text: string; content: ContentPayload | null } | null {
  const products = input.products.slice(0, MAX_CARDS);
  if (!products.length && !input.orderCode) return null;
  const text = [
    THANKS[input.lang](input.shopName),
    input.orderCode ? ORDER_LINE[input.lang](input.orderCode) : '',
    ...products.map((product) => `${product.code} · ${product.name} · ${cardSubtitle(product)}`),
  ]
    .filter(Boolean)
    .join('\n');
  const withPhoto = products.filter((product) => input.photos.has(product.id));
  if (!withPhoto.length) return { text, content: null };
  const t = say(input.lang);
  return {
    text,
    content: {
      kind: 'product',
      categoryId: withPhoto[0].type,
      categoryName: withPhoto[0].typeInfo.label,
      itemIds: withPhoto.map((product) => product.id),
      intro: text,
      cards: withPhoto.map((product) => ({
        id: product.id,
        itemId: product.id,
        title: product.name,
        subtitle: cardSubtitle(product),
        imageUrl: input.photos.get(product.id)?.url ?? null,
        value: product.code,
        buttons: [
          ...(input.canOrder && product.variants.some(isAvailable)
            ? [
                {
                  id: productChoiceId('order', product.code),
                  title: orderText(input.lang).buttons.order,
                  value: `Order ${product.code}`,
                },
              ]
            : []),
          {
            id: productChoiceId('sizes', product.code),
            title: t.sizesButton,
            value: `Sizes ${product.code}`,
          },
        ],
      })),
      images: [],
      document: null,
    },
  };
}
