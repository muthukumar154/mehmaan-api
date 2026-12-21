import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetaConnectService } from '../../src/hotels/meta-connect.service';
import { channelsSchema } from '../../src/hotels/platform-hotels.controller';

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
