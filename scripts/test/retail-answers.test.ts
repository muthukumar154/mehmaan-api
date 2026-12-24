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
import { PHOTO, PHOTO_2, productInput, sizes } from './support/fake-catalogue';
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
    // Price safety: only prices the shop saved, or the customer's own budget.
    const theirs = (say.match(/\d[\d,]*/g) ?? []).map((amount) => amount.replace(/,/g, ''));
    for (const amount of text.match(/₹[\d,.]*\d/g) ?? []) {
      assert.ok(
        ['₹1,450', '₹1,299', '₹4,500'].includes(amount) ||
          theirs.includes(amount.replace(/[₹,]/g, '')),
        `${amount} is a saved price`,
      );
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
    shopModel: () => ({ answered: 'all', reply: 'Haan ji, COD ₹3000 tak available hai.' }),
  });
  await flow.send('COD hai kya?');
  assert.equal(lastReply(flow).text, 'Haan ji, COD ₹3000 tak available hai.');
  assert.deepEqual(flow.attention, []);
  assert.match(flow.prompts[0], /Hinglish/);
  assert.match(flow.prompts[0], /Shipping is ₹80/);
  assert.doesNotMatch(flow.prompts[0], /hotel/i);
});

void test('half an answer is sent, and the rest is left for the owner', async () => {
  const { flow } = await sampleShop({
    shopModel: () => ({ answered: 'some', reply: 'It is silk.' }),
  });
  await flow.send('SAR-101');
  await flow.send('is it pure silk? will it fade after washing?');
  assert.equal(
    lastReply(flow).text,
    "It is silk. I'll check the rest with Meena Fashions and confirm it here.",
  );
  assert.deepEqual(flow.attention, ['is it pure silk? will it fade after washing?']);
  assert.deepEqual(flow.handoffs, []);
  assert.equal(flow.conversation.botPaused, false);
});

void test('the one that fits but is sold out in that colour is named and comes first', async () => {
  const { flow, service, shop } = await sampleShop();
  const saree = (name: string, occasion: string, price: number, red: boolean, other = 'Blue') =>
    service.create(
      shop,
      productInput({
        type: 'saree',
        name,
        price,
        attributes: { occasion },
        variants: [
          { colour: 'Red', size: 'Free size', inStock: red },
          { colour: other, size: 'Free size' },
        ],
      }),
    );
  await saree('Brocade Saree', 'Wedding', 549_900, false);
  await saree('Cotton Saree', 'Daily wear', 114_900, true);
  await saree('Bridal Saree', 'Wedding', 999_900, false);

  await flow.send('red saree for wedding under 6000');
  const { text } = lastReply(flow);
  assert.match(text, /^Sorry, Brocade Saree \(SAR-102\) is sold out in Red\. You may like these/);
  assert.match(text, /\n• Brocade Saree/);
  assert.match(text, /Cotton Saree · SAR-103 · ₹1,149 · Red/);

  // Red is there when nothing else is asked for.
  await flow.send('red saree');
  assert.doesNotMatch(lastReply(flow).text, /sold out/);
});

void test('the model cannot hand over a plain question about the shop', async () => {
  for (const question of [
    'What is your exchange policy?',
    'Is COD available?',
    'return policy enna?',
    'shipping charge kitna hai',
  ]) {
    const { flow } = await sampleShop({
      info: 'The shop is in Madurai.',
      shopModel: () => ({ answered: 'none', reply: '', needsOwner: true }),
    });
    await flow.send(question);
    assert.deepEqual(flow.handoffs, [], question);
    assert.equal(flow.conversation.botPaused, false);
    assert.deepEqual(flow.attention, [question], 'the owner still sees it');
    await flow.send('KUR-101 price?');
    assert.match(lastReply(flow).text, /₹1,299/, 'the assistant still answers');
  }

  const { flow } = await sampleShop({
    info: 'Exchange within 3 days.',
    shopModel: () => ({ answered: 'all', reply: 'Exchange within 3 days.', needsOwner: true }),
  });
  await flow.send('What is your exchange policy?');
  assert.equal(lastReply(flow).text, 'Exchange within 3 days.');
  assert.deepEqual(flow.handoffs, []);
  assert.deepEqual(flow.attention, []);
});

