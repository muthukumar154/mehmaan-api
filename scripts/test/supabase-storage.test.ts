/**
 * Unit tests for the Supabase Storage driver (fetch is stubbed; no network).
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SupabaseStorage } from '../../src/content/storage/supabase.storage';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function stub(respond: (call: Call) => Response): { storage: SupabaseStorage; calls: Call[] } {
  const calls: Call[] = [];
  const fakeFetch = ((url: string, init: RequestInit) => {
    const call = {
      method: String(init.method),
      url,
      headers: init.headers as Record<string, string>,
      body: init.body,
    };
    calls.push(call);
    return Promise.resolve(respond(call));
  }) as unknown as typeof fetch;
  const storage = new SupabaseStorage({
    url: 'https://ref.supabase.co',
    serviceRoleKey: 'service-key',
    bucket: 'media',
    fetch: fakeFetch,
  });
  return { storage, calls };
}

void test('put: uploads to the object path with auth, mime type and upsert', async () => {
  const { storage, calls } = stub(() => new Response('{}', { status: 200 }));
  await storage.put('hotel1/file 1.png', Buffer.from('img'), 'image/png');

  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://ref.supabase.co/storage/v1/object/media/hotel1/file%201.png');
  assert.equal(calls[0].headers.authorization, 'Bearer service-key');
  assert.equal(calls[0].headers.apikey, 'service-key');
  assert.equal(calls[0].headers['content-type'], 'image/png');
  assert.equal(calls[0].headers['x-upsert'], 'true');
});

void test('put: a failed upload throws with the status', async () => {
  const { storage } = stub(() => new Response('denied', { status: 403 }));
  await assert.rejects(storage.put('h/f.png', Buffer.from('x'), 'image/png'), /upload failed.*403/);
});

void test('stream: returns the bytes, and null for a missing object (404 or 400 not_found)', async () => {
  const ok = stub(() => new Response('hello', { status: 200 }));
  const stream = await ok.storage.stream('h/f.txt');
  assert.ok(stream);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  assert.equal(Buffer.concat(chunks).toString(), 'hello');

  const missing = stub(() => new Response('{}', { status: 404 }));
  assert.equal(await missing.storage.stream('h/f.txt'), null);

  const legacy = stub(
    () => new Response(JSON.stringify({ statusCode: '404', error: 'not_found' }), { status: 400 }),
  );
  assert.equal(await legacy.storage.stream('h/f.txt'), null);

  const broken = stub(() => new Response('boom', { status: 500 }));
  await assert.rejects(broken.storage.stream('h/f.txt'), /download failed.*500/);
});

void test('remove: bulk-deletes the key from the bucket', async () => {
  const { storage, calls } = stub(() => new Response('[]', { status: 200 }));
  await storage.remove('h/f.png');
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(calls[0].url, 'https://ref.supabase.co/storage/v1/object/media');
  assert.deepEqual(JSON.parse(String(calls[0].body)), { prefixes: ['h/f.png'] });
});

void test('keys that could escape their folder are refused before any request', async () => {
  const { storage, calls } = stub(() => new Response('{}', { status: 200 }));
  for (const key of ['../secret', 'h/../../x', '/abs', 'h//f', '']) {
    await assert.rejects(storage.put(key, Buffer.from('x'), 'text/plain'), /Invalid storage key/);
  }
  assert.equal(calls.length, 0);
});

void test('ensureBucket: creates a private bucket only when it is missing', async () => {
  const missing = stub((call) =>
    call.method === 'GET'
      ? new Response('{}', { status: 404 })
      : new Response('{}', { status: 200 }),
  );
  assert.equal(await missing.storage.ensureBucket(), true);
  assert.deepEqual(JSON.parse(String(missing.calls[1].body)), {
    id: 'media',
    name: 'media',
    public: false,
  });

  const present = stub(() => new Response('{}', { status: 200 }));
  assert.equal(await present.storage.ensureBucket(), false);
  assert.equal(present.calls.length, 1);
});
