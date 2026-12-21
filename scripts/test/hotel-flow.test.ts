/**
 * What a hotel does with a guest message, end to end over fakes. These pin the
 * hotel product so work on other industries cannot change it by accident.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BOOKING_FORM_PROMPT } from '../../src/channels/inbound.service';
import { business, createFlow, decision, optionTitles } from './support/flow-harness';

void test('hotel: a greeting gets the welcome with Book a room, and no model call', async () => {
  const flow = createFlow(business());
  await flow.send('hi');
  assert.equal(flow.queued.length, 1);
  assert.match(String(flow.queued[0].text), /How can I help with your stay\?/);
  assert.deepEqual(optionTitles(flow.queued[0]), ['Book a room', 'Dining']);
  assert.deepEqual(flow.calls, []);
});

void test('hotel: a question runs booking step, catalogue, knowledge, then the model', async () => {
  const flow = createFlow(business());
  flow.returning();
  await flow.send('What time is breakfast?');
  assert.deepEqual(flow.calls, [
    'booking-step',
    'catalogue',
    'knowledge',
    'model',
    'booking-capture',
  ]);
  assert.match(flow.prompts[0], /hotel/i);
  assert.equal(flow.replies()[0].text, 'Breakfast is served from 7 to 10.');
  assert.equal(flow.enqueued.length, 1, 'the reply is queued for delivery');
  assert.deepEqual(flow.handoffs, []);
});

void test('hotel: stay details from the model are captured as an enquiry', async () => {
  const flow = createFlow(
    business(),
    decision({
      reply: 'How many guests?',
      intent: 'booking',
      booking: { checkIn: '2027-01-12', checkOut: '2027-01-14', adults: 2 },
    }),
  );
  flow.returning();
  await flow.send('Room for 2 from 12 to 14 Jan');
  assert.equal(flow.captured.length, 1);
  assert.equal(flow.captured[0].intent, 'booking');
  assert.deepEqual(flow.captured[0].slots, {
    checkIn: '2027-01-12',
    checkOut: '2027-01-14',
    adults: 2,
    children: null,
    rooms: null,
    roomType: null,
  });
});

void test('hotel: tapping Book a room sends the booking form link without a model', async () => {
  const flow = createFlow(business());
  flow.returning();
  await flow.send("I'd like to book a room", { choiceId: 'b1' });
  assert.deepEqual(flow.calls, ['booking-link']);
  assert.equal(flow.queued[0].text, BOOKING_FORM_PROMPT);
});

void test('hotel: an escalation hands over and pauses the bot', async () => {
  const flow = createFlow(
    business(),
    decision({
      reply: 'I am sorry. The team will call you.',
      intent: 'complaint',
      needsHuman: true,
      handoffReason: 'complaint',
    }),
  );
  flow.returning();
  await flow.send('The room was dirty');
  assert.deepEqual(flow.handoffs, ['complaint']);
  assert.equal(flow.conversation.botPaused, true);

  const before = flow.calls.length;
  await flow.send('Hello?');
  assert.equal(flow.calls.length, before, 'a paused bot stays silent');
  assert.equal(flow.replies().length, 1);
});

void test('hotel: a story reply is stored for staff and not answered', async () => {
  const flow = createFlow(business());
  flow.returning();
  await flow.send('Lovely!', { channel: 'instagram', kind: 'story', rawType: 'story_reply' });
  assert.equal(flow.stored.length, 1);
  assert.deepEqual(flow.calls, []);
  assert.deepEqual(flow.queued, []);
});

void test('hotel: a photo gets the text-only line', async () => {
  const flow = createFlow(business());
  flow.returning();
  await flow.send(null, { kind: 'media', mediaType: 'image', rawType: 'image' });
  assert.match(String(flow.queued[0].text), /only read text messages/);
  assert.deepEqual(flow.calls, []);
});
