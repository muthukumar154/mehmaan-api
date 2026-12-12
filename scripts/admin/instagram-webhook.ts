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
 * Configures the Meta app's Instagram webhook — the same thing as App Dashboard →
 * Instagram → API setup with Unified login → Configure webhooks → Verify and
 * save, then subscribing to `messages`. Unified Login notifications go to this
 * app-level `instagram` object.
 *
 *   pnpm ig:webhook --url https://<tunnel>.trycloudflare.com
 *   pnpm ig:webhook --status
 *
 * It uses the Meta app id/secret: META_APP_ID/META_APP_SECRET, falling back to
 * WHATSAPP_APP_ID/WHATSAPP_APP_SECRET (the same app). The handshake token is
 * INSTAGRAM_VERIFY_TOKEN. Each hotel's account is subscribed by pnpm ig:set-secret.
 */

const WEBHOOK_PATH = '/api/webhooks/instagram';
const OBJECT = 'instagram';
// messaging_postbacks carries card button taps (Explore / Book now).
const FIELDS = ['messages', 'messaging_postbacks'];

async function main(): Promise<void> {
  const config = new ConfigService();
  const appId = flag('app-id') ?? config.metaAppId;
  const appSecret = config.metaAppSecret;
  const verifyToken = config.instagramVerifyToken;
  const base = `${config.instagramGraphBase}/${config.instagramApiVersion}`;

  if (!appId) throw new Error('Set META_APP_ID (or WHATSAPP_APP_ID) in .env, or pass --app-id.');
  if (!appSecret) throw new Error('Set META_APP_SECRET (or WHATSAPP_APP_SECRET) in .env.');
  const appToken = `${appId}|${appSecret}`;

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

main().catch((error: unknown) => {
  console.error('Webhook setup failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
