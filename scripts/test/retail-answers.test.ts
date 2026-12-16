/**
 * What a shop's assistant answers, to whom it hands over, and that it never
 * states a price, size or count the shop did not enter.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planRich, readContentPayload, type ContentPayload } from '../../src/channels/rich';
import { INSTAGRAM_RICH_LIMITS } from '../../src/instagram/adapter';
import { instagramRichPayload } from '../../src/instagram/transport';
import { languageOf, replyLanguage } from '../../src/retail/language';
import { matchProducts } from '../../src/retail/product-match';
import { productChoiceText } from '../../src/retail/product-choice';
import { numbersAreKnown } from '../../src/retail/shop-answer';
import { WHATSAPP_RICH_LIMITS } from '../../src/whatsapp/adapter';
import { business } from './support/flow-harness';
import { PHOTO, productInput, sizes } from './support/fake-catalogue';
import { lastReply, sampleShop } from './support/sample-shop';
import { SHOP_MESSAGES } from './support/shop-messages';

const ASKS = /Which product|Kaunsa product|Endha product/;

for (const { say, after = [], expect, has = [], not = [] } of SHOP_MESSAGES) {
  void test(`"${[...after, say].join('" → "')}" → ${expect}`, async () => {
    const { flow } = await sampleShop();
    for (const earlier of after) await flow.send(earlier);
    const before = { calls: flow.calls.length, handoffs: flow.handoffs.length };
    const sent = flow.replies().length;
    await flow.send(say);

    assert.equal(flow.replies().length, sent + 1, 'exactly one reply');
    const { text } = lastReply(flow);
    const calls = flow.calls.slice(before.calls);
    const handoffs = flow.handoffs.slice(before.handoffs);

    if (expect.startsWith('handoff:')) {
      assert.deepEqual(handoffs, [`retail_${expect.slice('handoff:'.length)}`]);
      assert.equal(flow.conversation.botPaused, true);
      assert.doesNotMatch(text, /₹|\d/, 'a handover promises nothing');
    } else {
      assert.deepEqual(handoffs, []);
      assert.equal(flow.conversation.botPaused, false);
    }
    assert.equal(ASKS.test(text), expect === 'ask');
    if (expect === 'info') assert.equal(flow.attention.length, 1, 'left for the owner');
    else assert.deepEqual(calls, [], 'no model and no search');

    for (const pattern of has) assert.match(text, pattern);
    for (const pattern of not) assert.doesNotMatch(text, pattern);
    // Price safety: only prices the shop saved.
    for (const amount of text.match(/₹[\d,.]*\d/g) ?? []) {
      assert.ok(['₹1,450', '₹1,299', '₹4,500'].includes(amount), `${amount} is a saved price`);
    }
  });
}

void test('once handed over, the assistant stays silent', async () => {
  const { flow } = await sampleShop();
  await flow.send('Talk to shop');
  await flow.send('KUR-101 price?');
  assert.equal(flow.replies().length, 1);
});

void test('a question for the owner does not silence the assistant', async () => {
  const { flow } = await sampleShop();
  await flow.send('COD hai kya?');
  assert.deepEqual(flow.attention, ['COD hai kya?']);
  await flow.send('KUR-101 price?');
  assert.match(lastReply(flow).text, /₹1,299/);
});

void test("shop info is answered from the shop's text, in the customer's language", async () => {
  const { flow } = await sampleShop({
    info: 'Cash on delivery is available up to ₹3,000. Shipping is ₹80.',
    shopModel: () => ({ answered: true, reply: 'Haan ji, COD ₹3000 tak available hai.' }),
  });
  await flow.send('COD hai kya?');
  assert.equal(lastReply(flow).text, 'Haan ji, COD ₹3000 tak available hai.');
  assert.deepEqual(flow.attention, []);
  assert.match(flow.prompts[0], /Hinglish/);
  assert.match(flow.prompts[0], /Shipping is ₹80/);
  assert.doesNotMatch(flow.prompts[0], /hotel/i);
});

void test('an invented number, a failed model and a bad answer are never sent', async () => {
  for (const shopModel of [
    () => ({ answered: true, reply: 'Yes, COD up to ₹5,000.' }),
    () => {
      throw new Error('provider down');
    },
    () => ({ nonsense: true }),
  ]) {
    const { flow } = await sampleShop({ info: 'COD is available up to ₹3,000.', shopModel });
    await flow.send('COD hai kya?');
    assert.match(lastReply(flow).text, /check/);
    assert.deepEqual(flow.attention, ['COD hai kya?']);
    assert.deepEqual(flow.handoffs, []);
  }
  assert.ok(numbersAreKnown('Within 3 days, ₹1450.', 'Return in 3 days. Fee 1,450.'));
  assert.ok(!numbersAreKnown('Within 7 days.', 'Return in 3 days.'));
});

void test('product details come from what the owner typed, without price or stock', async () => {
  const { flow } = await sampleShop({
    shopModel: () => ({ answered: true, reply: 'Yes, an unstitched blouse piece is included.' }),
  });
  await flow.send('SAR-101');
  await flow.send('blouse piece included?');
  assert.match(lastReply(flow).text, /unstitched blouse/);
  assert.match(flow.prompts[0], /Blouse piece: Included, unstitched/);
  assert.doesNotMatch(flow.prompts[0], /4,?500/);
});

// ── Photos, stories and buttons ─────────────────────────────────────────

void test('a photo gets one request for the code, then the owner', async () => {
  const { flow } = await sampleShop();
  const photo = { kind: 'media' as const, rawType: 'image', mediaType: 'image' };
  await flow.send(null, photo);
  assert.match(lastReply(flow).text, /can't open photos/);
  await flow.send(null, photo);
  assert.deepEqual(flow.handoffs, ['retail_product_unclear']);
});

void test('a photo is not taken for the product discussed before', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  await flow.send(null, { kind: 'media', rawType: 'image', mediaType: 'image' });
  assert.match(lastReply(flow).text, /can't open photos/);
});

void test('a story reply with words is answered; an emoji or a mention is not', async () => {
  const { flow } = await sampleShop();
  const story = { kind: 'story' as const, rawType: 'story_reply' };
  await flow.send('Price?', story);
  assert.match(lastReply(flow).text, ASKS);
  await flow.send('😍', story);
  await flow.send('look!', { kind: 'story', rawType: 'story_mention' });
  assert.equal(flow.replies().length, 1);
});

void test('a hotel still keeps story replies for staff', async () => {
  const { createFlow } = await import('./support/flow-harness');
  const flow = createFlow(business());
  flow.returning();
  await flow.send('Price?', { kind: 'story', rawType: 'story_reply' });
  assert.equal(flow.replies().length + flow.queued.length, 0);
});

void test('the card: one WhatsApp message, two on Instagram, buttons that keep their product', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  const { text, payload } = lastReply(flow);
  const content = readContentPayload(payload) as ContentPayload;
  assert.equal(content.kind, 'product');

  const whatsapp = planRich(content, text, WHATSAPP_RICH_LIMITS);
  assert.equal(whatsapp?.messages.length, 1);
  const [photo] = whatsapp.messages;
  assert.ok(photo.kind === 'photoButton');
  assert.equal(photo.body, text);
  assert.ok(photo.imageUrl.includes(PHOTO));
  assert.deepEqual(
    photo.buttons.map((button) => button.title),
    ['Sizes', 'Talk to shop'],
  );
  assert.ok(photo.buttons.every((button) => button.title.length <= 20));

  const instagram = planRich(content, text, INSTAGRAM_RICH_LIMITS);
  assert.deepEqual(
    instagram?.messages.map((message) => message.kind),
    ['text', 'cards'],
  );
  const card = instagram.messages[1];
  assert.ok(card.kind === 'cards');
  assert.match(JSON.stringify(instagramRichPayload(card)), /rp:sizes:KUR-101.*rp:shop:KUR-101/);

  // After another product was shown, the first card's button still means KUR-101.
  await flow.send('SAR-101');
  await flow.send('Sizes', { choiceId: 'rp:sizes:KUR-101' });
  assert.match(lastReply(flow).text, /KUR-101/);
  await flow.send('Talk to shop', { choiceId: 'rp:shop:KUR-101' });
  assert.deepEqual(flow.handoffs, ['retail_customer_asked']);
  assert.equal(productChoiceText('c1'), null);
});

void test('a product without a photo is sent as text with the same choices', async () => {
  const { flow } = await sampleShop();
  await flow.send('SAR-101');
  const { payload } = lastReply(flow);
  assert.equal(payload.content, undefined);
  assert.deepEqual(
    payload.options?.map((option) => option.value),
    ['Sizes SAR-101', 'Talk to shop'],
  );
});

// ── Which product ───────────────────────────────────────────────────────

void test('a hidden product is never mentioned', async () => {
  const { flow, service, shop, anarkali } = await sampleShop();
  await service.update(shop, anarkali.id, { active: false });
  await flow.send('KUR-101 price?');
  assert.doesNotMatch(lastReply(flow).text, /₹|Anarkali/);
});

void test('names: the longest wins, and two equal ones are not guessed between', () => {
  const item = (id: string, name: string) => ({ id, codeKey: `KUR${id}`, name });
  const list = [item('101', 'Blue Kurti'), item('102', 'Dark Blue Kurti'), item('103', 'Kurti')];
  const ids = (text: string, from = list) => matchProducts(text, from).products.map((p) => p.id);
  assert.deepEqual(ids('dark blue kurti price'), ['102']);
  assert.deepEqual(ids('blue kurti price'), ['101']);
  assert.deepEqual(ids('a kurti please'), []);
  assert.deepEqual(ids('kurti'), ['103']);
  assert.deepEqual(ids('blue kurti', [item('1', 'Blue Kurti'), item('2', 'blue  kurti')]), []);
});

void test('the language follows the customer, then the earlier messages, then English', () => {
  assert.equal(languageOf('KUR-101 price?'), null);
  assert.equal(replyLanguage('KUR-101 price?', ['andha blue kurti iruka']), 'tanglish');
  assert.equal(replyLanguage('What is the price?', ['kitna hai']), 'en');
  assert.equal(replyLanguage('KUR-101'), 'en');
  assert.equal(languageOf('இது எவ்வளவு'), 'tanglish');
  assert.equal(languageOf('यह कितने का है'), 'hinglish');
});

void test('sold out with nothing similar in stock suggests nothing', async () => {
  const { flow, service, shop, anarkali } = await sampleShop();
  await service.update(shop, anarkali.id, {
    variants: sizes('M').map((variant) => ({ ...variant, inStock: false })),
  });
  await service.create(shop, productInput({ name: 'Hidden One', active: false }));
  await flow.send('KUR-102');
  assert.match(lastReply(flow).text, /sold out\.$/);
});

void test('colours that come in different sizes are listed once, with their sizes', async () => {
  const { flow, service, shop, anarkali } = await sampleShop();
  await service.update(shop, anarkali.id, {
    variants: [
      { colour: 'Navy Blue', size: 'M' },
      { colour: 'Red', size: 'M' },
      { colour: 'Red', size: 'S' },
    ],
  });
  await flow.send('KUR-101');
  assert.match(lastReply(flow).text, /Sizes: Navy Blue \(M\), Red \(M, S\)$/);
  await flow.send('what sizes?');
  assert.match(lastReply(flow).text, /Available: Navy Blue \(M\), Red \(M, S\)\.$/);
  await flow.send('is it available?');
  assert.match(lastReply(flow).text, /available\. Sizes: Navy Blue \(M\), Red \(M, S\)\.$/);
});

void test("shoe sizes, ages and the shop's own words are understood", async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'footwear', true);
  await service.switchType(shop, 'boys', true);
  await service.create(
    shop,
    productInput({ type: 'footwear', name: 'Gold Juttis', variants: sizes('7', '8') }),
  );
  await service.create(
    shop,
    productInput({ type: 'boys', name: 'Festive Set', variants: sizes('4-5 years', '5-6 years') }),
  );
  const { id } = await service.createType(shop, {
    name: 'Belt',
    prefix: 'BEL',
    sizes: ['Free size'],
    chart: false,
  });
  await service.create(
    shop,
    productInput({ type: id, name: 'Leather One', variants: sizes('Free size') }),
  );
  const says = async (text: string) => {
    await flow.send(text);
    return lastReply(flow).text;
  };

  assert.match(await says('FOO-101 size 8?'), /^Yes, 8 is available/);
  assert.match(await says('size 9 iruka?'), /varadhu.*7, 8/);
  assert.match(await says('7 available?'), /7 (is )?available/);

  assert.match(await says('BOY-101'), /Festive Set/);
  assert.match(await says('5 saal ke liye hai?'), /5-6 years available/);
  assert.match(await says('4 years'), /4-5 years/);
  assert.match(await says('9 years size?'), /4-5 years, 5-6 years/);

  assert.match(await says('BEL-101 price?'), /₹1,450/);
  assert.deepEqual(flow.handoffs, []);
});

void test("a shop's own type name asks for the product, not for the owner", async () => {
  const { flow, service, shop } = await sampleShop();
  const { id } = await service.createType(shop, {
    name: 'Belt',
    prefix: 'BEL',
    sizes: ['Free size'],
    chart: false,
  });
  await service.create(shop, productInput({ type: id, name: 'Leather One' }));
  await flow.send('do you have belts?');
  assert.match(lastReply(flow).text, ASKS);
});

void test('a chest measurement is answered as chest', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  await flow.send('chest 40');
  assert.match(lastReply(flow).text, /chest 40/i);
  assert.doesNotMatch(lastReply(flow).text, /bust/i);
});
