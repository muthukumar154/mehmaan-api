import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ConfigService } from '../../../src/config/config.service';
import type { Hotel, OrderCart } from '../../../src/generated/prisma-mongo';
import { HOTEL_DEFAULTS } from '../../../src/hotels/hotel-defaults';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ContentRepository } from '../../../src/prisma/mongo/repositories/content.repository';
import { OrderRepository } from '../../../src/prisma/mongo/repositories/order.repository';
import { ProductRepository } from '../../../src/prisma/mongo/repositories/product.repository';
import { OrdersService } from '../../../src/retail/orders/orders.service';
import { ProductsService } from '../../../src/retail/products/products.service';
import { assert, assertEqual } from '../assert';

/**
 * Orders on a real database: what the in-memory fakes cannot show. Codes stay
 * unique when customers send orders at the same moment, a cart sent twice is
 * one order, two people confirming at once move stock once, and counts never
 * go below zero.
 */

const newId = () => randomUUID().replace(/-/g, '');

export const shopOrdersCase = {
  name: 'shop-orders',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }
    const config = new ConfigService();
    const productRepo = new ProductRepository();
    const products = new ProductsService(productRepo, new ContentRepository(), config);
    const shop = {
      ...HOTEL_DEFAULTS,
      id: `shop-eval-${newId()}`,
      slug: 'shop-eval-orders',
      name: 'Meena Fashions',
      industry: 'retail',
      orderPolicy: null,
    } as unknown as Hotel;
    const orders = new OrdersService(new OrderRepository(), productRepo, {
      findById: (id: string) => Promise.resolve(id === shop.id ? shop : null),
    } as never);

    try {
      const product = await products.create(shop, {
        type: 'kurti',
        name: 'Blue Anarkali',
        description: null,
        price: 145_000,
        offerPrice: 129_900,
        photoFileIds: [],
        photoColours: [],
        attributes: {},
        sizeChart: [],
        active: true,
        variants: [
          { colour: '', size: 'M' },
          { colour: '', size: 'XL', count: 3 },
        ],
      });
      const catalogue = await products.visible(shop.id);
      const xl = catalogue[0].variants.find((variant) => variant.size === 'XL')!;
      const count = async () =>
        (await mongoClient.productVariant.findFirst({ where: { id: xl.id } }))?.count;
      const cart = (quantity: number): OrderCart => ({
        items: [
          {
            productId: product.id,
            variantId: xl.id,
            code: product.code,
            name: product.name,
            colour: '',
            size: 'XL',
            quantity,
            unitPrice: 129_900,
            confirmedQuantity: null,
          },
        ],
        step: 'review',
        productId: null,
        size: null,
        colour: null,
        quantity: 1,
        fulfilment: 'pickup',
        customer: { name: 'Asha', phone: '9800000000', address: null, pin: null },
        updatedAt: new Date(),
      });
      const send = (key: string, quantity = 1) =>
        orders.send({
          shop,
          cart: cart(quantity),
          catalogue,
          conversationId: `conv-${key}`,
          channel: 'whatsapp',
          language: 'en',
          key,
        });

      // Six customers at the same moment: six orders, six different codes.
      const sent = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((key) => send(key)));
      const codes = sent.map((result) => (result.ok ? result.order.code : 'failed'));
      assertEqual(new Set(codes).size, 6, 'six different order codes');
      assert(!codes.includes('failed'), `every order was saved: ${codes.join(', ')}`);
      assert(codes.includes('ORD-1001'), `numbering starts at ORD-1001: ${codes.join(', ')}`);

      // The same cart tapped twice at once is one order.
      const [first, second] = await Promise.all([send('twice'), send('twice')]);
      assert(first.ok && second.ok, 'both taps answered');
      assertEqual(first.order.id, second.order.id, 'one order for one cart');

      // Two people confirming at once: one wins, stock moves once.
      const target = sent[0].ok ? sent[0].order : null;
      assert(target, 'first order exists');
      const staff = { type: 'staff' as const, id: 'u1' };
      const both = await Promise.allSettled([
        orders.decide(shop, target.id, 'confirm', staff),
        orders.decide(shop, target.id, 'confirm', staff),
      ]);
      assertEqual(both.filter((r) => r.status === 'fulfilled').length, 1, 'one confirm wins');
      assertEqual(await count(), 2, 'XL count after one confirm');

      // More than are left: refused, and the count is untouched.
      const big = await send('big', 3);
      assert(big.ok, 'a three-piece order is sent');
      let refused = false;
      try {
        await orders.decide(shop, big.order.id, 'confirm', staff);
      } catch {
        refused = true;
      }
      assert(refused, 'confirming more than are left is refused');
      assertEqual(await count(), 2, 'XL count after a refused confirm');

      // The last two pieces, then sold out; cancelling puts them back.
      const last = await send('last', 2);
      assert(last.ok, 'a two-piece order is sent');
      await orders.decide(shop, last.order.id, 'confirm', staff);
      assertEqual(await count(), 0, 'XL count when sold out');
      const soldOut = await mongoClient.productVariant.findFirst({ where: { id: xl.id } });
      assertEqual(soldOut?.inStock, false, 'XL shows sold out at 0');
      await orders.decide(shop, last.order.id, 'cancel', staff);
      assertEqual(await count(), 2, 'XL count after a cancel');
      const back = await mongoClient.productVariant.findFirst({ where: { id: xl.id } });
      assertEqual(back?.inStock, true, 'XL back in stock');

      // Uncounted sizes are never touched.
      const m = await send('m');
      assert(m.ok, 'order for an uncounted size');

      // Expiry only takes requests past their time.
      const expired = await orders.expireDue(new Date(Date.now() + 13 * 3_600_000));
      assert(expired.length >= 6, `requests expire after 12 hours (${expired.length})`);
      const confirmed = await mongoClient.order.count({
        where: { hotelId: shop.id, status: 'confirmed' },
      });
      assertEqual(confirmed, 1, 'the confirmed order does not expire');
    } finally {
      const where = { hotelId: shop.id };
      await mongoClient.orderEvent.deleteMany({ where });
      await mongoClient.order.deleteMany({ where });
      await mongoClient.productVariant.deleteMany({ where });
      await mongoClient.product.deleteMany({ where });
    }
  },
};
