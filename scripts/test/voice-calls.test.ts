import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogueProduct } from '../../src/retail/products/products.service';
import { down48to16, level, toMono, up24to48 } from '../../src/voice/audio';
import { renderCallHandOffEmail } from '../../src/mail/call-email';
import { followUp } from '../../src/voice/call-follow-up';
import { buildCart, findProducts, runTool, type ToolContext } from '../../src/voice/voice-tools';
import {
  addLine,
  callLength,
  startOfIndianDay,
  VoiceService,
  type TranscriptLine,
} from '../../src/voice/voice.service';
import { parseWhatsappWebhook } from '../../src/whatsapp/payload';

const webhook = (call: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba1',
      changes: [
        {
          field: 'calls',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: 'pn1', display_phone_number: '15550000000' },
            contacts: [{ profile: { name: 'Priya' }, wa_id: '919800000001' }],
            calls: [call],
          },
        },
      ],
    },
  ],
});

void test('a WhatsApp call is read: connect carries the offer, terminate the length', () => {
  const connect = parseWhatsappWebhook(
    webhook({
      id: 'wacid.1',
      from: '919800000001',
      to: '15550000000',
      event: 'connect',
      timestamp: '1766750000',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'v=0\r\n' },
    }),
  );
  assert.equal(connect.calls.length, 1);
  assert.equal(connect.messages.length, 0);
  const [call] = connect.calls;
  assert.equal(call.callId, 'wacid.1');
  assert.equal(call.phoneNumberId, 'pn1');
  assert.equal(call.waId, '919800000001');
  assert.equal(call.event, 'connect');
  assert.equal(call.sdp, 'v=0\r\n');
  assert.equal(call.contactName, 'Priya');

  const [ended] = parseWhatsappWebhook(
    webhook({
      id: 'wacid.1',
      from: '919800000001',
      event: 'terminate',
      status: 'Completed',
      duration: 42,
      timestamp: '1766750042',
    }),
  ).calls;
  assert.equal(ended.event, 'terminate');
  assert.equal(ended.sdp, null);
  assert.equal(ended.status, 'Completed');
  assert.equal(ended.durationSeconds, 42);
});

void test('a call without an id or caller is skipped, not thrown', () => {
  const parsed = parseWhatsappWebhook(webhook({ event: 'connect' }));
  assert.equal(parsed.calls.length, 0);
  assert.equal(parsed.ignored, 1);
});

void test('audio: 48 kHz to 16 kHz and 24 kHz to 48 kHz keep length and level', () => {
  const tone = (rate: number, seconds: number) =>
    Int16Array.from({ length: rate * seconds }, (_, i) =>
      Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)),
    );
  const down = down48to16(tone(48000, 1));
  assert.equal(down.length, 16000);
  assert.ok(Math.abs(level(down) - level(tone(16000, 1))) < 0.01);
  const up = up24to48(tone(24000, 1));
  assert.equal(up.length, 48000);
  assert.ok(Math.abs(level(up) - level(tone(48000, 1))) < 0.01);
  assert.deepEqual([...toMono(Int16Array.from([100, 300, -50, 50]))], [200, 0]);
});

const variant = (size: string, inStock = true, count: number | null = null) => ({
  id: size,
  hotelId: 's1',
  productId: 'p1',
  colour: '',
  size,
  inStock,
  count,
  sortOrder: 0,
  updatedAt: new Date(),
});
const kurti = {
  id: 'p1',
  hotelId: 's1',
  code: 'KUR-111',
  codeKey: 'KUR111',
  type: 'kurti',
  name: 'Embroidered Navy Kurti',
  description: 'Navy cotton kurti',
  price: 80000,
  offerPrice: 70000,
  active: true,
  attributes: { fabric: 'Cotton' },
  variants: [variant('M', true, 3), variant('L', false)],
  typeInfo: { label: 'Kurti' },
} as unknown as CatalogueProduct;

