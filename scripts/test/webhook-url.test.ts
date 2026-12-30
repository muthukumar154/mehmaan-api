import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigService } from '../../src/config/config.service';
import { resolveCallbackUrl, webhookUrl } from '../../src/hotels/meta-connect.service';
import { MAX_PREVIOUS_SLUGS, previousSlugsAfter, slugSchema } from '../../src/hotels/slug';

// Built without reading process.env, so only the fields under test matter.
const config = (env: Record<string, unknown>) =>
  Object.assign(Object.create(ConfigService.prototype) as ConfigService, {
    env: { PORT: 3000, NODE_ENV: 'development', ...env },
  });

void test('each business gets its own webhook address', () => {
  assert.equal(
    webhookUrl('https://api.example.com/', 'whatsapp', 'nest-realty'),
    'https://api.example.com/api/webhooks/whatsapp/nest-realty',
  );
  assert.equal(
    webhookUrl('https://api.example.com', 'instagram', 'rebel'),
    'https://api.example.com/api/webhooks/instagram/rebel',
  );
});

void test('a pasted address becomes this business address', () => {
  const path = '/api/webhooks/whatsapp';
  for (const raw of [
    'https://t.ngrok.app',
    'https://t.ngrok.app/',
    'https://t.ngrok.app/api/webhooks/whatsapp',
    'https://t.ngrok.app/api/webhooks/whatsapp/rebel',
    'https://t.ngrok.app/api/webhooks/instagram/other?x=1',
  ]) {
    assert.equal(
      resolveCallbackUrl(raw, path, 'nest-realty'),
      'https://t.ngrok.app/api/webhooks/whatsapp/nest-realty',
    );
  }
  assert.equal(
    resolveCallbackUrl('https://h.test/prefix/', path, 'a'),
    'https://h.test/prefix/api/webhooks/whatsapp/a',
  );
  assert.equal(resolveCallbackUrl('https://h.test', path), 'https://h.test/api/webhooks/whatsapp');
  assert.throws(() => resolveCallbackUrl('http://h.test', path, 'a'));
});

void test('the public address follows the dev tunnel, and the server URL in production', () => {
  const tunnel = 'https://t.ngrok.app';
  const server = 'https://api.example.com';
  assert.equal(config({ PUBLIC_TUNNEL_URL: tunnel, APP_BASE_URL: server }).appBaseUrl, tunnel);
  assert.equal(config({ PUBLIC_TUNNEL_URL: '', APP_BASE_URL: server + '/' }).appBaseUrl, server);
  assert.equal(
    config({ NODE_ENV: 'production', PUBLIC_TUNNEL_URL: tunnel, APP_BASE_URL: server }).appBaseUrl,
    server,
  );
  assert.equal(config({}).appBaseUrl, 'http://localhost:3000');
});

void test('changing a slug keeps the old one, newest last, without repeats', () => {
  assert.deepEqual(previousSlugsAfter([], 'nest-realty', 'green-home'), ['nest-realty']);
  // Moving back to an old address takes it off the list.
  assert.deepEqual(previousSlugsAfter(['nest-realty'], 'green-home', 'nest-realty'), [
    'green-home',
  ]);
  assert.deepEqual(previousSlugsAfter(['a', 'b'], 'a', 'c'), ['b', 'a']);
  const many = Array.from({ length: 12 }, (_, i) => `s${i}`);
  const after = previousSlugsAfter(many, 'now', 'next');
  assert.equal(after.length, MAX_PREVIOUS_SLUGS);
  assert.equal(after.at(-1), 'now');
  assert.equal(slugSchema.parse(' Green-Home '), 'green-home');
  assert.throws(() => slugSchema.parse('green home'));
  assert.throws(() => slugSchema.parse('-x-'));
});
