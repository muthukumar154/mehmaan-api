import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { HotelSecretService } from '../../src/hotels/hotel-secret.service';
import { ConfigService } from '../../src/config/config.service';
import { HotelSecretRepository } from '../../src/prisma/mongo/repositories/hotel-secret.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { mongoClient } from '../../src/prisma/mongo.client';

/**
 * Provisions and verifies a hotel's WhatsApp Cloud API credentials.
 *
 *   pnpm wa:set-secret pilot-hotel --phone-number-id 1234567890
 *   pnpm wa:check pilot-hotel
 *
 * The token is typed at a hidden prompt and encrypted before it is stored, so it
 * never appears in shell history, argv, logs or git. The phone number id is not
 * secret (Meta sends it on every webhook), so it lives on the hotel document.
 */

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      stdin.pause();
      stdin.off('data', onData);
      resolve(
        chunk
          .toString()
          .replace(/[\r\n]+$/, '')
          .trim(),
      );
    };
    stdin.on('data', onData);
  });
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const finish = () => {
      stdin.setRawMode?.(wasRaw ?? false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      resolve(value.trim());
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          stdin.setRawMode?.(wasRaw ?? false);
          stdin.pause();
          process.stdout.write('\nAborted.\n');
          process.exit(1);
        }
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish();
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };

    stdin.on('data', onData);
  });
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1]?.trim() : undefined;
}

async function main(): Promise<void> {
  const command = process.argv[2]?.trim();
  const slug = process.argv[3]?.trim() ?? process.env.SEED_HOTEL_SLUG?.trim() ?? 'pilot-hotel';

  if (command !== 'set' && command !== 'check') {
    throw new Error('Usage: pnpm wa:set-secret <slug> | pnpm wa:check <slug>');
  }

  const config = new ConfigService();
  const hotels = new HotelRepository();
  const secrets = new HotelSecretService(new HotelSecretRepository(), config);

  await mongoClient.$connect();
  try {
    const hotel = await hotels.findBySlug(slug);
    if (!hotel) throw new Error(`Hotel "${slug}" not found. Run pnpm seed:pilot first.`);

    if (command === 'set') {
      const token = await promptHidden('Cloud API access token (input hidden): ');
      if (!token) throw new Error('A token is required.');

      const phoneNumberId = flag('phone-number-id') ?? hotel.channel.whatsappPhoneNumberId ?? '';
      const businessAccountId = flag('waba-id') ?? (await prompt('WABA id (optional): '));

      const resolvedPhoneNumberId =
        phoneNumberId || (await prompt('phone_number_id (required for routing): '));
      if (!resolvedPhoneNumberId) throw new Error('phone_number_id is required.');

      await secrets.setWhatsApp({
        hotelId: hotel.id,
        token,
        businessAccountId: businessAccountId || null,
      });

      await hotels.update(hotel.id, {
        channel: {
          ...hotel.channel,
          whatsappEnabled: true,
          whatsappPhoneNumberId: resolvedPhoneNumberId,
        },
      });

      console.log(`Stored encrypted WhatsApp credentials for ${hotel.slug}.`);
      console.log(`phone_number_id: ${resolvedPhoneNumberId}`);
      return;
    }

    // check
    const credentials = await secrets.whatsApp(hotel.id);
    if (!credentials) throw new Error(`No usable WhatsApp credentials for ${hotel.slug}.`);

    const phoneNumberId = hotel.channel.whatsappPhoneNumberId;
    if (!phoneNumberId) throw new Error('Hotel has no channel.whatsappPhoneNumberId set.');

    const url =
      `${config.whatsappGraphBase}/${config.whatsappApiVersion}/${phoneNumberId}` +
      '?fields=display_phone_number,verified_name,quality_rating';
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${credentials.token}` },
    });
    const payload = (await response.json()) as {
      display_phone_number?: string;
      verified_name?: string;
      quality_rating?: string;
      error?: { message?: string };
    };

    if (!response.ok) {
      throw new Error(`Meta rejected the token: ${payload.error?.message ?? response.statusText}`);
    }

    console.log(`hotel:            ${hotel.slug}`);
    console.log(`phone_number_id:  ${phoneNumberId}`);
    console.log(`display number:   ${payload.display_phone_number ?? '(unknown)'}`);
    console.log(`verified name:    ${payload.verified_name ?? '(unknown)'}`);
    console.log(`quality:          ${payload.quality_rating ?? '(unknown)'}`);
    console.log(
      `signature config: ${config.isWhatsAppConfigured ? 'ok' : 'MISSING app secret or verify token'}`,
    );
    console.log(`webhook URL:      ${config.appBaseUrl}/api/webhooks/whatsapp`);
  } finally {
    await mongoClient.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('WhatsApp setup failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
