/**
 * Real estate, phase 2: reading what customers ask for, finding listings,
 * what the assistant says, the lead it keeps and the team's email.
 * Run: pnpm test:unit
 */
/* eslint-disable @typescript-eslint/require-await -- in-memory fakes of async stores */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Conversation, Hotel, Lead, Listing } from '../../src/generated/prisma-mongo';
import type { TurnInput } from '../../src/conversation/turn.service';
import { renderRealtyLeadEmail } from '../../src/mail/realty-lead-email';
import {
  displayPhone,
  fromLeadRequirement,
  requirementLines,
  toLeadRequirement,
} from '../../src/realty/chat/lead';
import {
  budgetIn,
  mergeRequirement,
  nextQuestion,
  parseMessage,
  phoneIn,
  type Landmark,
} from '../../src/realty/chat/parse';
import {
  detailText,
  listingCards,
  missingText,
  realtyChoiceText,
} from '../../src/realty/chat/replies';
import { RealtyTurnService } from '../../src/realty/chat/realty-turn.service';
import { knownPlaces, searchListings, type SearchListing } from '../../src/realty/chat/search';
import { publicListing } from '../../src/realty/listings/listing-types';
import { productChoiceText } from '../../src/retail/product-choice';

const LAKH = 1_00_000 * 100;
const TIDEL: Landmark = {
  name: 'Tidel Park',
  aliases: ['Tidel'],
  pin: { lat: 12.9893, lng: 80.2486 },
};

let next = 0;
function listing(fields: Partial<Listing>): Listing {
  next += 1;
  return {
    id: `l${next}`,
    hotelId: 'h1',
    code: `NR-${100 + next}`,
    codeKey: `NR${100 + next}`,
    status: 'available',
    deal: 'rent',
    kind: 'flat',
    subtype: null,
    title: 'Flat',
    description: null,
    price: null,
    rent: null,
    deposit: null,
    maintenance: null,
    areas: { builtUp: 1_000, carpet: null, plot: null },
    bhk: 2,
    bathrooms: null,
    floor: null,
    totalFloors: null,
    facing: null,
    furnishing: null,
    parking: null,
    amenities: [],
    approvals: [],
    possession: null,
    availableFrom: null,
    project: null,
    builder: null,
    address: { line1: null, locality: 'Anna Nagar', city: 'Chennai', pincode: null },
    nearby: [],
    pin: null,
    photoFileIds: [],
    owner: { name: 'Ravi Owner', phone: '+91 99999 11111', notes: 'Private' },
    source: 'manual',
    instagramMediaId: null,
    externalId: null,
    externalHash: null,
    photoSources: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...fields,
  };
}
const view = (item: Listing): SearchListing => ({
  ...publicListing(item),
  photos: [{ url: `https://x.test/${item.id}.jpg` }],
});

const STOCK = [
  listing({ code: 'NR-201', codeKey: 'NR201', title: '2 BHK near the park', rent: 22_000 * 100 }),
  listing({ code: 'NR-202', codeKey: 'NR202', title: '2 BHK main road', rent: 27_000 * 100 }),
  listing({ code: 'NR-203', codeKey: 'NR203', title: '3 BHK', bhk: 3, rent: 40_000 * 100 }),
  listing({
    code: 'NR-204',
    codeKey: 'NR204',
    title: 'Flat in Velachery',
    rent: 18_000 * 100,
    address: { line1: null, locality: 'Velachery', city: 'Chennai', pincode: null },
  }),
  listing({
    code: 'PL-301',
    codeKey: 'PL301',
    deal: 'sale',
    kind: 'plot',
    bhk: null,
    title: 'Plot near Tidel',
    price: 90 * LAKH,
    areas: { builtUp: null, carpet: null, plot: 2_400 },
    address: { line1: null, locality: 'Taramani', city: 'Chennai', pincode: null },
    pin: { url: 'https://maps.test/a', lat: 12.9862, lng: 80.2431 },
  }),
  listing({
    code: 'PL-302',
    codeKey: 'PL302',
    deal: 'sale',
    kind: 'plot',
    bhk: null,
    title: 'Plot far away',
    price: 60 * LAKH,
    address: { line1: null, locality: 'Chengalpattu', city: 'Chennai', pincode: null },
    pin: { url: 'https://maps.test/b', lat: 12.6921, lng: 79.9707 },
  }),
  listing({
    code: 'NR-299',
    codeKey: 'NR299',
    title: 'Rented already',
    rent: 20_000 * 100,
    status: 'rented',
  }),
].map(view);
const PLACES = knownPlaces(STOCK);

