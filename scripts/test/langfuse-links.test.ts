/**
 * The Langfuse link on a conversation: platform admins only, and a link that
 * opens the chat's session. No network.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { ConversationsController } from '../../src/conversations/conversations.controller';
import { LangfuseLinksService } from '../../src/observability/langfuse-links.service';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const config = (keys = true) =>
  ({
    langfuseBaseUrl: 'https://jp.cloud.langfuse.com/',
    langfusePublicKey: keys ? 'pk' : undefined,
    langfuseSecretKey: keys ? 'sk' : undefined,
  }) as never;

function projects(answers: Array<number>) {
  const calls: string[] = [];
  globalThis.fetch = ((url: string) => {
    calls.push(url);
    const status = answers.shift() ?? 200;
    return Promise.resolve(new Response(JSON.stringify({ data: [{ id: 'proj1' }] }), { status }));
  }) as typeof fetch;
  return calls;
}

void test('the session link: looked up once, encoded, and none without keys or Langfuse', async () => {
  const calls = projects([200]);
  const links = new LangfuseLinksService(config());
  assert.equal(
    await links.sessionUrl('h1:whatsapp:919800000000'),
    'https://jp.cloud.langfuse.com/project/proj1/sessions/h1%3Awhatsapp%3A919800000000',
  );
  await links.sessionUrl('h1:instagram:178');
  assert.equal(calls.length, 1, 'the project is looked up once');
  assert.equal(calls[0], 'https://jp.cloud.langfuse.com/api/public/projects');

  assert.equal(await new LangfuseLinksService(config(false)).sessionUrl('s'), null);
  projects([500]);
  assert.equal(await new LangfuseLinksService(config()).sessionUrl('s'), null);
});

void test('a conversation shows its Langfuse session to platform admins only', async () => {
  projects([200]);
  const hotel = { id: 'h1', slug: 'rebel' } as never;
  const conversation = {
    id: 'c1',
    hotelId: 'h1',
    channel: 'whatsapp',
    channelUserId: '919800000000',
    contact: null,
  };
  const controller = new ConversationsController(
    { findById: () => Promise.resolve(conversation) } as never,
    { listByConversation: () => Promise.resolve([]) } as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    new LangfuseLinksService(config()),
  );
  const admin = await controller.detail(hotel, 'c1', { platformAdmin: true } as never);
  assert.deepEqual((admin.conversation as { trace?: unknown }).trace, {
    sessionId: 'h1:whatsapp:919800000000',
    url: 'https://jp.cloud.langfuse.com/project/proj1/sessions/h1%3Awhatsapp%3A919800000000',
  });
  const owner = await controller.detail(hotel, 'c1', { platformAdmin: false } as never);
  assert.equal('trace' in owner.conversation, false);
});
