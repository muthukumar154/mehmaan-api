import type { Hotel } from '../../../src/generated/prisma-mongo';
import { DEFAULT_ORDER_POLICY } from '../../../src/retail/orders/orders.service';
import { business, createFlow, type ShopFakes } from './flow-harness';
import { fakeCatalogue, PHOTO, productInput, sizeRow } from './fake-catalogue';
import { fakeOrders } from './fake-orders';

/** A small catalogue that has one of everything the rules care about. */
export async function sampleShop(
  fakes: Omit<ShopFakes, 'products' | 'orders'> & {
    /** Take orders in the chat, with this shop order policy. */
    orders?: boolean | Partial<NonNullable<Hotel['orderPolicy']>>;
  } = {},
) {
  const shop = business({ industry: 'retail', name: 'Meena Fashions' });
  if (fakes.orders && typeof fakes.orders === 'object') {
    shop.orderPolicy = { ...DEFAULT_ORDER_POLICY, ...fakes.orders };
  }
  const catalogue = fakeCatalogue();
  const { service } = catalogue;
  const orders = fakes.orders ? fakeOrders(shop, catalogue) : null;
  await service.setSizeChart(shop, 'kurti', [
    sizeRow('M', 36, 37),
    sizeRow('L', 38, 39),
    sizeRow('XL', 40, 42),
  ]);
  const anarkali = await service.create(
    shop,
    productInput({
      offerPrice: 129_900,
      description: 'Georgette anarkali with mirror work.',
      attributes: { occasion: 'Festive' },
      photoFileIds: [PHOTO],
      variants: [
        { colour: 'Navy Blue', size: 'M' },
        { colour: 'Navy Blue', size: 'L', inStock: false },
        { colour: 'Navy Blue', size: 'XL', count: 2 },
      ],
    }),
  );
  await service.create(
    shop,
    productInput({ name: 'Rayon Short Kurti', variants: [{ colour: '', size: 'M', count: 0 }] }),
  );
  const saree = await service.create(
    shop,
    productInput({
      type: 'saree',
      name: 'Peacock Silk Saree',
      price: 450_000,
      attributes: { fabric: 'Silk', blouse: 'Included, unstitched', occasion: 'Wedding' },
      variants: [{ colour: '', size: 'Free size' }],
    }),
  );
  await service.create(
    shop,
    productInput({
      type: 'western',
      name: 'Linen Shirt Dress',
      variants: [{ colour: '', size: 'M', inStock: false }],
    }),
  );
  const flow = createFlow(shop, undefined, {
    ...fakes,
    products: service,
    orders: orders?.service,
  });
  flow.returning();
  return { shop, service, flow, anarkali, saree, orders };
}

/** The last thing the assistant said, with its stored payload. */
export function lastReply(flow: ReturnType<typeof createFlow>) {
  const row = flow.replies().at(-1);
  return {
    text: typeof row?.text === 'string' ? row.text : '',
    payload: (row?.payload ?? {}) as {
      content?: { kind: string; cards: Array<{ id: string; buttons?: Array<{ id: string }> }> };
      options?: Array<{ title: string; value: string }>;
      handoffReason: string | null;
      language: string;
    },
  };
}