void test('money in lakh, crore, k and plain rupees; ranges; above and under', () => {
  assert.deepEqual(budgetIn('under 25k'), { max: 25_000 * 100 });
  assert.deepEqual(budgetIn('budget 50 lakh'), { max: 50 * LAKH });
  assert.deepEqual(budgetIn('1.2 cr'), { max: 120 * LAKH });
  assert.deepEqual(budgetIn('between 40-60L'), { min: 40 * LAKH, max: 60 * LAKH });
  assert.deepEqual(budgetIn('40 to 60 lakh'), { min: 40 * LAKH, max: 60 * LAKH });
  assert.deepEqual(budgetIn('above 2 crore'), { min: 200 * LAKH });
  assert.deepEqual(budgetIn('rent 18000'), { max: 18_000 * 100 });
  assert.deepEqual(budgetIn('25,000 rent'), { max: 25_000 * 100 });
  // Not money: a phone number, a year, a pincode, a code, a size.
  assert.deepEqual(budgetIn('call 9876543210'), {});
  assert.deepEqual(budgetIn('possession in 2027'), {});
  assert.deepEqual(budgetIn('600040'), {});
  assert.deepEqual(budgetIn('NR-1040 details'), {});
  assert.deepEqual(budgetIn('1200 sqft'), {});
});

void test('English, Hinglish and Tanglish requirements', () => {
  const en = parseMessage('2BHK rent in Anna Nagar under 25k', { places: PLACES });
  assert.deepEqual(en.requirement, {
    deal: 'rent',
    bhk: [2],
    budgetMax: 25_000 * 100,
    localities: ['Anna Nagar'],
  });
  const ta = parseMessage('Velachery la 3bhk veedu vaadagaikku venum', { places: PLACES });
  assert.equal(ta.requirement.deal, 'rent');
  assert.deepEqual(ta.requirement.bhk, [3]);
  assert.deepEqual(ta.requirement.kinds, ['house', 'villa']);
  assert.deepEqual(ta.requirement.localities, ['Velachery']);
  const hi = parseMessage('annanagar mein 2 ya 3 bhk flat kiraye pe chahiye', { places: PLACES });
  assert.equal(hi.requirement.deal, 'rent');
  assert.deepEqual(hi.requirement.kinds, ['flat']);
  assert.deepEqual(hi.requirement.localities, ['Anna Nagar']);
  // A big budget is a purchase, even unsaid.
  assert.equal(parseMessage('villa 1.5 cr').requirement.deal, 'sale');
  // "home loan" is not a house.
  const loan = parseMessage('buying, need home loan, for investment, in 2 months');
  assert.equal(loan.requirement.kinds, undefined);
  assert.equal(loan.requirement.loan, 'yes');
  assert.equal(loan.requirement.purpose, 'investment');
  assert.equal(loan.requirement.timeline, '3_months');
});

void test('landmarks, radius, area units, codes, phones and callbacks', () => {
  const near = parseMessage('10 cents plot within 3 km of tidel, 1 cr budget', {
    places: PLACES,
    landmarks: [TIDEL],
  });
  assert.equal(near.landmark?.name, 'Tidel Park');
  assert.equal(near.requirement.near, 'Tidel Park');
  assert.equal(near.radiusKm, 3);
  assert.equal(near.requirement.areaSqft, 4_356);
  assert.deepEqual(near.requirement.kinds, ['plot']);
  assert.deepEqual(parseMessage('NR-104 details').codes, ['NR104']);
  assert.deepEqual(parseMessage('2bhk under 20k').codes, []);
  assert.equal(phoneIn('my no 98765 43210'), '+919876543210');
  assert.equal(phoneIn('+91-9876543210'), '+919876543210');
  assert.equal(phoneIn('12345'), null);
  for (const said of ['call me back', 'Please call pannunga', 'phone karo', 'callback']) {
    assert.equal(parseMessage(said).wantsCallback, true, said);
  }
  assert.equal(parseMessage('can I talk to a person').wantsPerson, true);
  assert.equal(parseMessage('2bhk in porur').wantsCallback, false);
});

