/**
 * Each business can have its own Meta app: encrypted at rest, checked with Meta
 * before saving, never shown, and the only one whose webhooks reach it.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { isEncrypted } from '../../src/common/crypto.util';
import { MetaAppController } from '../../src/hotels/meta-app.controller';
import { MetaAppService } from '../../src/hotels/meta-app.service';
import { MetaConnectService } from '../../src/hotels/meta-connect.service';
import { MetaGraphError } from '../../src/hotels/meta-graph';
import { InstagramWebhookController } from '../../src/instagram/webhook.controller';
import { WhatsAppWebhookController } from '../../src/whatsapp/webhook.controller';

const ENV = {
  metaAppId: '11111',
  metaAppSecret: 'envsecret0000env1',
  whatsappAppSecret: 'wasecret00000wa01',
};
const APP_A = { id: '22222', secret: 'secretofappA0aa99' };
const APP_B = { id: '33333', secret: 'secretofappB0bb88' };
const ACTOR = { userId: 'owner' } as never;
const hotel = (id: string) => ({ id, channel: { instagramEnabled: true } }) as never;

interface Row {
  metaAppId?: string | null;
  metaAppSecret?: string | null;
}

function setup(env: Partial<typeof ENV> = ENV) {
  const rows = new Map<string, Row>();
  const config = {
    ...env,
    hotelConfigEncryptionKey: randomBytes(32).toString('base64'),
    whatsappGraphBase: 'https://graph.test',
    whatsappApiVersion: 'v1',
  };
  const secrets = {
    findByHotelId: (id: string) => Promise.resolve(rows.get(id) ?? null),
    upsert: (id: string, data: Row) => {
      rows.set(id, { ...rows.get(id), ...data });
      return Promise.resolve(rows.get(id));
    },
  };
  const service = new MetaAppService(secrets as never, config as never);
  const audits: unknown[] = [];
  const graph = {
    request: (_method: string, _url: string, _params: unknown, bearer: string) =>
      bearer === `${APP_A.id}|${APP_A.secret}`
        ? Promise.resolve({ id: APP_A.id, name: 'Eval App' })
        : Promise.reject(new MetaGraphError('Invalid OAuth access token signature.', 400, 190)),
  };
  const meta = new MetaConnectService(
    graph as never,
    {} as never,
    {} as never,
    config as never,
    service,
  );
  const controller = new MetaAppController(service, meta, {
    record: (entry: unknown) => Promise.resolve(audits.push(entry)),
  } as never);

  // Webhooks: account "num-<hotel>" belongs to hotel "<hotel>"; "num-x" to nobody.
  const jobs: string[] = [];
  const events: string[] = [];
  const lookups: string[] = [];
  const find = (account: string) => {
    lookups.push(account);
    const id = account.replace('num-', '');
    return Promise.resolve(['a', 'b', 'c'].includes(id) ? hotel(id) : null);
  };
  const deps = [
    config,
    { findByWhatsappPhoneNumberId: find, findByInstagramAccountId: find },
    {
      recordOnce: (event: { eventId: string }) => {
        events.push(event.eventId);
        return Promise.resolve({ queue: true });
      },
    },
    {
      enqueue: (job: { payload: { hotelId: string } }) =>
        Promise.resolve(jobs.push(job.payload.hotelId)),
    },
    service,
  ] as const;
  const whatsapp = new WhatsAppWebhookController(
    ...(deps as unknown as [never, never, never, never, never]),
  );
  const instagram = new InstagramWebhookController(
    ...(deps as unknown as [never, never, never, never, never]),
  );
  const post = async (
    webhook: typeof whatsapp | typeof instagram,
    body: unknown,
    secret: string,
  ) => {
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    let reply: Record<string, unknown> = {};
    const res = {
      status() {
        return this;
      },
      json(value: Record<string, unknown>) {
        reply = value;
      },
    };
    await webhook.receive({ rawBody, body, header: () => signature } as never, res as never);
    return reply;
  };
  return { rows, service, controller, audits, jobs, events, lookups, whatsapp, instagram, post };
}

const waBody = (...accounts: string[]) => ({
  object: 'whatsapp_business_account',
  entry: accounts.map((account) => ({
    id: 'waba',
    changes: [
      {
        value: {
          metadata: { phone_number_id: account },
          messages: [
            { from: '919876543210', id: `wamid-${account}`, type: 'text', text: { body: 'hi' } },
          ],
        },
      },
    ],
  })),
});

void test('a business without its own app uses the shared one, and cannot see it', async () => {
  const { service } = setup();
  assert.deepEqual(await service.credentials('a'), {
    id: ENV.metaAppId,
    secret: ENV.metaAppSecret,
  });
  assert.equal(await service.webhookSecret('whatsapp', 'a'), ENV.whatsappAppSecret);
  assert.equal(await service.webhookSecret('instagram', 'a'), ENV.metaAppSecret);
  const status = await service.status('a');
  assert.equal(status.source, 'shared');
  assert.equal(status.appId, null);
  assert.equal(status.secretPreview, null);
  assert.equal((await setup({}).service.status('a')).source, null);
});

void test('an own app is verified, encrypted and used only by that business', async () => {
  const { service, rows, controller, audits } = setup();
  const result = await controller.set(hotel('a'), ACTOR, {
    appId: APP_A.id,
    appSecret: APP_A.secret,
  });
  assert.equal(result.name, 'Eval App');
  assert.equal(result.source, 'own');
  assert.equal(result.secretPreview, 'aa99');
  assert.ok(isEncrypted(rows.get('a')?.metaAppSecret ?? ''));
  assert.deepEqual(await service.credentials('a'), APP_A);
  assert.equal((await service.credentials('b'))?.id, ENV.metaAppId);
  assert.ok(!JSON.stringify([result, audits]).includes(APP_A.secret), 'the secret stays inside');

  assert.equal((await controller.clear(hotel('a'), ACTOR)).source, 'shared');
});

void test('a pair Meta rejects is not saved', async () => {
  const { controller, rows } = setup();
  await assert.rejects(
    controller.set(hotel('a'), ACTOR, { appId: APP_A.id, appSecret: 'wrongsecret000000' }),
    BadRequestException,
  );
  assert.equal(rows.size, 0);
});

void test('an unreadable saved secret does not fall back to the shared app', async () => {
  const first = setup();
  await first.service.set('a', APP_A);
  const other = setup();
  other.rows.set('a', first.rows.get('a') ?? {});
  assert.equal(await other.service.credentials('a'), null);
  assert.equal(await other.service.webhookSecret('whatsapp', 'a'), null);
  assert.equal((await other.service.status('a')).unreadable, true);
});

void test('each business receives webhooks signed by its own app only', async () => {
  const { service, whatsapp, post, jobs } = setup();
  await service.set('a', APP_A);
  await service.set('b', APP_B);

  await post(whatsapp, waBody('num-a'), APP_A.secret);
  await post(whatsapp, waBody('num-b'), APP_B.secret);
  await post(whatsapp, waBody('num-c'), ENV.whatsappAppSecret);
  assert.deepEqual(jobs, ['a', 'b', 'c']);

  for (const secret of [APP_B.secret, ENV.whatsappAppSecret]) {
    await assert.rejects(post(whatsapp, waBody('num-a'), secret), UnauthorizedException);
  }
  assert.equal(jobs.length, 3);
});

void test("one business's app cannot slip in a message for another", async () => {
  const { service, whatsapp, post, jobs, events } = setup();
  await service.set('a', APP_A);
  await service.set('b', APP_B);
  await post(whatsapp, waBody('num-a', 'num-b', 'num-c', 'num-x'), APP_A.secret);
  assert.deepEqual(jobs, ['a']);
  assert.deepEqual(events, ['wamid-num-a'], 'nothing is even recorded for the others');
});

void test('an unsigned flood is turned away after a few lookups', async () => {
  const { whatsapp, post, lookups } = setup();
  const accounts = Array.from({ length: 200 }, (_, index) => `num-x${index}`);
  await assert.rejects(post(whatsapp, waBody(...accounts), 'forged'), UnauthorizedException);
  assert.equal(lookups.length, 5);
});

void test('no app anywhere is reported, not accepted', async () => {
  const { whatsapp, post } = setup({});
  await assert.rejects(post(whatsapp, waBody('num-a'), 'any'), ServiceUnavailableException);
});

void test("Instagram uses the business's app, and skips echoes of its own sends", async () => {
  const { service, instagram, post, jobs } = setup();
  await service.set('a', APP_A);
  const dm = (message: Record<string, unknown>, sender = 'guest', recipient = 'num-a') => ({
    object: 'instagram',
    entry: [
      {
        id: 'num-a',
        messaging: [{ sender: { id: sender }, recipient: { id: recipient }, message }],
      },
    ],
  });
  await post(instagram, dm({ mid: 'm1', text: 'hi' }), APP_A.secret);
  assert.deepEqual(jobs, ['a']);
  const echo = { mid: 'm2', text: 'hello', is_echo: true, app_id: Number(APP_A.id) };
  const reply = await post(instagram, dm(echo, 'num-a', 'guest'), APP_A.secret);
  assert.equal(reply.ignored, 1);
  assert.equal(jobs.length, 1);
  await assert.rejects(post(instagram, dm({ mid: 'm3', text: 'x' }), ENV.metaAppSecret));
});
