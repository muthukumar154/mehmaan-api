import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { SupabaseStorage } from '../../src/content/storage/supabase.storage';

/**
 * Creates the private Supabase Storage bucket for uploads (idempotent), then
 * proves the key works with a write, read and delete of a probe file.
 *
 *   pnpm storage:setup
 */
async function main(): Promise<void> {
  const config = new ConfigService();
  const supabase = config.supabaseStorage;
  if (!supabase) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env first.');

  const storage = new SupabaseStorage(supabase);
  const created = await storage.ensureBucket();
  console.log(`bucket:  ${supabase.bucket} (${created ? 'created, private' : 'already exists'})`);

  const key = `_probe/${Date.now()}.txt`;
  await storage.put(key, Buffer.from('mehmaan storage probe'), 'text/plain');
  const stream = await storage.stream(key);
  if (!stream) throw new Error('Probe upload succeeded but the file could not be read back.');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  await storage.remove(key);
  if ((await storage.stream(key)) !== null) throw new Error('Probe file was not deleted.');
  console.log(`probe:   write, read (${Buffer.concat(chunks).length} bytes) and delete OK`);

  if (config.storageDriver !== 'supabase') {
    console.log(
      'note:    STORAGE_DRIVER is not "supabase" yet, so the API still stores files on local disk.',
    );
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exit(1);
});