void test('newer words win; questions come one at a time, in order', () => {
  const merged = mergeRequirement(
    { deal: 'rent', localities: ['Anna Nagar'], budgetMin: 1, budgetMax: 2 },
    { localities: ['Velachery'], budgetMax: 3 },
  );
  assert.deepEqual(merged, { deal: 'rent', localities: ['Velachery'], budgetMax: 3 });
  assert.equal(mergeRequirement({ near: 'Tidel Park' }, { localities: ['Porur'] }).near, undefined);
  assert.equal(mergeRequirement({ bhk: [2], kinds: ['flat'] }, { kinds: ['plot'] }).bhk, undefined);
  // Switching to buying drops the rent budget.
  assert.equal(
    mergeRequirement({ deal: 'rent', budgetMax: 5 }, { deal: 'sale' }).budgetMax,
    undefined,
  );

  const ctx = { hasPhone: false, hasOrigin: false };
  assert.equal(nextQuestion({}, ctx), 'deal');
  assert.equal(nextQuestion({ deal: 'rent' }, ctx), 'area');
  assert.equal(nextQuestion({ deal: 'rent' }, { ...ctx, hasOrigin: true }), 'budget');
  assert.equal(nextQuestion({ deal: 'rent', localities: ['x'], budgetMax: 1 }, ctx), 'kind');
  const rent = { deal: 'rent' as const, localities: ['x'], budgetMax: 1, bhk: [2] };
  assert.equal(nextQuestion(rent, ctx), 'timeline');
  // Loan and purpose are only asked of buyers.
  assert.equal(nextQuestion({ ...rent, timeline: 'now' }, ctx), 'phone');
  assert.equal(nextQuestion({ ...rent, deal: 'sale', timeline: 'now' }, ctx), 'loan');
  assert.equal(nextQuestion({ ...rent, timeline: 'now' }, { ...ctx, hasPhone: true }), null);
});

void test('search filters, budget slack, and best first', () => {
  const found = searchListings(STOCK, {
    deal: 'rent',
    bhk: [2],
    localities: ['Anna Nagar'],
    budgetMax: 24_000 * 100,
  });
  // 27k is over 24k by more than 10%: left out. The rented one is never shown.
  assert.deepEqual(
    found.hits.map((hit) => hit.listing.code),
    ['NR-201'],
  );
  const slack = searchListings(STOCK, {
    deal: 'rent',
    bhk: [2],
    localities: ['Anna Nagar'],
    budgetMax: 25_000 * 100 * 1.1 - 100,
  });
  assert.equal(slack.hits.length, 2);

  const over = searchListings(STOCK, {
    deal: 'rent',
    localities: ['Anna Nagar'],
    budgetMax: 26_000 * 100,
    bhk: [2],
  });
  assert.deepEqual(
    over.hits.map((hit) => [hit.listing.code, hit.over]),
    [
      ['NR-201', false],
      ['NR-202', true],
    ],
  );

  const plots = searchListings(
    STOCK,
    { kinds: ['plot'] },
    { origin: { ...TIDEL.pin, label: 'Tidel Park' } },
  );
  assert.deepEqual(
    plots.hits.map((hit) => hit.listing.code),
    ['PL-301'],
  );
  assert.ok(plots.hits[0].km! < 1);
  const wide = searchListings(
    STOCK,
    { kinds: ['plot'] },
    { origin: { ...TIDEL.pin, label: 'Tidel Park' }, radiusKm: 50 },
  );
  assert.deepEqual(
    wide.hits.map((hit) => hit.listing.code),
    ['PL-301', 'PL-302'],
  );
});

