import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MetaConnectService,
  WEBHOOK_FIELDS,
  webhookFields,
} from '../../src/hotels/meta-connect.service';
import { channelsSchema } from '../../src/hotels/platform-hotels.controller';
import { parseWhatsappWebhook } from '../../src/whatsapp/payload';

const given = (body: unknown) =>
  Object.fromEntries(
    Object.entries(channelsSchema.parse(body)).filter(([, value]) => value !== undefined),
  );

void test('saving one channel setting leaves every other one alone', () => {
  assert.deepEqual(given({ instagramEnabled: true }), { instagramEnabled: true });
  assert.deepEqual(given({ whatsappDisplayName: '' }), { whatsappDisplayName: null });
  assert.deepEqual(given({ whatsappPhoneNumberId: '' }), {});
  assert.throws(() => channelsSchema.parse({ whatsappPhoneNumberId: '+91 98765' }));
});

void test('the checklist says what is missing before a channel is connected', async () => {
  const statusWith = (token: string | null) => {
    const saved = () => Promise.resolve(token ? { token, businessAccountId: null } : null);
    const service = new MetaConnectService(
      {} as never,
      { whatsApp: saved, instagram: saved } as never,
      {} as never,
      { whatsappVerifyToken: 'v', instagramVerifyToken: 'v' } as never,
      {
        credentials: () => Promise.resolve(null),
        webhookSecret: () => Promise.resolve('secret'),
      } as never,
    );
    const shop = { id: 's1', channel: {} } as never;
    return Promise.all([service.whatsAppStatus(shop), service.instagramStatus(shop)]);
  };
  const keys = (checks: Array<{ key: string; status: string }>) =>
    checks.map((check) => `${check.key}:${check.status}`);

  const [whatsapp, instagram] = await statusWith('saved-token');
  assert.equal(whatsapp.ok, false);
  assert.deepEqual(keys(whatsapp.checks), ['number:fail', 'webhook:skip', 'signature:ok']);
  assert.deepEqual(keys(instagram.checks), ['account:fail', 'webhook:skip', 'signature:ok']);

  const [without] = await statusWith(null);
  assert.equal(without.checks[0].key, 'token');
});

