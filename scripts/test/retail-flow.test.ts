/**
 * What a shop does with a customer message. Until product search exists, the
 * rule is: greet, hand over, and never touch anything that belongs to hotels.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ReplyService } from '../../src/agent/reply.service';
import { welcomeOptions } from '../../src/channels/welcome';
import { ConversationTurnService } from '../../src/conversation/turn.service';
import { industryOf } from '../../src/hotels/industry';
import { RETAIL_HANDOFF_REASON } from '../../src/retail/retail-turn.service';
import { business, createFlow, optionTitles } from './support/flow-harness';

const shop = () => business({ industry: 'retail', name: 'Asha Boutique' });

void test('industryOf: a business without the field is a hotel', () => {
  assert.equal(industryOf({}), 'hotel');
  assert.equal(industryOf({ industry: null }), 'hotel');
  assert.equal(industryOf({ industry: 'hotel' }), 'hotel');
  assert.equal(industryOf({ industry: 'retail' }), 'retail');
});

void test('shop: the welcome has no stay wording and no Book a room', async () => {
  const flow = createFlow(shop());
  await flow.send('hi');
  assert.equal(flow.queued.length, 1);
  assert.match(String(flow.queued[0].text), /What are you looking for today\?/);
  assert.doesNotMatch(String(flow.queued[0].text), /stay|room|hotel/i);
  assert.deepEqual(optionTitles(flow.queued[0]), []);
  assert.deepEqual(welcomeOptions(['Dining'], 'retail'), []);
});

// Each of these is routed to booking, rates or rooms for a hotel.
for (const text of [
  'Is this available?',
  'black kurti chahiye',
  'How much is it?',
  'Room for 2 from 12 to 14 Jan',
]) {
  void test(`shop: "${text}" goes to the owner, with no hotel step and no model`, async () => {
    const flow = createFlow(shop());
    flow.returning();
    await flow.send(text);
    assert.deepEqual(flow.calls, []);
    assert.equal(flow.replies().length, 1);
    assert.match(String(flow.replies()[0].text), /Asha Boutique will reply/);
    assert.doesNotMatch(String(flow.replies()[0].text), /hotel|₹|\d/i);
    assert.equal(flow.enqueued.length, 1, 'the reply is queued for delivery');
    assert.deepEqual(flow.handoffs, [RETAIL_HANDOFF_REASON]);
    assert.equal(flow.conversation.botPaused, true);
  });
}

void test('shop: a greeting without a welcome is answered and not handed over', async () => {
  const base = shop();
  const flow = createFlow({ ...base, persona: { ...base.persona, welcomeEnabled: false } });
  await flow.send('hello');
  assert.match(String(flow.replies()[0].text), /Welcome to Asha Boutique/);
  assert.deepEqual(flow.handoffs, []);
  assert.deepEqual(flow.calls, []);
});

void test('shop: the Book a room tap never opens a booking form', async () => {
  const flow = createFlow(shop());
  flow.returning();
  await flow.send("I'd like to book a room", { choiceId: 'b1' });
  assert.ok(!flow.calls.includes('booking-link'));
});

void test('shop: booking forms are refused in chat links and the web widget', async () => {
  const flow = createFlow(shop());
  await assert.rejects(
    flow.inbound.submitBookingForm({
      conversationId: 'c1',
      submissionKey: 'k1',
      form: {} as never,
    }),
    /booking_not_supported/,
  );
  assert.deepEqual(flow.stored, []);

  const web = new ReplyService(
    { findBySlug: () => Promise.resolve(shop()) } as never,
    {} as never,
    {} as never,
    flow.turns,
  );
  await assert.rejects(
    web.handle({ hotelSlug: 'pilot', message: '', form: {} as never }),
    /does not take room bookings/,
  );
});

void test('shop: without the retail flow the turn fails instead of using the hotel one', async () => {
  const flow = createFlow(shop());
  const hotelOnly = new ConversationTurnService(
    { findById: () => assert.fail('the hotel flow ran') } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await assert.rejects(
    async () =>
      hotelOnly.run({
        hotel: shop(),
        conversation: flow.conversation as never,
        text: 'hi',
        inboundMessageId: 'm1',
      }),
    /not available/,
  );
});