void test('nothing found says which wish failed, with one true fact', () => {
  const cheap = searchListings(STOCK, {
    deal: 'rent',
    localities: ['Anna Nagar'],
    budgetMax: 10_000 * 100,
  });
  assert.equal(cheap.missing?.rule, 'budget');
  assert.match(missingText(cheap.missing, { deal: 'rent' }, 'en'), /start at ₹22,000\/month/);
  const far = searchListings(
    STOCK,
    { deal: 'sale', kinds: ['plot'] },
    {
      origin: { lat: 13.0827, lng: 80.2707, label: 'Chennai Central' },
    },
  );
  assert.match(
    missingText(far.missing!, {}, 'en'),
    /^Nothing within 5 km of Chennai Central right now\. The closest is in Taramani, about \d+ km away\.$/,
  );
  const where = searchListings(STOCK, { deal: 'rent', localities: ['Porur'] });
  assert.equal(where.missing?.rule, 'area');
  const rooms = searchListings(STOCK, { deal: 'rent', bhk: [4] });
  assert.deepEqual(rooms.missing, { rule: 'bhk', bhk: [4], available: [2, 3] });
  const kind = searchListings(STOCK, { deal: 'rent', kinds: ['commercial'] });
  assert.equal(kind.missing?.rule, 'kind');
  const high = searchListings(STOCK, { deal: 'sale', kinds: ['plot'], budgetMin: 500 * LAKH });
  assert.match(missingText(high.missing!, {}, 'en'), /go up to ₹90 lakh/);
});

void test('the owner never reaches a card, a detail text or the search', () => {
  const found = searchListings(STOCK, { deal: 'rent' });
  const cards = JSON.stringify(listingCards(found.hits, 'intro', 'en'));
  const details = STOCK.map((item) => detailText(item, 'en')).join('\n');
  for (const text of [cards, details, JSON.stringify(STOCK)]) {
    assert.ok(!text.includes('Ravi Owner'));
    assert.ok(!text.includes('99999'));
  }
  // Card buttons carry the code and come back as words.
  const card = listingCards(found.hits, 'intro', 'en').cards[0];
  assert.equal(
    realtyChoiceText(card.buttons![1].id),
    `Call me back about ${card.value.replace('Details ', '')}`,
  );
  assert.equal(realtyChoiceText(card.buttons![0].id), card.value);
  // Shop buttons are untouched, and do not read as realty ones.
  assert.equal(realtyChoiceText('rp:show:KUR-101'), null);
  assert.equal(productChoiceText('rl:details:NR-201'), null);
});

void test('lead requirement round trip, lines and the email', () => {
  const want = {
    deal: 'rent' as const,
    bhk: [2, 3],
    kinds: ['flat' as const],
    localities: ['Anna Nagar'],
    budgetMax: 25_000 * 100,
    timeline: 'now' as const,
  };
  assert.deepEqual(fromLeadRequirement(toLeadRequirement(want)), want);
  assert.deepEqual(requirementLines(want), [
    'To rent',
    '2/3 BHK flat',
    'Area: Anna Nagar',
    'Budget: up to ₹25,000 a month',
    'Timeline: Right away',
  ]);
  assert.equal(displayPhone('919876543210'), '+91 98765 43210');
  const email = renderRealtyLeadEmail({
    businessName: 'Green Home',
    kind: 'callback',
    customer: 'Priya <b>',
    phone: '+91 98765 43210',
    channel: 'WhatsApp',
    requirement: requirementLines(want),
    listings: ['NR-201 · 2 BHK near the park'],
    note: 'Asked to be called back',
    leadsUrl: 'https://desk.test/leads',
    chatUrl: 'https://desk.test/inbox/c1',
  });
  assert.equal(email.subject, 'Call back: Priya <b> — Green Home');
  assert.match(email.text, /Listings discussed:\n• NR-201/);
  assert.ok(email.html.includes('Priya &lt;b&gt;'));
  assert.ok(email.html.includes('href="https://desk.test/inbox/c1"'));
});

// ---- the turn, with in-memory stores -------------------------------------

