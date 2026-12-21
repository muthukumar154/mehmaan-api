import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksAutomated, type ChatRow } from '../../src/channels/automated-sender';
import { business, createFlow } from './support/flow-harness';
import { sampleShop } from './support/sample-shop';

const NOW = new Date('2026-12-21T15:30:00Z');
const MINUTE = 60_000;
const LONG = 'Welcome! I am the assistant of another business, how may I help you today';
const row = (text: string, minutesAgo: number, payload?: unknown): ChatRow => ({
  direction: 'inbound',
  text,
  createdAt: new Date(NOW.getTime() - minutesAgo * MINUTE),
  payload,
});
const many = (count: number, text: (index: number) => string, every: number, payload?: unknown) =>
  Array.from({ length: count }, (_, index) => row(text(index), index * every, payload));

void test('automated: long messages without end, fast or slow', () => {
  const different = (index: number) => `${LONG} ${index}`;
  assert.equal(looksAutomated(many(7, different, 1), NOW), false);
  assert.equal(looksAutomated(many(8, different, 1), NOW), true);
  assert.equal(looksAutomated(many(15, different, 3.5), NOW), true);
  assert.equal(looksAutomated(many(14, different, 4), NOW), false);
});

void test('automated: the same long text three times', () => {
  assert.equal(
    looksAutomated(
      many(2, () => LONG, 5),
      NOW,
    ),
    false,
  );
  assert.equal(
    looksAutomated(
      many(3, () => LONG, 5),
      NOW,
    ),
    true,
  );
});

void test('automated: a busy customer, taps and old messages are not', () => {
  assert.equal(
    looksAutomated(
      many(30, () => 'M size iruka?', 0.3),
      NOW,
    ),
    false,
  );
  assert.equal(
    looksAutomated(
      many(50, () => LONG, 0.5, { choice: { value: 'x' } }),
      NOW,
    ),
    false,
  );
  assert.equal(
    looksAutomated(
      many(20, () => LONG, 1).map((r) => ({ ...r, direction: 'outbound' })),
      NOW,
    ),
    false,
  );
  assert.equal(looksAutomated([row(LONG, 61), row(LONG, 62), row(LONG, 63)], NOW), false);
});

void test('automated: counting restarts when staff hand the chat back', () => {
  const rows = many(8, (index) => `${LONG} ${index}`, 1);
  assert.equal(looksAutomated(rows, NOW, NOW.getTime() - 3 * MINUTE), false);
});

for (const kind of ['shop', 'hotel'] as const) {
  void test(`a ${kind} stops answering another bot, without a last word`, async () => {
    const flow =
      kind === 'shop' ? (await sampleShop()).flow : createFlow(business({ industry: 'hotel' }));
    for (let index = 0; index < 12 && !flow.conversation.botPaused; index += 1) {
      await flow.send(`${LONG} ${index}`);
    }
    const replies = flow.replies().length;
    assert.ok(flow.conversation.botPaused);
    assert.ok(replies <= 8, `${replies} replies`);
    await flow.send(`${LONG} again`);
    assert.equal(flow.replies().length, replies);
  });
}

void test('a bot is handed over with its reason', async () => {
  const flow = createFlow(business({ industry: 'hotel' }));
  for (let index = 0; index < 3; index += 1) await flow.send(LONG);
  assert.deepEqual(flow.handoffs, ['automatic_replies']);
});