void test('the model still hands over what went wrong in words no rule knows', async () => {
  for (const message of ['the delivery man was rude to me', 'why was my delivery man so rude?']) {
    const { flow } = await sampleShop({
      info: 'The shop is in Madurai.',
      shopModel: () => ({ answered: 'none', reply: '', needsOwner: true }),
    });
    await flow.send(message);
    assert.deepEqual(flow.handoffs, ['retail_customer_asked'], message);
    assert.equal(flow.conversation.botPaused, true);
  }
});

void test('an invented number, a failed model and a bad answer are never sent', async () => {
  for (const shopModel of [
    () => ({ answered: 'all', reply: 'Yes, COD up to ₹5,000.' }),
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
    shopModel: () => ({ answered: 'all', reply: 'Yes, an unstitched blouse piece is included.' }),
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
  assert.match(lastReply(flow).text, /can't tell which product/);
  await flow.send(null, photo);
  assert.deepEqual(flow.handoffs, ['retail_product_unclear']);
});

void test('a photo is not taken for the product discussed before', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  await flow.send(null, { kind: 'media', rawType: 'image', mediaType: 'image' });
  assert.match(lastReply(flow).text, /can't tell which product/);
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

void test("a shop's own type name finds its products", async () => {
  const { flow, service, shop } = await sampleShop();
  const { id } = await service.createType(shop, {
    name: 'Belt',
    prefix: 'BEL',
    sizes: ['Free size'],
    chart: false,
  });
  await service.create(shop, productInput({ type: id, name: 'Leather One' }));
  await flow.send('do you have belts?');
  assert.match(lastReply(flow).text, /Leather One \(BEL-101\)/);
});

void test('plain white is not "White and Green"', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'footwear', true);
  await service.create(
    shop,
    productInput({
      type: 'footwear',
      name: 'Casual Sneakers',
      variants: [
        { colour: 'White', size: '8' },
        { colour: 'White', size: '9', inStock: false },
        { colour: 'White and Green', size: '9' },
      ],
    }),
  );
  const says = async (text: string) => {
    await flow.send(text);
    return lastReply(flow).text;
  };
  await says('FOO-101');
  assert.match(await says('White size 9 available?'), /^Sorry, White \/ 9 is sold out/);
  assert.match(await says('White and Green size 9?'), /^Yes, White and Green \/ 9 is available/);
  assert.match(await says('white size 8?'), /^Yes, White \/ 8 is available\.$/);
  // Not said exactly: the reply names the real colour.
  assert.match(await says('green available?'), /Colours: White and Green/);
});

void test('many matches: five are shown with the count, sold out and hidden ones never', async () => {
  const { flow, service, shop } = await sampleShop();
  for (let index = 1; index <= 6; index += 1) {
    await service.create(
      shop,
      productInput({
        name: `Cotton Kurti ${index}`,
        variants: [{ colour: 'Red', size: 'M' }],
      }),
    );
  }
  await service.create(shop, productInput({ name: 'Secret Kurti', active: false }));
  await flow.send('show me red kurtis');
  const { text, payload } = lastReply(flow);
  assert.match(text, /^Here are 5 of 6\./);
  assert.equal(payload.options?.length, 5);
  assert.doesNotMatch(text, /Secret|Rayon|Anarkali/);
  assert.deepEqual(flow.handoffs, []);
});

/** KUR-103 to KUR-106 next to the sample shop's one kurti in stock. */
async function kurtiShop() {
  const sample = await sampleShop();
  const kurti = (name: string, price: number, colour: string, fabric: string, ...from: string[]) =>
    sample.service.create(
      sample.shop,
      productInput({
        name,
        price,
        attributes: { fabric },
        variants: from.map((size) => ({ colour, size })),
      }),
    );
  await kurti('Ikat Kurti', 69_900, 'Blue', 'Cotton', 'M', 'L');
  await kurti('Office Kurti', 89_900, 'Black', 'Rayon', 'M', 'XL');
  await kurti('Festive Kurti', 249_900, 'Blue', 'Silk', 'XL');
  await kurti('Printed Kurti', 94_900, 'Red', 'Cotton', 'S', 'M');
  const says = async (text: string) => {
    await sample.flow.send(text);
    return lastReply(sample.flow).text;
  };
  return { ...sample, says };
}

const codesIn = (text: string) =>
  [...new Set(text.match(/[A-Z]{3}-\d{3}/g) ?? [])].sort().join(' ');

void test('a budget, colour or size after a list narrows that list', async () => {
  const { flow, says } = await kurtiShop();
  assert.equal(codesIn(await says('Show me kurtis')), 'KUR-101 KUR-103 KUR-104 KUR-105 KUR-106');
  assert.equal(codesIn(await says('under 1000')), 'KUR-103 KUR-104 KUR-106');
  // Added to the budget, not instead of it.
  assert.equal(codesIn(await says('size M')), 'KUR-103 KUR-104 KUR-106');
  assert.equal(codesIn(await says('cotton')), 'KUR-103 KUR-106');
  // One left: its card, and then it is the product being discussed.
  assert.match(await says('blue'), /^Yes, Blue \/ M is available[^]*Ikat Kurti \(KUR-103\)/);
  assert.match(await says('price?'), /^Ikat Kurti \(KUR-103\) is ₹699/);
  assert.deepEqual(flow.handoffs, []);
  assert.deepEqual(flow.attention, []);
  assert.deepEqual(flow.calls, [], 'no model and no search');
});

void test('the newest colour, size and budget replace the earlier ones', async () => {
  const { says } = await kurtiShop();
  await says('blue kurtis');
  assert.equal(codesIn(await says('under 2000')), 'KUR-101 KUR-103');
  assert.equal(codesIn(await says('under 3000')), 'KUR-101 KUR-103 KUR-105');
  assert.match(await says('black iruka?'), /KUR-104/);

  const other = await kurtiShop();
  await other.says('kurtis XL');
  assert.equal(codesIn(await other.says('M')), 'KUR-101 KUR-103 KUR-104 KUR-106');
  // Just an amount, as an answer to "tell me a budget".
  assert.equal(codesIn(await other.says('₹1,000')), 'KUR-103 KUR-104 KUR-106');
  // Another kind of product is a new search.
  assert.equal(codesIn(await other.says('show me sarees')), 'SAR-101');
});

void test('what is not a wish about the list is not taken for one', async () => {
  const { flow, says } = await kurtiShop();
  // Before any list, a budget is a search of the whole shop.
  assert.equal(codesIn(await says('under 1000')), 'KUR-103 KUR-104 KUR-106');
  await says('Show me kurtis');
  assert.match(await says('price?'), ASKS);
  // Still the same list after that.
  assert.equal(codesIn(await says('under 1000')), 'KUR-103 KUR-104 KUR-106');
  await says('KUR-104');
  assert.match(await says('blue?'), /^Sorry, this one doesn't come in Blue/);
  assert.deepEqual(flow.handoffs, []);
});

void test('a colour the shop never wrote down is not denied', async () => {
  const { flow, service, shop, says } = await kurtiShop();
  await service.create(shop, productInput({ name: 'Plain Kurti', variants: sizes('M') }));
  await says('Show me kurtis');
  const text = await says('green');
  assert.match(text, /not sure about Green/);
  assert.match(text, /KUR-/);
  assert.deepEqual(flow.handoffs, []);
});

void test('a tote is a bag, though its name does not say so', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'bag', true);
  const bag = (name: string, item: string, inStock: boolean) =>
    productInput({
      type: 'bag',
      name,
      attributes: { item },
      variants: [{ colour: 'Black', size: 'Free size', inStock }],
    });
  await service.create(shop, bag('Laptop Tote', 'Tote', true));
  await service.create(shop, bag('Quilted Sling Bag', 'Sling bag', false));
  await flow.send('black bag chahiye');
  assert.match(lastReply(flow).text, /Laptop Tote \(BAG-101\)/);
  assert.doesNotMatch(lastReply(flow).text, /Sling/);
});

void test('while a saree is open, a described saree is a new search', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.create(
    shop,
    productInput({
      type: 'saree',
      name: 'Organza Saree',
      price: 299_900,
      attributes: { fabric: 'Organza' },
      variants: [
        { colour: 'Mint Green', size: 'Free size' },
        { colour: 'Black', size: 'Free size', inStock: false },
      ],
    }),
  );
  const says = async (text: string) => {
    await flow.send('SAR-102');
    await flow.send(text);
    return lastReply(flow).text;
  };
  assert.match(await says('silk saree under 5000'), /Peacock Silk Saree \(SAR-101\)/);
  assert.match(await says('silk saree'), /SAR-101/);
  assert.match(await says('saree under 3000'), /SAR-102/);
  // About the open one.
  assert.match(await says('saree price?'), /^Organza Saree \(SAR-102\) is ₹2,999/);
  assert.match(await says('black saree?'), /^Sorry, Black is sold out/);
  assert.doesNotMatch(await says('saree silk ah?'), /SAR-101/);
  assert.doesNotMatch(await says('is this a silk saree?'), /SAR-101/);
});

void test('real bags come before a wallet', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'bag', true);
  const bag = (name: string, item: string) =>
    productInput({
      type: 'bag',
      name,
      attributes: { item },
      variants: [{ colour: 'Black', size: 'Free size' }],
    });
  for (const [name, item] of [
    ['Zip Wallet', 'Wallet'],
    ['Laptop Tote', 'Tote'],
    ['Coin Wallet', 'Wallet'],
  ]) {
    await service.create(shop, bag(name, item));
  }
  await flow.send('black bag');
  assert.equal(lastReply(flow).payload.options?.[0].title, 'BAG-102');
  await flow.send('wallets');
  assert.doesNotMatch(lastReply(flow).text, /Tote/);
});