function harness(channel: 'whatsapp' | 'web', phone: string | null, images?: unknown) {
  const conversation = {
    id: 'c1',
    hotelId: 'h1',
    channel,
    channelUserId: 'u1',
    contact: { name: 'Priya' },
    messages: [],
    realty: null,
    leadId: 'lead1',
    sessionStartedAt: null,
  } as unknown as Conversation;
  let lead = {
    id: 'lead1',
    hotelId: 'h1',
    conversationId: 'c1',
    phone,
    name: 'Priya',
    listingCodes: [],
    requirement: null,
    callback: null,
    qualifiedAt: null,
  } as unknown as Lead;
  const emails: Array<{ key: string; kind: string }> = [];
  const attention: string[] = [];
  const prompts: string[] = [];
  const service = new RealtyTurnService(
    {
      findById: async () => conversation,
      appendTurn: async (_id: string, turn: never) =>
        (conversation.messages as unknown[]).push(turn),
      setRealtyState: async (_id: string, state: never) => {
        conversation.realty = state;
      },
      setOwnerAttention: async (_id: string, note: string) => attention.push(note),
      update: async () => undefined,
    } as never,
    { create: async () => undefined } as never,
    {
      findById: async () => lead,
      update: async (_id: string, data: Record<string, unknown>) => {
        const flat = Object.fromEntries(
          Object.entries(data).map(([key, value]) => [
            key,
            value && typeof value === 'object' && 'set' in value ? value.set : value,
          ]),
        );
        lead = { ...lead, ...flat };
        return lead;
      },
    } as never,
    {
      list: async () =>
        STOCK.map((item) => ({ ...item, owner: { name: 'Ravi Owner', phone: '+91 99999 11111' } })),
    } as never,
    {
      search: async (_id: string, text: string) => {
        prompts.push(text);
        return { chunks: [], overrides: [], degraded: [] };
      },
    } as never,
    {} as never,
    {
      notifyRealtyLead: async (input: { key: string; data: { kind: string } }) => {
        emails.push({ key: input.key, kind: input.data.kind });
        return null;
      },
    } as never,
    images as never,
  );
  const hotel = {
    id: 'h1',
    slug: 'green-home',
    name: 'Green Home',
    industry: 'realty',
    realtySettings: { landmarks: [TIDEL] },
  } as unknown as Hotel;
  let n = 0;
  const say = (text: string, extra: Partial<TurnInput> = {}) =>
    service.run({ hotel, conversation, text, inboundMessageId: `in${++n}`, ...extra });
  return { say, emails, attention, prompts, lead: () => lead };
}

void test('WhatsApp: search gives cards and one question; the lead qualifies once', async () => {
  const chat = harness('whatsapp', '919876543210');
  const first = await chat.say('2BHK rent in Anna Nagar under 25k');
  // 27k is within 10% of 25k: shown second, marked as over the budget.
  assert.deepEqual(
    first.content?.cards.map((card) => card.value),
    ['Details NR-201', 'Details NR-202'],
  );
  assert.match(first.reply ?? '', /NR-202 .* \*/);
  assert.match(first.reply ?? '', /a little over your budget/);
  // English, though "Anna" is a Tamil word. Area, budget and rooms are known: timeline is next.
  assert.match(first.reply ?? '', /^I found 2 matches/);
  assert.match(first.reply ?? '', /When are you planning/);
  assert.ok(!(first.reply ?? '').includes('Ravi'));
  assert.equal(chat.lead().requirement?.deal, 'rent');
  assert.ok(chat.lead().qualifiedAt);
  assert.deepEqual(chat.emails, [{ key: 'realty-lead:lead1', kind: 'lead' }]);

  // The answer to the question narrows the same search; no second lead email.
  await chat.say('flat, need it immediately');
  assert.deepEqual(chat.lead().requirement?.kinds, ['flat']);
  assert.equal(chat.emails.length, 1);

  const details = await chat.say('Details NR-201');
  assert.match(details.reply ?? '', /Address: Anna Nagar, Chennai/);
  assert.deepEqual(chat.lead().listingCodes, ['NR-201']);

  const callback = await chat.say('Call me back about NR-201');
  assert.match(callback.reply ?? '', /\+91 98765 43210/);
  assert.equal(chat.lead().callback?.count, 1);
  assert.deepEqual(chat.emails.at(-1), { key: 'realty-callback:lead1:1', kind: 'callback' });
  assert.deepEqual(chat.attention, ['Asked to be called back']);
});

