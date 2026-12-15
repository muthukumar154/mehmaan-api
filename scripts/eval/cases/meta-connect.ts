import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '../../../src/config/config.service';
import { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { MetaAppService } from '../../../src/hotels/meta-app.service';
import { MetaConnectService } from '../../../src/hotels/meta-connect.service';
import { MetaGraph, MetaGraphError } from '../../../src/hotels/meta-graph';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { HotelSecretRepository } from '../../../src/prisma/mongo/repositories/hotel-secret.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import { assert, assertEqual } from '../assert';

/**
 * Admin "Verify & connect" for WhatsApp and Instagram against a fake Meta:
 * a rejected token never replaces the stored one, a good one is stored
 * encrypted and the account is subscribed, the status checks read back, an
 * Instagram token with several accounts asks for a pick, and the webhook
 * check notices a callback pointing elsewhere.
 */

const GOOD = 'EAAG-good-token-0123456789abcdef';
const BAD = 'EAAG-bad-token-0123456789abcdefg';

class FakeMeta extends MetaGraph {
  calls: string[] = [];
  igAccounts = [{ id: '17841400000000001', username: 'eval.hotel' }];
  callback = 'https://connect.eval.example/api/webhooks/whatsapp';

  // eslint-disable-next-line @typescript-eslint/require-await -- matches the async base signature
  override async request<T>(
    method: string,
    url: string,
    params: Record<string, string> = {},
    bearer?: string,
  ): Promise<T> {
    const path = new URL(url).pathname.replace(/^\/v[\d.]+/, '');
    this.calls.push(`${method} ${path}`);
    const token = bearer ?? params.access_token;
    if (path === '/debug_token') {
      const valid = params.input_token === GOOD;
      return {
        data: {
          is_valid: valid,
          expires_at: 0,
          scopes: ['instagram_basic', 'instagram_manage_messages'],
        },
      } as T;
    }
    if (token === BAD) throw new MetaGraphError('Invalid OAuth access token.', 401, 190);
    if (path.endsWith('/subscriptions')) {
      return {
        data: [
          {
            object: 'whatsapp_business_account',
            callback_url: this.callback,
            active: true,
            fields: [{ name: 'messages' }],
          },
          {
            object: 'instagram',
            callback_url: 'https://connect.eval.example/api/webhooks/instagram',
            active: true,
            fields: ['messages'],
          },
        ],
      } as T;
    }
    if (path === '/me/assigned_instagram_accounts') return { data: this.igAccounts } as T;
    if (path.endsWith('/subscribed_apps')) {
      return (
        method === 'POST'
          ? { success: true }
          : {
              data: [
                {
                  id: 'app',
                  subscribed_fields: ['messages'],
                  whatsapp_business_api_data: { id: 'app' },
                },
              ],
            }
      ) as T;
    }
    return {
      id: path.slice(1),
      display_phone_number: '+91 99999 00000',
      verified_name: 'Eval Hotel',
      quality_rating: 'GREEN',
    } as T;
  }
}

export const metaConnectCase = {
  name: 'meta-connect',
  async run() {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }
    const saved = {
      base: process.env.APP_BASE_URL,
      id: process.env.META_APP_ID,
      secret: process.env.META_APP_SECRET,
      key: process.env.HOTEL_CONFIG_ENCRYPTION_KEY,
    };
    process.env.APP_BASE_URL = 'https://connect.eval.example';
    process.env.META_APP_ID = 'app';
    process.env.META_APP_SECRET = 'eval-secret';
    process.env.HOTEL_CONFIG_ENCRYPTION_KEY ||= randomBytes(32).toString('base64');

    const config = new ConfigService();
    const hotels = new HotelRepository();
    const secrets = new HotelSecretService(new HotelSecretRepository(), config);
    const meta = new FakeMeta();
    const service = new MetaConnectService(
      meta,
      secrets,
      hotels,
      config,
      new MetaAppService(new HotelSecretRepository(), config),
    );
    const stamp = Date.now().toString().slice(-9);
    const slug = `meta-eval-${stamp}`;
    const organization = await new OrganizationRepository().create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Meta Eval',
      slug,
    });
    let hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Meta Eval Hotel',
      timezone: 'Asia/Kolkata',
      persona: {
        agentName: 'Asha',
        tone: 'warm',
        greeting: null,
        signOff: null,
        welcomeImageUrl: null,
        defaultLocale: 'en',
        locales: ['en'],
        useEmoji: false,
      },
      provider: { type: 'none', defaultRoomId: null, showPrices: false },
      contact: { phone: null, whatsapp: null, email: null, website: null },
      channel: {
        whatsappEnabled: false,
        whatsappDisplayName: null,
        whatsappPhoneNumberId: null,
        instagramEnabled: false,
        instagramAccountId: null,
        instagramUsername: null,
      },
    });
    const phoneNumberId = `1099${stamp}`;
    try {
      // WhatsApp: bad token → refused, nothing stored.
      const refused = await service
        .connectWhatsApp(hotel, { token: BAD, phoneNumberId, businessAccountId: '20000000001' })
        .then(
          () => null,
          (error: Error) => error,
        );
      assert(
        refused?.message.includes('Invalid OAuth'),
        'bad WhatsApp token is refused with Meta’s reason',
      );
      assertEqual(await secrets.whatsApp(hotel.id), null, 'nothing stored after a refused token');

      const wa = await service.connectWhatsApp(hotel, {
        token: GOOD,
        phoneNumberId,
        businessAccountId: '20000000001',
      });
      assert(wa.ok, `WhatsApp connected: ${JSON.stringify(wa.checks)}`);
      assert(
        meta.calls.includes('POST /20000000001/subscribed_apps'),
        'WABA subscribed to the app',
      );
      assertEqual((await secrets.whatsApp(hotel.id))?.token, GOOD, 'token stored (and decrypts)');
      hotel = (await hotels.findBySlug(slug))!;
      assertEqual(hotel.channel.whatsappEnabled, true, 'WhatsApp enabled');
      assertEqual(hotel.channel.whatsappDisplayName, 'Eval Hotel', 'display name filled from Meta');

      // Bad replacement token keeps the working one; empty token reuses it.
      await service.connectWhatsApp(hotel, { token: BAD, phoneNumberId }).catch(() => undefined);
      assertEqual(
        (await secrets.whatsApp(hotel.id))?.token,
        GOOD,
        'refused replacement keeps the stored token',
      );
      const again = await service.connectWhatsApp(hotel, { token: null, phoneNumberId });
      assert(again.ok, 'reconnect with the stored token');

      // Webhook pointing elsewhere is a warning, not a failure.
      meta.callback = 'https://old-tunnel.example/api/webhooks/whatsapp';
      const moved = await service.whatsAppStatus(hotel);
      assertEqual(
        moved.checks.find((c) => c.key === 'webhook')?.status,
        'warn',
        'stale webhook URL warns',
      );

      // Instagram: several accounts → asks for a pick, stores nothing.
      meta.igAccounts = [
        { id: '17841400000000001', username: 'eval.hotel' },
        { id: '17841400000000002', username: 'other' },
      ];
      const pick = await service.connectInstagram(hotel, { token: GOOD });
      assertEqual(pick.choices?.length, 2, 'two accounts offered');
      assertEqual(await secrets.instagram(hotel.id), null, 'nothing stored before the pick');
      const ig = await service.connectInstagram(hotel, {
        token: GOOD,
        accountId: '17841400000000001',
      });
      assert(ig.ok, `Instagram connected: ${JSON.stringify(ig.checks)}`);
      assert(
        meta.calls.includes('POST /17841400000000001/subscribed_apps'),
        'IG account subscribed',
      );
      hotel = (await hotels.findBySlug(slug))!;
      assertEqual(hotel.channel.instagramAccountId, '17841400000000001', 'account id stored');
      assertEqual(hotel.channel.instagramUsername, 'eval.hotel', 'username stored');

      const invalid = await service.connectInstagram(hotel, { token: BAD }).then(
        () => null,
        (e: Error) => e,
      );
      assert(invalid?.message.includes('not valid'), 'invalid Instagram token refused');
      assertEqual((await secrets.instagram(hotel.id))?.token, GOOD, 'Instagram token kept');
    } finally {
      await mongoClient.hotelSecret
        .deleteMany({ where: { hotelId: hotel.id } })
        .catch(() => undefined);
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
      for (const [name, value] of Object.entries({
        APP_BASE_URL: saved.base,
        META_APP_ID: saved.id,
        META_APP_SECRET: saved.secret,
        HOTEL_CONFIG_ENCRYPTION_KEY: saved.key,
      })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
};