void test('the customer is told when the photo may show another colour', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'bag', true);
  const bag = (name: string, photoFileIds: string[]) =>
    productInput({
      type: 'bag',
      name,
      photoFileIds,
      variants: [
        { colour: 'Natural', size: 'Free size' },
        { colour: 'Black', size: 'Free size' },
      ],
    });
  await service.create(shop, bag('Canvas Bag', [PHOTO]));
  const says = async (text: string) => {
    await flow.send(text);
    return lastReply(flow).text;
  };
  assert.match(await says('black bag'), /Black is available.*The photo may show another colour\./);
  assert.doesNotMatch(await says('natural bags'), /photo/i);
  assert.doesNotMatch(await says('bags'), /photo/i);
  await service.create(shop, bag('Jute Bag', []));
  assert.match(await says('black bags'), /in stock:\nSome photos may show another colour\.\n•/);
  assert.match(await says('black bags dikhao'), /Kuch photos doosre colour ki/);
  // Without a photo there is nothing to explain.
  assert.doesNotMatch(await says('BAG-102 black'), /photo/i);
});

void test('the photo in the colour asked for is sent', async () => {
  const { flow, service, shop } = await sampleShop();
  await service.switchType(shop, 'bag', true);
  await service.create(
    shop,
    productInput({
      type: 'bag',
      name: 'Zip Wallet',
      photoFileIds: [PHOTO, PHOTO_2],
      photoColours: [
        { fileId: PHOTO, colour: 'Maroon' },
        { fileId: PHOTO_2, colour: 'Black' },
      ],
      variants: ['Maroon', 'Black', 'Tan'].map((colour) => ({ colour, size: 'Free size' })),
    }),
  );
  const says = async (text: string) => {
    await flow.send(text);
    const { text: reply, payload } = lastReply(flow);
    const [card] = (payload.content?.cards ?? []) as unknown as Array<{ imageUrl: string }>;
    return { reply, imageUrl: card.imageUrl };
  };
  const black = await says('BAG-101 black photo');
  assert.ok(black.imageUrl.includes(PHOTO_2));
  assert.doesNotMatch(black.reply, /another colour/);
  assert.ok((await says('BAG-101 photo')).imageUrl.includes(PHOTO));
  // No tan photo: the first one, with the note.
  const tan = await says('BAG-101 tan photo');
  assert.ok(tan.imageUrl.includes(PHOTO));
  assert.match(tan.reply, /The photo may show another colour/);
});

