/**
 * Orders: taken in the chat one question at a time, then confirmed, partly
 * confirmed or rejected by the shop, with stock counts kept right.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OrderItem } from '../../src/generated/prisma-mongo';
import { orderDecisionText } from '../../src/retail/orders/order-messages';
import { nameIn, phoneIn, pinIn, quantityIn } from '../../src/retail/orders/order-flow';
import { orderTransition } from '../../src/retail/orders/order-state';
import {
  confirmedItems,
  DEFAULT_ORDER_POLICY,
  nextNumber,
} from '../../src/retail/orders/orders.service';
import { orderEmailSchema, renderOrderEmail } from '../../src/mail/order-email';
import { productChoiceText } from '../../src/retail/product-choice';
import { optionTitles } from './support/flow-harness';
import { lastReply, sampleShop } from './support/sample-shop';

const BOTH = { delivery: true, pickup: true, pickupAddress: '4 Market Road, Chennai' };

async function say(flow: Awaited<ReturnType<typeof sampleShop>>['flow'], ...texts: string[]) {
  for (const text of texts) await flow.send(text);
  return lastReply(flow).text;
}

const buttons = (flow: Awaited<ReturnType<typeof sampleShop>>['flow']) =>
  optionTitles(flow.replies().at(-1) as Record<string, unknown>);

async function stockOf(shop: Awaited<ReturnType<typeof sampleShop>>, code: string, size: string) {
  const product = (await shop.service.visible(shop.shop.id)).find((item) => item.code === code);
  return product?.variants.find((variant) => variant.size === size);
}

// ── The chat ──────────────────────────────────────────────────────────────

void test('orders: a delivery order, start to finish, never asks WhatsApp for the phone', async () => {
  const shop = await sampleShop({ orders: BOTH });
  const { flow, orders } = shop;

  assert.match(await say(flow, 'KUR-101'), /KUR-101/);
  assert.match(await say(flow, 'Order KUR-101'), /Which size of Blue Anarkali\? In stock: M, XL/);
  assert.deepEqual(buttons(flow), ['M', 'XL']);
  assert.match(
    await say(flow, 'XL'),
    /Added: Blue Anarkali \(KUR-101\), Navy Blue \/ XL × 1: ₹1,299/,
  );
  assert.deepEqual(buttons(flow), ['Checkout', 'Add more', 'Cancel']);
  assert.match(await say(flow, 'Checkout'), /Delivery to your address, or pickup/);
  assert.match(await say(flow, 'Delivery'), /Your name/);
  assert.match(await say(flow, 'Asha R'), /full delivery address/);
  assert.match(await say(flow, '12 Gandhi Street, Anna Nagar, Chennai'), /6-digit PIN/);
  const summary = await say(flow, '600040');
  assert.match(summary, /Please check your order/);
  assert.match(summary, /Subtotal: ₹1,299/);
  assert.match(
    summary,
    /Delivery to: Asha R, 9800000000, 12 Gandhi Street, Anna Nagar, Chennai - 600040/,
  );
  assert.match(summary, /will confirm the delivery charge/);
  assert.deepEqual(buttons(flow), ['Send order', 'Change', 'Cancel']);

  assert.match(
    await say(flow, 'Send order'),
    /Order ORD-1001 sent to Meena Fashions\. They'll confirm within 12 hours/,
  );
  const [order] = orders!.orders;
  assert.equal(order.status, 'requested');
  assert.equal(order.fulfilment, 'delivery');
  assert.deepEqual(order.customer, {
    name: 'Asha R',
    phone: '9800000000',
    address: '12 Gandhi Street, Anna Nagar, Chennai',
    pin: '600040',
  });
  assert.equal(order.subtotal, 129_900);
  assert.equal(order.items[0].size, 'XL');
  assert.deepEqual(orders!.emails, [{ kind: 'new', code: 'ORD-1001' }]);
  assert.ok(orders!.published.includes('order.updated'));
  assert.equal(flow.conversation.botPaused, false);
  assert.deepEqual(flow.handoffs, []);
  // The cart is gone: the next "send" is not another order.
  await say(flow, 'Send order');
  assert.equal(orders!.orders.length, 1);
});

void test('orders: the product card has an Order button, and its tap reads as "Order <code>"', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  const payload = lastReply(flow).payload as {
    content?: { cards: Array<{ buttons?: Array<{ id: string; title: string }> }> };
  };
  const ids = [
    ...(payload.content?.cards[0]?.buttons ?? []).map((button) => button.id),
    ...optionTitles(flow.replies().at(-1) as Record<string, unknown>),
  ];
  assert.ok(ids.includes('rp:order:KUR-101') || ids.includes('Order'));
  assert.equal(productChoiceText('rp:order:KUR-101'), 'Order KUR-101');
});

void test('orders: "I want to order this" starts an order instead of calling the owner', async () => {
  const { flow, orders } = await sampleShop({ orders: { delivery: false, pickup: true } });
  await flow.send('KUR-101');
  assert.match(await say(flow, 'I want to order this'), /Which size/);
  assert.deepEqual(flow.handoffs, []);
  // Pickup only: no question about it, and no address.
  await say(flow, 'M');
  assert.match(await say(flow, 'Checkout'), /Your name/);
  const summary = await say(flow, 'Asha');
  assert.match(summary, /Pickup by: Asha, 9800000000/);
  assert.doesNotMatch(summary, /delivery charge/);
  await say(flow, 'Send order');
  assert.equal(orders!.orders[0].fulfilment, 'pickup');
});

void test('orders: without orders switched on, wanting to order still goes to the owner', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  await flow.send('I want to order this');
  assert.deepEqual(flow.handoffs, ['retail_wants_to_order']);
});

void test('orders: a sold-out size, and more than are left', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await flow.send('order');
  assert.match(await say(flow, 'L'), /Sorry, L is sold out\. In stock: M, XL/);
  // The sizes that are left, to tap.
  assert.deepEqual(optionTitles(flow.replies().at(-1)!), ['M', 'XL']);
  assert.match(await say(flow, 'XL 3 pieces'), /Only 2 left in Navy Blue \/ XL/);
  assert.match(await say(flow, '2'), /Added: .* XL × 2: ₹2,598/);
});

void test('orders: a product that is sold out cannot be ordered', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-102');
  assert.match(await say(flow, 'I want to order this'), /Rayon Short Kurti is sold out/);
});

void test('orders: questions in between are answered, and "add this" adds the product asked about', async () => {
  const { flow, orders } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await say(flow, 'order', 'M');
  const answer = await say(flow, 'silk saree price?');
  assert.match(answer, /Peacock Silk Saree/);
  assert.doesNotMatch(answer, /Added/);
  assert.match(
    await say(flow, 'add this'),
    /Added: Peacock Silk Saree .* Free size × 1: ₹4,500\.\nOrder so far: ₹5,799/,
  );
  await say(flow, 'Checkout', 'Asha', '7 Lake View Road, Madurai', '625001');
  await say(flow, 'Send order');
  assert.equal(orders!.orders[0].items.length, 2);
  assert.equal(orders!.orders[0].subtotal, 579_900);
});

void test('orders: wrong phone-like and PIN answers are asked again', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await say(flow, 'order', 'M', 'Checkout', 'Asha', '12 Gandhi Street, Chennai');
  assert.match(await say(flow, '6000'), /Please send a 6-digit PIN code/);
  assert.match(await say(flow, '600 040'), /Please check your order/);
});

void test('orders: change keeps the items; cancel forgets the order', async () => {
  const { flow, orders } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await say(flow, 'order', 'M', 'Checkout', 'Asha', '12 Gandhi Street, Chennai', '600040');
  assert.match(await say(flow, 'Change order'), /items are kept/);
  assert.match(await say(flow, 'Cancel order'), /cancelled this order/);
  await say(flow, 'Send order');
  assert.equal(orders!.orders.length, 0);
  assert.equal(flow.conversation.botPaused, false);
});

void test('orders: a complaint in the middle of an order still goes to the owner', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await say(flow, 'order', 'M');
  await flow.send('my last parcel came damaged');
  assert.deepEqual(flow.handoffs, ['retail_complaint']);
});

void test('orders: bulk still goes to the owner', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await flow.send('I want to order 20 pieces');
  assert.deepEqual(flow.handoffs, ['retail_bulk_order']);
});

void test('orders: Hinglish and Tanglish', async () => {
  const hindi = await sampleShop({ orders: true });
  await hindi.flow.send('KUR-101');
  assert.match(await say(hindi.flow, 'yeh order karna hai'), /Blue Anarkali ka kaunsa size\?/);
  assert.match(await say(hindi.flow, 'M'), /Add kar diya/);

  const tamil = await sampleShop({ orders: true });
  await tamil.flow.send('KUR-101');
  assert.match(await say(tamil.flow, 'idhu order pannanum'), /Blue Anarkali ku endha size\?/);
  assert.match(await say(tamil.flow, 'XL'), /Add pannitten/);
  assert.match(await say(tamil.flow, 'Checkout'), /Unga peru\?/);
});

void test('orders: an item that sold out before Send is taken out, the rest kept', async () => {
  const shop = await sampleShop({ orders: true });
  const { flow, orders, service } = shop;
  await flow.send('KUR-101');
  await say(flow, 'order', 'XL', 'Checkout', 'Asha', '12 Gandhi Street, Chennai', '600040');
  const xl = await stockOf(shop, 'KUR-101', 'XL');
  await service.setStock(shop.shop, shop.anarkali.id, [{ variantId: xl!.id, count: 0 }]);
  assert.match(await say(flow, 'Send order'), /just sold out[\s\S]*Your order is empty/);
  assert.equal(orders!.orders.length, 0);
});

// ── The shop's side ───────────────────────────────────────────────────────

async function placed(policy: object = {}) {
  const shop = await sampleShop({ orders: { ...BOTH, upiId: 'meena@okicici', ...policy } });
  await shop.flow.send('KUR-101');
  await say(shop.flow, 'order', 'XL', 'add more', 'silk saree', 'add this');
  await say(shop.flow, 'Checkout', 'Delivery', 'Asha', '12 Gandhi Street, Chennai', '600040');
  await say(shop.flow, 'Send order');
  const order = shop.orders!.orders[0];
  assert.ok(order, 'order placed');
  return { ...shop, order };
}

const staff = { type: 'staff' as const, id: 'u1' };

void test('orders: confirming takes the pieces from the count; cancelling puts them back', async () => {
  const shop = await placed();
  assert.equal((await stockOf(shop, 'KUR-101', 'XL'))!.count, 2);
  const { order } = await shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff, {
    deliveryCharge: 6_000,
  });
  assert.equal(order.status, 'confirmed');
  assert.equal(order.subtotal, 579_900);
  assert.equal(order.total, 585_900);
  assert.equal((await stockOf(shop, 'KUR-101', 'XL'))!.count, 1);
  // The saree's pieces are not counted: it stays in stock.
  assert.equal((await stockOf(shop, 'SAR-101', 'Free size'))?.inStock ?? true, true);

  await shop.orders!.service.decide(shop.shop, shop.order.id, 'cancel', staff);
  assert.equal((await stockOf(shop, 'KUR-101', 'XL'))!.count, 2);
});

void test('orders: a partial confirm, and what the customer is told', async () => {
  const shop = await placed();
  const { order } = await shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff, {
    quantities: [1, 0],
    deliveryCharge: 6_000,
  });
  assert.equal(order.total, 135_900);
  const text = orderDecisionText(order, 'Meena Fashions', shop.shop.orderPolicy!, null)!;
  assert.match(text, /Meena Fashions confirmed your order ORD-1001:/);
  assert.match(text, /• Blue Anarkali \(KUR-101\), Navy Blue \/ XL × 1: ₹1,299/);
  assert.match(text, /Not available: Peacock Silk Saree .* × 1: ₹4,500/);
  assert.match(text, /Delivery: ₹60\nTotal: ₹1,359/);
  assert.match(text, /Please pay ₹1,359 to UPI ID meena@okicici/);
});

void test('orders: confirming needs one item kept, and enough stock', async () => {
  const shop = await placed();
  await assert.rejects(
    shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff, { quantities: [0, 0] }),
    /Keep at least one item/,
  );
  const xl = await stockOf(shop, 'KUR-101', 'XL');
  await shop.service.setStock(shop.shop, shop.anarkali.id, [{ variantId: xl!.id, count: 0 }]);
  await assert.rejects(
    shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff),
    /Not enough left of Blue Anarkali/,
  );
  assert.equal(shop.orders!.orders[0].status, 'requested');
});

void test('orders: two people deciding at once: one wins, stock moves once', async () => {
  const shop = await placed();
  const results = await Promise.allSettled([
    shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff),
    shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await stockOf(shop, 'KUR-101', 'XL'))!.count, 1);
});

void test('orders: rejecting and expiring change no stock; the customer hears in their language', async () => {
  const shop = await placed();
  const { order } = await shop.orders!.service.decide(shop.shop, shop.order.id, 'reject', staff, {
    note: 'Out of this colour',
  });
  assert.equal((await stockOf(shop, 'KUR-101', 'XL'))!.count, 2);
  assert.match(
    orderDecisionText(order, 'Meena', DEFAULT_ORDER_POLICY, 'Out of this colour')!,
    /could not take your order ORD-1001\.\nNote from the shop: Out of this colour/,
  );
  assert.match(
    orderDecisionText(
      { ...order, status: 'expired', language: 'hinglish' },
      'Meena',
      DEFAULT_ORDER_POLICY,
      null,
    )!,
    /time pe confirm nahi/,
  );
});

void test('orders: the sweep reminds the shop after 2 hours, and expires after 12', async () => {
  const shop = await placed();
  const service = shop.orders!.service;
  const created = shop.order.createdAt.getTime();
  assert.equal((await service.remindDue(new Date(created + 3_600_000))).length, 0);
  assert.equal((await service.remindDue(new Date(created + 2 * 3_600_000 + 1))).length, 1);
  assert.equal((await service.remindDue(new Date(created + 3 * 3_600_000))).length, 0);
  assert.deepEqual(
    shop.orders!.emails.map((email) => email.kind),
    ['new', 'reminder'],
  );
  assert.equal((await service.expireDue(new Date(created + 11 * 3_600_000))).length, 0);
  const expired = await service.expireDue(new Date(created + 12 * 3_600_000 + 1_000));
  assert.equal(expired[0]?.order.status, 'expired');
});

void test('orders: mark paid only once confirmed', async () => {
  const shop = await placed();
  await assert.rejects(
    shop.orders!.service.markPaid(shop.shop, shop.order.id, true, 'u1'),
    /confirmed/,
  );
  await shop.orders!.service.decide(shop.shop, shop.order.id, 'confirm', staff);
  const paid = await shop.orders!.service.markPaid(shop.shop, shop.order.id, true, 'u1');
  assert.ok(paid.paidAt);
});

// ── Pure rules ────────────────────────────────────────────────────────────

void test('orders: who may move an order where', () => {
  assert.deepEqual(orderTransition('confirm', 'requested', 'staff'), {
    ok: true,
    to: 'confirmed',
    stock: 'take',
  });
  assert.equal(orderTransition('confirm', 'requested', 'customer').ok, false);
  assert.equal(orderTransition('confirm', 'confirmed', 'staff').ok, false);
  assert.equal(orderTransition('expire', 'requested', 'staff').ok, false);
  assert.equal(orderTransition('expire', 'confirmed', 'system').ok, false);
  assert.deepEqual(orderTransition('cancel', 'confirmed', 'staff'), {
    ok: true,
    to: 'cancelled',
    stock: 'give_back',
  });
  assert.equal(orderTransition('cancel', 'confirmed', 'customer').ok, false);
  assert.equal(orderTransition('complete', 'requested', 'staff').ok, false);
  assert.equal(orderTransition('reject', 'confirmed', 'staff').ok, false);
});

void test('orders: codes, kept quantities, and reading details', () => {
  assert.equal(nextNumber(null), 1001);
  assert.equal(nextNumber(1041), 1042);
  assert.equal(nextNumber(7), 1001);
  const item = { quantity: 3 } as OrderItem;
  assert.deepEqual(
    confirmedItems([item, item, item], [5, -1, 2]).map((i) => i.confirmedQuantity),
    [3, 0, 2],
  );
  assert.equal(phoneIn('+91 98765 43210'), '9876543210');
  assert.equal(phoneIn('09876543210'), '9876543210');
  assert.equal(phoneIn('12345 67890'), null);
  assert.equal(pinIn('Chennai 600040'), '600040');
  assert.equal(pinIn('060004'), null);
  assert.equal(quantityIn('2 pieces'), 2);
  assert.equal(quantityIn('M'), null);
  assert.equal(quantityIn('3', ['28', '30']), 3);
  assert.equal(quantityIn('30', ['28', '30']), null);
  assert.equal(nameIn('Asha R'), 'Asha R');
  assert.equal(nameIn('my name is Priya'), 'Priya');
  assert.equal(nameIn('what is the price?'), null);
  assert.equal(nameIn('hi'), null);
});

void test('orders: the shop email says what was ordered and how long is left', () => {
  const base = {
    shopName: 'REBEL',
    code: 'ORD-1001',
    customer: 'Asha <b>',
    channel: 'instagram',
    fulfilment: 'delivery' as const,
    items: ['Blue Anarkali (KUR-101), Navy Blue / XL × 1: ₹1,299'],
    subtotal: '₹1,299',
    expiresIn: '12 hours',
    ordersUrl: 'https://app.test/orders',
  };
  const fresh = renderOrderEmail({ ...base, kind: 'new' });
  assert.equal(fresh.subject, 'New order ORD-1001 — ₹1,299 — REBEL');
  assert.match(fresh.text, /Asha <b> sent order ORD-1001 on Instagram \(delivery\)/);
  assert.match(fresh.text, /within 12 hours.*Add the delivery charge/s);
  assert.match(fresh.html, /Asha &lt;b&gt;/);
  assert.doesNotMatch(fresh.html, /<b>/);
  const reminder = renderOrderEmail({ ...base, kind: 'reminder', expiresIn: '10 hours' });
  assert.equal(reminder.subject, 'Waiting for you: order ORD-1001 — REBEL');
  assert.ok(orderEmailSchema.safeParse({ ...base, kind: 'new' }).success);
});

void test('orders: "add more" in the customer\'s own words keeps the order going', async () => {
  for (const words of ['aur add karna hai', 'I want to add more', 'innum onnu venum', 'one more']) {
    const { flow } = await sampleShop({ orders: true });
    await flow.send('KUR-101');
    await flow.send('order');
    await flow.send('XL');
    assert.match(
      await say(flow, words),
      /Sure\. Send a product code|Zaroor\. Product code|Sari\. Product code/,
      words,
    );
    assert.deepEqual(flow.handoffs, [], words);
  }
});

void test('orders: after "add more", a code goes straight to choosing it; checkout still works', async () => {
  const { flow } = await sampleShop({ orders: true });
  await flow.send('KUR-101');
  await flow.send('order');
  await flow.send('XL');
  await flow.send('add more');
  assert.match(await say(flow, 'SAR-101'), /Which size|Added:/);
  const again = await sampleShop({ orders: true });
  await again.flow.send('KUR-101');
  await again.flow.send('order');
  await again.flow.send('XL');
  await again.flow.send('add more');
  // A question about the kurti just added is not a second one.
  assert.doesNotMatch(await say(again.flow, 'price?'), /Which size/);
  assert.match(await say(again.flow, 'checkout'), /Your name/);
});

void test('a tapped card button keeps the language of the card (it says "Sizes", not English)', async () => {
  const tamil = await sampleShop({ orders: true });
  await tamil.flow.send('KUR-101 evlo?');
  assert.match(await say(tamil.flow, 'Sizes KUR-101'), /Stock la iruku:/);
  const hindi = await sampleShop({ orders: true });
  await hindi.flow.send('KUR-101 kitne ka hai?');
  assert.match(await say(hindi.flow, 'Sizes KUR-101'), /Stock mein:/);
  // Typed English after a Tanglish card is English.
  assert.match(await say(tamil.flow, 'what sizes do you have?'), /Available|Sizes in stock/);
});