void test('web chat: a callback asks for the number first; a pin searches nearby', async () => {
  const chat = harness('web', null);
  const asked = await chat.say('please call me');
  assert.match(asked.reply ?? '', /phone number/);
  assert.equal(chat.emails.length, 0);
  const bad = await chat.say('12345678');
  assert.match(bad.reply ?? '', /10-digit/);
  const got = await chat.say('98765 43210');
  assert.match(got.reply ?? '', /\+91 98765 43210/);
  assert.equal(chat.lead().phone, '+919876543210');
  assert.equal(chat.lead().callback?.count, 1);

  const pin = await chat.say('Location pin', {
    location: { lat: TIDEL.pin.lat, lng: TIDEL.pin.lng, label: 'Taramani' },
  });
  assert.match(pin.reply ?? '', /Got your location \(Taramani\)/);
  assert.match(pin.reply ?? '', /PL-301/);
  assert.ok(!(pin.reply ?? '').includes('PL-302'));

  const plot = await chat.say('plot near Tidel Park, 1 cr budget');
  assert.match(plot.reply ?? '', /PL-301/);
  const unknown = await chat.say('PL-999 price?');
  assert.match(unknown.reply ?? '', /couldn't find a listing with the code PL999/);
});

void test('Tanglish gets Tanglish; a question with no answer goes to the team', async () => {
  const chat = harness('whatsapp', '919876543210');
  const ta = await chat.say('Velachery la 2bhk flat vaadagaikku venum');
  assert.match(ta.reply ?? '', /options irukku|irukku/);
  assert.match(ta.reply ?? '', /NR-204/);
  // "Rent" from before would find nothing; the new message alone does.
  const switched = await chat.say('Taramani plot 1 cr');
  assert.match(switched.reply ?? '', /PL-301/);
  const question = await chat.say('do you charge brokerage?');
  assert.ok(question.ownerAttention);
  assert.deepEqual(chat.prompts, ['do you charge brokerage?']);
});

void test('a shop turn never reaches the realty flow, nor the other way round', async () => {
  const { ConversationTurnService } = await import('../../src/conversation/turn.service');
  const ran: string[] = [];
  const flow = (name: string) =>
    ({
      run: async () => {
        ran.push(name);
        return {
          reply: 'ok',
          decision: null,
          outboundMessageId: null,
          intent: 'other',
          confidence: 1,
          needsHuman: false,
          sources: [],
          degraded: [],
          provider: 'none',
          model: name,
          knowledgeGapWorthy: false,
          inquiryId: null,
          content: null,
          link: null,
        };
      },
    }) as never;
  const turns = new ConversationTurnService(
    ...([{}, {}, {}, {}, {}] as never as [never, never, never, never, never]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    flow('retail'),
    flow('realty'),
  );
  const conversation = { id: 'c1', channel: 'web', contact: {} } as unknown as Conversation;
  for (const industry of ['retail', 'realty']) {
    await turns.run({
      hotel: { id: 'h', slug: industry, industry } as unknown as Hotel,
      conversation,
      text: 'hi',
      inboundMessageId: 'm',
    });
  }
  assert.deepEqual(ran, ['retail', 'realty']);
  // Without its own flow, real estate is refused rather than answered as a shop.
  const shopOnly = new ConversationTurnService(
    ...([{}, {}, {}, {}, {}] as never as [never, never, never, never, never]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    flow('retail'),
  );
  await assert.rejects(
    shopOnly.run({
      hotel: { id: 'h', slug: 'x', industry: 'realty' } as unknown as Hotel,
      conversation,
      text: 'hi',
      inboundMessageId: 'm',
    }),
  );
  assert.deepEqual(ran, ['retail', 'realty']);
});

// ---- photos -----------------------------------------------------------------

void test('listing photos: sold ones are never found, and the closest photo decides', async () => {
  const { ImageSearchService } = await import('../../src/retail/image-search');
  const shown = listing({ id: 'p1', photoFileIds: ['f1', 'f2'] });
  const sold = listing({ id: 'p2', status: 'sold', photoFileIds: ['f3'] });
  const other = listing({ id: 'p3', photoFileIds: ['f4'] });
  const vectors = [
    { id: 'f1', model: 'm', vector: [0, 1] },
    { id: 'f2', model: 'm', vector: [1, 0] },
    { id: 'f3', model: 'm', vector: [1, 0] },
    { id: 'f4', model: 'm', vector: [0.6, 0.8] },
  ];
  const service = new ImageSearchService(
    { visible: async () => [] } as never,
    { enabled: true, embed: async () => ({ model: 'm', vector: [1, 0] }) } as never,
    { forShop: async () => vectors, models: async () => vectors } as never,
    {} as never,
    { add: async () => 1 } as never,
    { changed: async () => undefined } as never,
    {} as never,
    undefined,
    { list: async () => [shown, sold, other] } as never,
  );
  const found = await service.findListing('h1', { bytes: Buffer.from(''), mimeType: 'image/jpeg' });
  assert.ok(found.ok);
  assert.equal(found.match.kind, 'sure');
  assert.equal(found.match.kind === 'sure' && found.match.item.id, 'p1');
  // Without listings (a shop), photo search of listings is simply off.
  const shop = new ImageSearchService(
    ...([{}, { enabled: true }, {}, {}, {}, {}, {}] as never as [
      never,
      never,
      never,
      never,
      never,
      never,
      never,
    ]),
  );
  assert.deepEqual(
    await shop.findListing('h1', { bytes: Buffer.from(''), mimeType: 'image/jpeg' }),
    {
      ok: false,
      reason: 'off',
    },
  );
});

const PHOTO = { bytes: Buffer.from('x'), mimeType: 'image/jpeg' };
const finder = (match: unknown) => ({
  enabled: true,
  findListing: async () => ({ ok: true, match }),
});
const byCode = (code: string) => STOCK.find((item) => item.code === code)! as unknown as Listing;

void test('a photo of one of our listings gets its details; a similar one gets cards', async () => {
  const sure = harness(
    'whatsapp',
    '919876543210',
    finder({ kind: 'sure', item: byCode('NR-201'), score: 0.97, others: [] }),
  );
  const one = await sure.say('', { attachment: true, photo: async () => PHOTO });
  assert.match(one.reply ?? '', /^That's our listing NR-201\./);
  assert.match(one.reply ?? '', /Address: Anna Nagar/);
  assert.equal(one.content?.cards.length, 1);
  assert.deepEqual(sure.lead().listingCodes, ['NR-201']);

  const similar = harness(
    'whatsapp',
    '919876543210',
    finder({
      kind: 'similar',
      items: [
        { item: byCode('NR-202'), score: 0.8 },
        { item: byCode('NR-203'), score: 0.75 },
      ],
    }),
  );
  const many = await similar.say('', { attachment: true, photo: async () => PHOTO });
  assert.match(many.reply ?? '', /look similar/);
  assert.deepEqual(
    many.content?.cards.map((card) => card.value),
    ['Details NR-202', 'Details NR-203'],
  );
});

void test('a photo we cannot place asks what they want; its words still search', async () => {
  const none = harness('whatsapp', '919876543210', finder({ kind: 'none', best: 0.4 }));
  const lost = await none.say('', { attachment: true, photo: async () => PHOTO });
  assert.match(lost.reply ?? '', /could not find this property/);
  const words = await none.say('2bhk rent anna nagar like this', {
    attachment: true,
    photo: async () => PHOTO,
  });
  assert.match(words.reply ?? '', /NR-201/);
  // No photo search at all (a voice note, or the service is off).
  const off = harness('whatsapp', '919876543210');
  const unread = await off.say('', { attachment: true, photo: null });
  assert.match(unread.reply ?? '', /could not open that/);
});
