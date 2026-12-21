import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { HotelSecretService } from '../../src/hotels/hotel-secret.service';
import { ConfigService } from '../../src/config/config.service';
import { HotelSecretRepository } from '../../src/prisma/mongo/repositories/hotel-secret.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { MetaAppService } from '../../src/hotels/meta-app.service';
import { mongoClient } from '../../src/prisma/mongo.client';
import { expiryWarning } from '../../src/instagram/token-expiry.service';
import { inspectInstagramToken, type InstagramTokenInfo } from '../../src/instagram/token-info';
import { flag, graph, hasFlag } from './meta-graph';
import { promptHidden } from './prompt';

/**
 * Connects and verifies a hotel's Instagram professional account
 * (Instagram API with Unified Login).
 *
 *   pnpm ig:set-secret pilot-hotel [--account <username>] [--unsubscribe-legacy]
 *   pnpm ig:check pilot-hotel [--resubscribe]
 *
 * `set` asks for the access token at a hidden prompt (App Dashboard → Instagram
 * → API setup with Unified login → Generate access tokens). It finds the shared
 * Instagram account with /me/assigned_instagram_accounts, reads the token's
 * expiry with debug_token, stores the token encrypted, enables the channel and
 * subscribes the account to the Meta app's `messages` webhook.
 *
 * --unsubscribe-legacy removes the old Instagram-login subscription (from the
 * stored token, or INSTAGRAM_USER_ACCESS_TOKEN) so DMs aren't delivered twice:
 * message ids differ between the two connections, so dedupe can't catch it.
 */

// messaging_postbacks carries card button taps (Explore / Book now).
const FIELDS = 'messages,messaging_postbacks';
const REQUIRED_SCOPES = ['instagram_basic', 'instagram_manage_messages'];
const LEGACY_BASE = 'https://graph.instagram.com';

interface AssignedAccount {
  id: string;
  username?: string;
}

async function main(): Promise<void> {
  const command = process.argv[2]?.trim();
  const positional = process.argv[3]?.trim();
  const slug =
    (positional && !positional.startsWith('--') ? positional : undefined) ??
    process.env.SEED_HOTEL_SLUG?.trim() ??
    'pilot-hotel';
  if (command !== 'set' && command !== 'check') {
    throw new Error('Usage: pnpm ig:set-secret <slug> | pnpm ig:check <slug>');
  }

  const config = new ConfigService();
  const base = `${config.instagramGraphBase}/${config.instagramApiVersion}`;
  const hotels = new HotelRepository();
  const secrets = new HotelSecretService(new HotelSecretRepository(), config);
  const metaApp = new MetaAppService(new HotelSecretRepository(), config);

  await mongoClient.$connect();
  try {
    const hotel = await hotels.findBySlug(slug);
    if (!hotel) throw new Error(`Hotel "${slug}" not found. Run pnpm seed:pilot first.`);

    if (command === 'set') {
      // Read the legacy token before the new one overwrites it.
      const legacy = hasFlag('unsubscribe-legacy')
        ? ((await secrets.instagram(hotel.id))?.token ??
          process.env.INSTAGRAM_USER_ACCESS_TOKEN?.trim())
        : undefined;

      const token = await promptHidden('Instagram (Unified login) access token (input hidden): ');
      if (!token) throw new Error('A token is required.');

      const info = await inspectInstagramToken(config, await metaApp.credentials(hotel.id), token);
      if (!info.valid) throw new Error(`Meta says the token is not valid: ${info.error ?? '?'}`);
      warnMissingScopes(info);

      const account = await pickAccount(base, token);
      await secrets.setInstagram({
        hotelId: hotel.id,
        token,
        expiresAt: info.expiresAt,
        neverExpires: info.neverExpires,
      });
      await hotels.update(hotel.id, {
        channel: {
          ...hotel.channel,
          instagramEnabled: true,
          instagramAccountId: account.id,
          instagramUsername: account.username ?? null,
        },
      });

      await graph(
        'POST',
        `${base}/${account.id}/subscribed_apps`,
        { subscribed_fields: FIELDS },
        token,
      );

      console.log(`Stored encrypted Instagram credentials for ${hotel.slug}.`);
      console.log(`account:  @${account.username ?? '?'} (${account.id})`);
      console.log(`webhook:  account subscribed to "${FIELDS}"`);
      console.log(`expires:  ${describeExpiry(info)}`);

      if (hasFlag('unsubscribe-legacy')) {
        await unsubscribeLegacy(account.id, legacy, token);
      }
      console.log('Next: pnpm ig:webhook --url https://<tunnel> (once per app/tunnel).');
      return;
    }

    // check
    const credentials = await secrets.instagram(hotel.id);
    if (!credentials) throw new Error(`No usable Instagram credentials for ${hotel.slug}.`);
    const accountId = hotel.channel.instagramAccountId;
    if (!accountId) throw new Error('Hotel has no channel.instagramAccountId set.');

    const app = await metaApp.credentials(hotel.id);
    const info = await inspectInstagramToken(config, app, credentials.token).catch(
      (error: Error) => {
        throw new Error(
          `Meta could not read the stored token (${error.message}). It is probably an old ` +
            'Instagram-login token: run pnpm ig:set-secret with a Unified login token.',
        );
      },
    );
    const accounts = info.valid ? await listAccounts(base, credentials.token) : [];
    const subscribed = info.valid
      ? await graph<{ data: Array<{ subscribed_fields?: string[] }> }>(
          'GET',
          `${base}/${accountId}/subscribed_apps`,
          {},
          credentials.token,
        )
      : { data: [] };
    let fields = subscribed.data.flatMap((app) => app.subscribed_fields ?? []);
    // --resubscribe adds any missing webhook field (e.g. postbacks for card taps).
    const missingFields = FIELDS.split(',').filter((field) => !fields.includes(field));
    if (info.valid && missingFields.length && hasFlag('resubscribe')) {
      await graph(
        'POST',
        `${base}/${accountId}/subscribed_apps`,
        { subscribed_fields: FIELDS },
        credentials.token,
      );
      console.log(`resubscribed:     added ${missingFields.join(', ')}`);
      fields = FIELDS.split(',');
    }
    const own = accounts.find((candidate) => candidate.id === accountId);

    console.log(`hotel:            ${hotel.slug}`);
    console.log(`enabled:          ${hotel.channel.instagramEnabled}`);
    console.log(
      `account:          @${own?.username ?? hotel.channel.instagramUsername ?? '?'} (${accountId})`,
    );
    console.log(`token covers it:  ${own ? 'yes' : 'NO'}`);
    console.log(`token valid:      ${info.valid ? 'yes' : `NO (${info.error ?? '?'})`}`);
    console.log(`token expires:    ${describeExpiry(info)}`);
    console.log(`scopes:           ${info.scopes.join(', ') || '(none)'}`);
    console.log(`subscribed:       ${fields.join(', ') || '(none)'}`);
    console.log(
      `webhook config:   ${app && config.instagramVerifyToken ? 'ok' : 'MISSING Meta app or INSTAGRAM_VERIFY_TOKEN'}`,
    );
    console.log(`webhook URL:      ${config.appBaseUrl}/api/webhooks/instagram`);
    warnMissingScopes(info);
    const warning = expiryWarning(info);
    if (warning) console.log(`WARNING: token ${warning}; reconnect with pnpm ig:set-secret.`);
  } finally {
    await mongoClient.$disconnect();
  }
}