void test('voice tools: a spoken code finds the product, in rupees with its stock', async () => {
  for (const query of ['KUR-111', 'kur 111 M size', 'KUR111']) {
    const [found] = findProducts(query, [kurti]);
    assert.equal(found?.code, 'KUR-111', query);
  }
  const [found] = findProducts('KUR-111', [kurti]);
  assert.equal(found.priceRupees, 800);
  assert.equal(found.offerPriceRupees, 700);
  assert.deepEqual(
    found.inStock.map((item) => item.size),
    ['M'],
  );
  assert.deepEqual(found.soldOut, [{ colour: null, size: 'L' }]);

  const looked: string[] = [];
  const context = {
    shopId: 's1',
    phone: '919800000001',
    policy: { delivery: true, pickup: false },
    onLooked: (codes: string[]) => looked.push(...codes),
    placeOrder: () =>
      Promise.resolve({ ok: true, code: 'ORD-1001', totalRupees: 700, created: true }),
    products: { visible: () => Promise.resolve([kurti]) },
    search: null,
    retrieval: {
      search: (shopId: string, question: string) =>
        Promise.resolve({
          chunks:
            shopId === 's1' && question.includes('Sunday')
              ? [{ sourceTitle: 'Timings', content: 'Open all days 10am to 9pm.' }]
              : [],
          overrides: [],
        }),
    },
    onHandOff: (reason: string) => handOffs.push(reason),
  } as unknown as ToolContext;
  const handOffs: string[] = [];
  const details = await runTool('product_details', { code: 'kur-111' }, context);
  assert.equal((details.product as { description: string }).description, 'Navy cotton kurti');
  assert.match(
    String((await runTool('product_details', { code: 'X-1' }, context)).error),
    /No product/,
  );

  const info = await runTool('search_shop_info', { question: 'Open on Sunday?' }, context);
  assert.equal(info.found, true);
  assert.equal((await runTool('search_shop_info', { question: 'parking?' }, context)).found, false);

  await runTool('hand_off', { reason: 'wants to talk to the owner' }, context);
  assert.deepEqual(handOffs, ['wants to talk to the owner']);
  assert.deepEqual(looked, ['KUR-111'], 'looked-at products are kept for the cards');

  const placed = await runTool(
    'place_order',
    {
      items: [{ code: 'KUR-111', size: 'm', quantity: 1 }],
      name: 'Priya',
      fulfilment: 'delivery',
      address: '12 Gandhi St, Chennai',
      pin: '600 017',
    },
    context,
  );
  assert.equal(placed.orderCode, 'ORD-1001');
});

void test('the transcript joins pieces of one turn and starts a new line when the other side talks', () => {
  const lines: TranscriptLine[] = [];
  addLine(lines, 'assistant', 'Vanakkam, ');
  addLine(lines, 'assistant', 'REBEL!');
  addLine(lines, 'caller', ' KUR-111 irukka?');
  assert.deepEqual(lines, [
    { who: 'assistant', text: 'Vanakkam, REBEL!' },
    { who: 'caller', text: 'KUR-111 irukka?' },
  ]);
});

void test('a voice order needs the name, the address and PIN, and an in-stock size', () => {
  const policy = { delivery: true, pickup: false };
  const order = (extra: Record<string, unknown>) =>
    buildCart(
      {
        items: [{ code: 'kur 111', size: 'M', quantity: 2 }],
        name: 'Priya',
        fulfilment: 'delivery',
        address: '12 Gandhi St',
        pin: '600017',
        ...extra,
      },
      [kurti],
      policy,
      '919800000001',
    );
  const ok = order({});
  assert.ok('cart' in ok);
  assert.equal(ok.cart.items[0].variantId, 'M');
  assert.equal(ok.cart.items[0].quantity, 2);
  assert.equal(ok.cart.customer?.phone, '919800000001');
  assert.equal(ok.cart.fulfilment, 'delivery');

  const error = (extra: Record<string, unknown>) => {
    const result = order(extra);
    return 'error' in result ? result.error : '';
  };
  assert.match(error({ name: '' }), /name/);
  assert.match(error({ pin: '6000' }), /PIN/);
  assert.match(error({ fulfilment: 'pickup' }), /does not offer pickup/);
  assert.match(error({ items: [{ code: 'KUR-111', size: 'L', quantity: 1 }] }), /sold out/);
  assert.match(error({ items: [{ code: 'KUR-111', size: 'XXL', quantity: 1 }] }), /Sizes: M, L/);
  assert.match(error({ items: [{ code: 'NOPE-1', size: 'M', quantity: 1 }] }), /No product/);
});

