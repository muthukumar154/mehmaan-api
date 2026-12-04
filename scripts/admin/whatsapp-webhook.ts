import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import {
  flag,
  graph,
  hasFlag,
  preflight,
  printSubscription,
  resolveCallbackUrl,
} from './meta-graph';

/**
 * Configures the Meta app's WhatsApp webhook from the command line — the same thing as
 * App Dashboard → WhatsApp → Configuration → Webhook → Edit → Verify and save, then
 * subscribing to the `messages` field.
 *
 *   pnpm wa:webhook --url https://<tunnel>.trycloudflare.com
 *   pnpm wa:webhook --url https://<tunnel>.trycloudflare.com --hotel pilot-hotel
 *   pnpm wa:webhook --status
 *
 * Needs in .env: WHATSAPP_APP_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN.
 * --url defaults to APP_BASE_URL; "/api/webhooks/whatsapp" is appended when missing.
 *
 * Steps:
 *   1. Preflight: performs Meta's GET handshake against the URL itself, so a dead tunnel
 *      or wrong verify token fails here with a clear message instead of inside Meta.
 *   2. POST /{app-id}/subscriptions (object=whatsapp_business_account, fields=messages).
 *      Meta runs the handshake again and only saves if it passes ("turns green").
 *   3. With --hotel: POST /{waba-id}/subscribed_apps using the hotel's stored token, so
 *      that WABA actually delivers its events to this app.
 *   4. Reads the subscription back and prints it.
 */

const WEBHOOK_PATH = '/api/webhooks/whatsapp';
const OBJECT = 'whatsapp_business_account';
const FIELDS = ['messages'];

async function subscribeWaba(base: string, slug: string): Promise<void> {
  // Imported lazily so the plain webhook setup never needs Mongo.
  const { HotelSecretService } = await import('../../src/hotels/hotel-secret.service');
  const { HotelSecretRepository } =
    await import('../../src/prisma/mongo/repositories/hotel-secret.repository');
  const { HotelRepository } = await import('../../src/prisma/mongo/repositories/hotel.repository');
  const { mongoClient } = await import('../../src/prisma/mongo.client');

  await mongoClient.$connect();
  try {
    const hotel = await new HotelRepository().findBySlug(slug);
    if (!hotel) throw new Error(`Hotel "${slug}" not found.`);
    const credentials = await new HotelSecretService(
      new HotelSecretRepository(),
      new ConfigService(),
    ).whatsApp(hotel.id);
    if (!credentials)
      throw new Error(`No WhatsApp credentials for ${slug}. Run pnpm wa:set-secret.`);
    if (!credentials.businessAccountId) {
      throw new Error(`No WABA id stored for ${slug}. Re-run pnpm wa:set-secret with --waba-id.`);
    }

    const url = `${base}/${credentials.businessAccountId}/subscribed_apps`;
    await graph('POST', url, {}, credentials.token);
    const { data } = await graph<{
      data: Array<{ whatsapp_business_api_data?: { name?: string } }>;
    }>('GET', url, {}, credentials.token);
    const names = data.map((a) => a.whatsapp_business_api_data?.name ?? '?').join(', ');
    console.log(`✓ WABA ${credentials.businessAccountId} subscribed to app (apps: ${names})`);
  } finally {
    await mongoClient.$disconnect();
  }
}

async function main(): Promise<void> {
  const config = new ConfigService();
  const appId = flag('app-id') ?? process.env.WHATSAPP_APP_ID?.trim();
  const appSecret = config.whatsappAppSecret;
  const verifyToken = config.whatsappVerifyToken;
  const base = `${config.whatsappGraphBase}/${config.whatsappApiVersion}`;

  if (!appId)
    throw new Error(
      'Set WHATSAPP_APP_ID in .env (App Dashboard → App settings → Basic) or pass --app-id.',
    );
  if (!appSecret) throw new Error('WHATSAPP_APP_SECRET is missing from .env.');
  const appToken = `${appId}|${appSecret}`;

  if (hasFlag('status')) {
    await printSubscription({ base, appId, appToken, object: OBJECT, fields: FIELDS });
    return;
  }

  if (!verifyToken) throw new Error('WHATSAPP_VERIFY_TOKEN is missing from .env.');
  const rawUrl = flag('url') ?? config.appBaseUrl;
  if (!rawUrl) throw new Error('Pass --url https://<your-tunnel> or set APP_BASE_URL.');
  const callbackUrl = resolveCallbackUrl(rawUrl, WEBHOOK_PATH);

  if (!hasFlag('skip-preflight'))
    await preflight(callbackUrl, verifyToken, 'WHATSAPP_VERIFY_TOKEN');

  await graph('POST', `${base}/${appId}/subscriptions`, {
    object: OBJECT,
    callback_url: callbackUrl,
    verify_token: verifyToken,
    fields: FIELDS.join(','),
    include_values: 'true',
    access_token: appToken,
  });
  console.log(`✓ Meta verified and saved the webhook, subscribed to: ${FIELDS.join(', ')}`);

  const hotel = flag('hotel');
  if (hotel) await subscribeWaba(base, hotel);

  console.log('');
  await printSubscription({ base, appId, appToken, object: OBJECT, fields: FIELDS });
}

main().catch((error: unknown) => {
  console.error('Webhook setup failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