void test('the Instagram webhook subscribes button taps, and what the admin ticks', async () => {
  const shop = { id: 's1', industry: 'retail', channel: {} } as never;
  const hotel = { id: 'h1', channel: {} } as never;
  assert.deepEqual(webhookFields('instagram', shop), [
    'messages',
    'messaging_postbacks',
    'comments',
  ]);
  assert.deepEqual(webhookFields('instagram', hotel), ['messages', 'messaging_postbacks']);
  // Messages always stay on; unknown events are dropped.
  assert.deepEqual(webhookFields('instagram', shop, ['comments', 'reactions']), [
    'messages',
    'comments',
  ]);
  assert.deepEqual(webhookFields('whatsapp', shop, ['messaging_postbacks']), ['messages']);

  // Meta: refuses comments (no permission), then reports what it saved.
  const posted: string[] = [];
  let saved: string[] = [];
  const graph = {
    handshake: () => Promise.resolve({ ok: true, detail: '' }),
    request: (method: string, _url: string, body: { fields?: string }) => {
      if (method === 'POST') {
        posted.push(body.fields ?? '');
        if (body.fields?.includes('comments')) return Promise.reject(new Error('no permission'));
        saved = (body.fields ?? '').split(',');
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({
        data: [
          {
            object: 'instagram',
            active: true,
            callback_url: 'https://x.test/api/webhooks/instagram',
            fields: saved.map((name) => ({ name })),
          },
        ],
      });
    },
  };
  const service = new MetaConnectService(
    graph as never,
    {} as never,
    {} as never,
    {
      instagramVerifyToken: 'v',
      appBaseUrl: 'https://x.test',
      instagramGraphBase: 'https://graph.test',
      instagramApiVersion: 'v1',
    } as never,
    { credentials: () => Promise.resolve({ id: 'app', secret: 's' }) } as never,
  );
  const check = await service.registerWebhook(shop, 'instagram', null);
  assert.deepEqual(posted, [
    'messages,messaging_postbacks,comments',
    'messages,messaging_postbacks',
  ]);
  assert.deepEqual(check.fields, ['messages', 'messaging_postbacks']);
  assert.equal(check.status, 'warn');
  assert.match(check.detail, /comments are not/);

  // Unticked button taps: saved without them, and the check says so.
  const without = await service.registerWebhook(shop, 'instagram', null, ['messages']);
  assert.deepEqual(without.fields, ['messages']);
  assert.match(without.detail, /taps on card buttons are not/);
});

void test('every Meta event can be chosen; a refused extra falls back to what the assistant needs', async () => {
  const shop = { id: 's1', industry: 'retail', channel: {} } as never;
  assert.deepEqual(webhookFields('whatsapp', shop, [...WEBHOOK_FIELDS.whatsapp]), [
    ...WEBHOOK_FIELDS.whatsapp,
  ]);
  assert.deepEqual(webhookFields('instagram', shop, ['story_insights', 'security']), [
    'messages',
    'story_insights',
  ]);

  const posted: string[] = [];
  let saved: string[] = [];
  const graph = {
    handshake: () => Promise.resolve({ ok: true, detail: '' }),
    request: (method: string, _url: string, body: { fields?: string }) => {
      if (method === 'POST') {
        posted.push(body.fields ?? '');
        if (body.fields?.includes('history')) return Promise.reject(new Error('no permission'));
        saved = (body.fields ?? '').split(',');
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({
        data: [
          {
            object: 'whatsapp_business_account',
            active: true,
            callback_url: 'https://x.test/api/webhooks/whatsapp',
            fields: saved.map((name) => ({ name })),
          },
        ],
      });
    },
  };
  const service = new MetaConnectService(
    graph as never,
    {} as never,
    {} as never,
    {
      whatsappVerifyToken: 'v',
      appBaseUrl: 'https://x.test',
      whatsappGraphBase: 'https://graph.test',
      whatsappApiVersion: 'v1',
    } as never,
    { credentials: () => Promise.resolve({ id: 'app', secret: 's' }) } as never,
  );
  const check = await service.registerWebhook(shop, 'whatsapp', null, ['history', 'security']);
  assert.deepEqual(posted, ['messages,history,security', 'messages']);
  assert.equal(check.status, 'warn');
  assert.match(
    check.detail,
    /Meta refused: history, security \(no permission\)\. Saved messages\./,
  );
});

void test('other WhatsApp events are never read as customer messages', () => {
  const change = (field: string) => ({
    field,
    value: {
      metadata: { phone_number_id: '111' },
      messages: [
        {
          id: `wamid.${field}`,
          from: '919800000000',
          timestamp: '1',
          type: 'text',
          text: { body: 'hi' },
        },
      ],
    },
  });
  const parsed = parseWhatsappWebhook({
    object: 'whatsapp_business_account',
    entry: [
      { id: 'waba', changes: [change('messages'), change('history'), change('account_alerts')] },
    ],
  });
  assert.deepEqual(
    parsed.messages.map((message) => message.waMessageId),
    ['wamid.messages'],
  );
});

void test("a plain save keeps events turned on in Meta's dashboard; unticking drops them", () => {
  const shop = { id: 's1', industry: 'retail', channel: {} } as never;
  // calls on in Meta, plus one Meta added after this list was written.
  const saved = ['calls', 'messages', 'brand_new_event'];
  assert.deepEqual(webhookFields('whatsapp', shop, null, saved), [
    'messages',
    'calls',
    'brand_new_event',
  ]);
  assert.deepEqual(webhookFields('whatsapp', shop, ['calls'], saved), ['messages', 'calls']);
  assert.deepEqual(webhookFields('instagram', shop, null, ['messages', 'message_edit']), [
    'messages',
    'messaging_postbacks',
    'comments',
    'message_edit',
  ]);
  assert.equal(WEBHOOK_FIELDS.whatsapp.length, 35);
  assert.equal(WEBHOOK_FIELDS.instagram.length, 12);
});

void test('unticking an event removes it at Meta (saving only adds)', async () => {
  const shop = { id: 's1', industry: 'retail', channel: {} } as never;
  let saved = ['messages', 'comments', 'messaging_postbacks', 'message_reactions'];
  const deleted: string[] = [];
  const graph = {
    handshake: () => Promise.resolve({ ok: true, detail: '' }),
    request: (method: string, _url: string, body: { fields?: string }) => {
      const named = (body.fields ?? '').split(',');
      if (method === 'POST') saved = [...new Set([...saved, ...named])];
      if (method === 'DELETE') {
        deleted.push(body.fields ?? '');
        saved = saved.filter((field) => !named.includes(field));
      }
      if (method !== 'GET') return Promise.resolve({ success: true });
      return Promise.resolve({
        data: [
          {
            object: 'instagram',
            active: true,
            callback_url: 'https://x.test/api/webhooks/instagram',
            fields: saved.map((name) => ({ name })),
          },
        ],
      });
    },
  };
  const service = new MetaConnectService(
    graph as never,
    {} as never,
    {} as never,
    {
      instagramVerifyToken: 'v',
      appBaseUrl: 'https://x.test',
      instagramGraphBase: 'https://g.test',
      instagramApiVersion: 'v1',
    } as never,
    { credentials: () => Promise.resolve({ id: 'app', secret: 's' }) } as never,
  );
  // A plain save (no list chosen) removes nothing.
  await service.registerWebhook(shop, 'instagram', null);
  assert.deepEqual(deleted, []);
  const check = await service.registerWebhook(shop, 'instagram', null, [
    'messaging_postbacks',
    'comments',
  ]);
  assert.deepEqual(deleted, ['message_reactions']);
  assert.deepEqual(check.fields, ['messages', 'comments', 'messaging_postbacks']);
  assert.equal(check.status, 'ok');
});
