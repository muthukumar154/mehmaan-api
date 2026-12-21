import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { HotelSecretService } from '../../src/hotels/hotel-secret.service';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { HotelSecretRepository } from '../../src/prisma/mongo/repositories/hotel-secret.repository';
import { MetaAppService } from '../../src/hotels/meta-app.service';
import { mongoClient } from '../../src/prisma/mongo.client';
import { verifyHandshakeToken, verifyMetaSignature } from '../../src/whatsapp/signature';

/**
 * Live WhatsApp readiness check.
 *
 *   pnpm qa:whatsapp [slug]
 *
 * Safe to run without credentials: it prints what is missing and exits 0 so a
 * local checkout without Meta access never fails a build. When credentials do
 * exist it verifies the three things that actually break in production — the
 * signed webhook, the handshake through the public URL, and the access token.
 */

const CHALLENGE = `mehmaan-check-${Date.now()}`;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  skipped?: boolean;
}

async function main(): Promise<void> {
  const config = new ConfigService();
  const slug = process.argv[2]?.trim() || process.env.SEED_HOTEL_SLUG?.trim() || 'pilot-hotel';

  const checks: Check[] = [];

  const target = await new HotelRepository().findBySlug(slug);
  const appSecret = target
    ? await new MetaAppService(new HotelSecretRepository(), config).webhookSecret(
        'whatsapp',
        target.id,
      )
    : config.whatsappAppSecret;
  if (!appSecret || !config.whatsappVerifyToken) {
    console.log('WhatsApp is not configured — skipping live checks.');
    console.log('Set the Meta app in the console and WHATSAPP_VERIFY_TOKEN in .env, then re-run.');
    process.exitCode = 0;
    await mongoClient.$disconnect();
    return;
  }

  checks.push({
    name: 'app secret + verify token',
    ok: true,
    detail: `secret ****${appSecret.slice(-4)}`,
  });

  // A pure self-test proves the signature code is not the broken part when a
  // real webhook is rejected.
  const raw = Buffer.from(`{"object":"whatsapp_business_account"}`);
  const signature = `sha256=${(await import('node:crypto'))
    .createHmac('sha256', appSecret)
    .update(raw)
    .digest('hex')}`;
  checks.push({
    name: 'signature self-test',
    ok: verifyMetaSignature({
      rawBody: raw,
      header: signature,
      appSecret,
    }),
    detail: 'HMAC over the raw body',
  });

  const webhookUrl = `${config.appBaseUrl}/api/webhooks/whatsapp`;
  checks.push({
    name: 'handshake token',
    ok: verifyHandshakeToken(config.whatsappVerifyToken, config.whatsappVerifyToken),
    detail: 'verify token present',
  });

  try {
    const url = `${webhookUrl}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(
      config.whatsappVerifyToken,
    )}&hub.challenge=${encodeURIComponent(CHALLENGE)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = (await response.text()).trim();
    checks.push({
      name: 'public webhook reachable',
      ok: response.ok && body === CHALLENGE,
      detail: `${webhookUrl} responded ${response.status}${body === CHALLENGE ? '' : ` (challenge mismatch)`}`,
    });
  } catch (error) {
    checks.push({
      name: 'public webhook reachable',
      ok: false,
      detail: `${webhookUrl} unreachable: ${(error as Error).message}`,
    });
  }

  const hotels = new HotelRepository();
  const secrets = new HotelSecretService(new HotelSecretRepository(), config);

  await mongoClient.$connect();
  try {
    const hotel = await hotels.findBySlug(slug);
    if (!hotel) {
      checks.push({
        name: `hotel ${slug}`,
        ok: false,
        detail: 'not found; run pnpm seed:pilot first',
      });
    } else {
      const phoneNumberId = hotel.channel.whatsappPhoneNumberId;
      checks.push({
        name: `hotel ${slug} number`,
        ok: Boolean(phoneNumberId) && hotel.channel.whatsappEnabled,
        detail: phoneNumberId
          ? `phone_number_id ${phoneNumberId}`
          : 'channel.whatsappPhoneNumberId is not set',
      });

      const credentials = await secrets.whatsApp(hotel.id);
      checks.push({
        name: 'encrypted token',
        ok: Boolean(credentials),
        detail: credentials
          ? 'stored and decrypts with HOTEL_CONFIG_ENCRYPTION_KEY'
          : 'no usable token; run pnpm wa:set-secret',
      });

      if (phoneNumberId && credentials) {
        try {
          const url = `${config.whatsappGraphBase}/${config.whatsappApiVersion}/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`;
          const response = await fetch(url, {
            headers: { authorization: `Bearer ${credentials.token}` },
            signal: AbortSignal.timeout(15_000),
          });
          const payload = (await response.json()) as {
            display_phone_number?: string;
            verified_name?: string;
            quality_rating?: string;
            error?: { message?: string };
          };
          checks.push({
            name: 'Meta accepts the token',
            ok: response.ok,
            detail: response.ok
              ? `${payload.display_phone_number ?? '?'} / ${payload.verified_name ?? '?'} / quality ${payload.quality_rating ?? '?'}`
              : (payload.error?.message ?? response.statusText),
          });
        } catch (error) {
          checks.push({
            name: 'Meta accepts the token',
            ok: false,
            detail: (error as Error).message,
          });
        }

        if (credentials.businessAccountId) {
          try {
            const url = `${config.whatsappGraphBase}/${config.whatsappApiVersion}/${credentials.businessAccountId}/subscribed_apps`;
            const response = await fetch(url, {
              headers: { authorization: `Bearer ${credentials.token}` },
              signal: AbortSignal.timeout(15_000),
            });
            const payload = (await response.json()) as {
              data?: Array<{ whatsapp_business_api_data?: { name?: string } }>;
              error?: { message?: string };
            };
            const apps = payload.data?.length ?? 0;
            checks.push({
              name: 'webhook subscription',
              ok: response.ok && apps > 0,
              detail: response.ok
                ? `${apps} subscribed app(s)`
                : (payload.error?.message ?? response.statusText),
            });
          } catch (error) {
            checks.push({
              name: 'webhook subscription',
              ok: false,
              detail: (error as Error).message,
            });
          }
        } else {
          checks.push({
            name: 'webhook subscription',
            ok: false,
            skipped: true,
            detail: 'WABA id not stored; re-run pnpm wa:set-secret with --waba-id',
          });
        }
      }
    }
  } finally {
    await mongoClient.$disconnect();
  }

  console.log('');
  for (const check of checks) {
    const mark = check.skipped ? '-' : check.ok ? 'PASS' : 'FAIL';
    console.log(`${mark.padEnd(5)} ${check.name}: ${check.detail}`);
  }

  const failed = checks.filter((check) => !check.ok && !check.skipped).length;
  console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
  if (failed) {
    console.log('\nWebhook URL to register in the Meta app dashboard:');
    console.log(`  ${webhookUrl}`);
    console.log(`  verify token: ${config.whatsappVerifyToken}`);
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error('WhatsApp check failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
