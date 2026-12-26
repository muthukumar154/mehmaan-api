import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { MetaAppService } from '../../src/hotels/meta-app.service';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { HotelSecretRepository } from '../../src/prisma/mongo/repositories/hotel-secret.repository';
import { mongoClient } from '../../src/prisma/mongo.client';
import {
  flag,
  graph,
  hasFlag,
  preflight,
  printSubscription,
  resolveCallbackUrl,
} from './meta-graph';

/**
 * Configures the Meta app's Instagram webhook — the same thing as App Dashboard →
 * Instagram → API setup with Unified login → Configure webhooks → Verify and
 * save, then subscribing to `messages`. Unified Login notifications go to this
 * app-level `instagram` object.
 *
 *   pnpm ig:webhook --hotel <slug> --url https://<tunnel>.trycloudflare.com
 *   pnpm ig:webhook --hotel <slug> --status
 *
 * It uses the Meta app saved for that hotel, else the one in .env
 * (see MetaAppService). The handshake token is
 * INSTAGRAM_VERIFY_TOKEN. Each hotel's account is subscribed by pnpm ig:set-secret.
 */

const WEBHOOK_PATH = '/api/webhooks/instagram';
const OBJECT = 'instagram';
// messaging_postbacks carries card button taps (Explore / Book now, a shop's
// Order / Sizes); comments carries comments on a shop's posts, answered by DM.
// Saving the webhook adds these fields at Meta; it never removes others.
const FIELDS = ['messages', 'messaging_postbacks', 'comments'];

async function main(): Promise<void> {
  const config = new ConfigService();
  const slug = flag('hotel');
  const hotel = slug ? await new HotelRepository().findBySlug(slug) : null;
  if (!hotel) throw new Error('Pass --hotel <slug>: each business can have its own Meta app.');
  const app = await new MetaAppService(new HotelSecretRepository(), config).credentials(hotel.id);
  if (!app) throw new Error(`${hotel.slug} has no Meta app, and the server env has none either.`);
  const appId = flag('app-id') ?? app.id;
  const verifyToken = config.instagramVerifyToken;
  const base = `${config.instagramGraphBase}/${config.instagramApiVersion}`;

  const appToken = `${appId}|${app.secret}`;

  if (hasFlag('status')) {
    await printSubscription({ base, appId, appToken, object: OBJECT, fields: FIELDS });
    return;
  }

  if (!verifyToken) throw new Error('INSTAGRAM_VERIFY_TOKEN is missing from .env.');
  const rawUrl = flag('url') ?? config.appBaseUrl;
  if (!rawUrl) throw new Error('Pass --url https://<your-tunnel> or set APP_BASE_URL.');
  const callbackUrl = resolveCallbackUrl(rawUrl, WEBHOOK_PATH);

  if (!hasFlag('skip-preflight')) {
    await preflight(callbackUrl, verifyToken, 'INSTAGRAM_VERIFY_TOKEN');
  }

  await graph('POST', `${base}/${appId}/subscriptions`, {
    object: OBJECT,
    callback_url: callbackUrl,
    verify_token: verifyToken,
    fields: FIELDS.join(','),
    include_values: 'true',
    access_token: appToken,
  });
  console.log(`✓ Meta verified and saved the webhook, subscribed to: ${FIELDS.join(', ')}`);

  console.log('');
  await printSubscription({ base, appId, appToken, object: OBJECT, fields: FIELDS });
}

main()
  .catch((error: unknown) => {
    console.error('Webhook setup failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => mongoClient.$disconnect());