async function listAccounts(base: string, token: string): Promise<AssignedAccount[]> {
  const response = await graph<{ data?: AssignedAccount[] }>(
    'GET',
    `${base}/me/assigned_instagram_accounts`,
    { fields: 'id,username' },
    token,
  );
  return response.data ?? [];
}

/** The token can cover several accounts; --account picks one by username. */
async function pickAccount(base: string, token: string): Promise<AssignedAccount> {
  const accounts = await listAccounts(base, token);
  if (accounts.length === 0) {
    throw new Error('The token covers no Instagram account. Share one when generating the token.');
  }
  const wanted = flag('account')?.replace(/^@/, '').toLowerCase();
  if (wanted) {
    const match = accounts.find((account) => account.username?.toLowerCase() === wanted);
    if (!match)
      throw new Error(`@${wanted} is not covered by this token. Covered: ${names(accounts)}`);
    return match;
  }
  if (accounts.length > 1) {
    throw new Error(
      `The token covers several accounts (${names(accounts)}); pass --account <username>.`,
    );
  }
  return accounts[0];
}

async function unsubscribeLegacy(
  accountId: string,
  legacyToken: string | undefined,
  newToken: string,
): Promise<void> {
  if (!legacyToken || legacyToken === newToken) {
    console.log('legacy:   no Instagram-login token found; nothing to unsubscribe.');
    return;
  }
  try {
    await graph('DELETE', `${LEGACY_BASE}/${accountId}/subscribed_apps`, {}, legacyToken);
    console.log('legacy:   removed the old Instagram-login webhook subscription.');
  } catch (error) {
    console.log(
      `legacy:   could not remove the old subscription (${(error as Error).message}). ` +
        'Clear the callback in App Dashboard → Instagram → API setup with Instagram login.',
    );
  }
}

function describeExpiry(info: InstagramTokenInfo): string {
  if (info.neverExpires) return 'never';
  if (!info.expiresAt) return 'unknown';
  const days = Math.floor((info.expiresAt.getTime() - Date.now()) / 86_400_000);
  return `${info.expiresAt.toISOString()} (${days} days left)`;
}

function warnMissingScopes(info: InstagramTokenInfo): void {
  const missing = REQUIRED_SCOPES.filter((scope) => !info.scopes.includes(scope));
  if (missing.length) {
    console.log(`WARNING: token is missing ${missing.join(', ')}; messaging will fail.`);
  }
}

function names(accounts: AssignedAccount[]): string {
  return accounts.map((account) => `@${account.username ?? account.id}`).join(', ');
}

main().catch((error: unknown) => {
  console.error('Instagram setup failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