void test('after the call: a thank-you with the order and a card per product discussed', () => {
  const message = followUp({
    shopName: 'REBEL',
    lang: 'tanglish',
    products: [kurti],
    photos: new Map([['p1', { url: 'https://media/p1.jpg' }]]),
    orderCode: 'ORD-1001',
    canOrder: true,
  });
  assert.ok(message?.text.includes('REBEL'));
  assert.ok(message?.text.includes('ORD-1001'));
  assert.equal(message?.content?.cards.length, 1);
  assert.equal(message?.content?.cards[0].value, 'KUR-111');
  assert.ok(message?.content?.cards[0].buttons?.some((button) => button.value === 'Order KUR-111'));
  const nothing = followUp({
    shopName: 'REBEL',
    lang: 'en',
    products: [],
    photos: new Map(),
    orderCode: null,
    canOrder: true,
  });
  assert.equal(nothing, null, 'nothing discussed, nothing sent');
  assert.equal(callLength(161), '2:41');
});

void test("the owner's hand-off email says who called, what they need, and links the chat", () => {
  const email = renderCallHandOffEmail({
    shopName: 'REBEL',
    caller: 'Priya (+919800000001)',
    when: '26 Dec, 8:02 pm',
    need: 'Wants to talk to the owner',
    transcript: ['Caller: Owner kitta pesanum'],
    inboxUrl: 'https://app/inbox/c1',
  });
  assert.match(email.subject, /Priya/);
  assert.match(email.text, /Wants to talk to the owner/);
  assert.match(email.text, /Owner kitta pesanum/);
  assert.match(email.html, /href="https:\/\/app\/inbox\/c1"/);
});

void test('the day starts at midnight in India', () => {
  assert.equal(
    startOfIndianDay(new Date('2026-12-26T20:00:00Z')).toISOString(),
    '2026-12-26T18:30:00.000Z',
  );
  assert.equal(
    startOfIndianDay(new Date('2026-12-26T10:00:00Z')).toISOString(),
    '2026-12-25T18:30:00.000Z',
  );
});

function voiceWith(options: { enabled: boolean; answeredToday: number; dailyCalls?: number }) {
  const signals: string[] = [];
  const queued: string[] = [];
  const logs: Array<{ outcome: string; reason?: string | null }> = [];
  const service = new VoiceService(
    {
      geminiApiKey: 'k',
      voice: { model: 'm', dailyCalls: options.dailyCalls ?? 20, maxConcurrent: 5 },
    } as never,
    {
      send: (input: { action: string }) => {
        signals.push(input.action);
        return Promise.resolve();
      },
    } as never,
    { whatsApp: () => Promise.resolve({ token: 't' }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      ensure: () => Promise.resolve({ id: 'c1' }),
      update: () => Promise.resolve({}),
    } as never,
    {} as never,
    {
      answeredSince: () => Promise.resolve(options.answeredToday),
      save: (row: { outcome: string; reason?: string | null }) => {
        logs.push(row);
        return Promise.resolve(row);
      },
    } as never,
    {
      queue: (input: { text: string }) => {
        queued.push(input.text);
        return Promise.resolve({ messageId: 'm1', created: true });
      },
    } as never,
  );
  const shop = {
    id: 's1',
    name: 'REBEL',
    voiceSettings: options.enabled ? { enabled: true } : null,
  } as never;
  const call = {
    phoneNumberId: 'pn1',
    callId: 'wacid.1',
    waId: '919800000001',
    event: 'connect',
    sdp: 'v=0\r\n',
    contactName: null,
    at: new Date(),
    status: null,
    durationSeconds: null,
  };
  return { service, shop, call, signals, queued, logs };
}

void test('voice off, or the free calls used up: the call is declined with a WhatsApp text', async () => {
  for (const setup of [
    { enabled: false, answeredToday: 0, reason: /off/ },
    { enabled: true, answeredToday: 20, reason: /20 free calls are used/ },
  ]) {
    const { service, shop, call, signals, queued, logs } = voiceWith(setup);
    await service.handle(shop, call);
    assert.deepEqual(signals, ['reject']);
    assert.equal(queued.length, 1);
    assert.match(queued[0], /type your question/);
    assert.equal(logs[0].outcome, 'not_answered');
    assert.match(String(logs[0].reason), setup.reason);
  }
  const { service, shop } = voiceWith({ enabled: true, answeredToday: 3 });
  const status = await service.status(shop);
  assert.deepEqual(status.today, { used: 3, limit: 20 });
  assert.equal(status.enabled, true);
});