void test('a chest measurement is answered as chest', async () => {
  const { flow } = await sampleShop();
  await flow.send('KUR-101');
  await flow.send('chest 40');
  assert.match(lastReply(flow).text, /chest 40/i);
  assert.doesNotMatch(lastReply(flow).text, /bust/i);
});

// ── Shared Instagram posts ─────────────────────────────────────────────

const SHARED = { kind: 'media' as const, rawType: 'ig_post', mediaType: 'ig_post' };

void test('a shared post that is linked names its product', async () => {
  const posts: Record<string, string> = {};
  const { flow, anarkali } = await sampleShop({ posts });
  posts['18000000000000001'] = anarkali.id;
  await flow.send(null, { ...SHARED, sharedPostId: '18000000000000001' });
  const card = lastReply(flow);
  assert.match(card.text, /Blue Anarkali/);
  assert.doesNotMatch(card.text, /can't tell which product/);
  // "Price?" afterwards is about the same product.
  await flow.send('Price?');
  assert.match(lastReply(flow).text, /1,299/);
  assert.deepEqual(flow.attention, []);
});

void test('a shared post with a question is answered about its product', async () => {
  const posts: Record<string, string> = {};
  const { flow, anarkali } = await sampleShop({ posts });
  posts['18000000000000001'] = anarkali.id;
  await flow.send('XL available?', { ...SHARED, sharedPostId: '18000000000000001' });
  assert.match(lastReply(flow).text, /XL/);
  assert.doesNotMatch(lastReply(flow).text, /can't tell which product/);
});

void test('a shared post that is not linked asks for the code and tells the owner', async () => {
  const { flow } = await sampleShop({ posts: {} });
  await flow.send(null, { ...SHARED, sharedPostId: '18000000000000009' });
  assert.match(lastReply(flow).text, /can't tell which product/);
  assert.equal(flow.attention.length, 1);
  assert.match(flow.attention[0], /not linked/);
  assert.ok(!flow.calls.includes('knowledge-gap'), 'no empty question for Shop info');
  assert.deepEqual(flow.handoffs, []);
});

void test('a shared post of a hidden product: the owner is told to show it', async () => {
  const posts: Record<string, string> = {};
  const { flow, service, shop, anarkali } = await sampleShop({ posts });
  posts['18000000000000009'] = anarkali.id;
  await service.update(shop, anarkali.id, { active: false });
  await flow.send(null, { ...SHARED, sharedPostId: '18000000000000009' });
  assert.doesNotMatch(lastReply(flow).text, /₹|Anarkali/);
  assert.match(flow.attention[0], /hidden.*Show to customers/);
});

void test('a product question asked before the owner stepped in is not held against the customer', async () => {
  const { flow } = await sampleShop();
  await flow.send('price?');
  await flow.send('how much?');
  assert.deepEqual(flow.handoffs, ['retail_product_unclear']);
  // The owner answers and turns the assistant back on.
  Object.assign(flow.conversation, {
    botPaused: false,
    status: 'open',
    handoff: { reason: 'retail_product_unclear', resumedAt: new Date(Date.now() + 1000) },
  });
  await flow.send('price?');
  assert.match(lastReply(flow).text, ASKS);
  assert.deepEqual(flow.handoffs, ['retail_product_unclear']);
});
