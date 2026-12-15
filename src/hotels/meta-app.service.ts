import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { decryptSecret, encryptSecret } from '../common/crypto.util';
import { ConfigService } from '../config/config.service';
import type { Hotel } from '../generated/prisma-mongo';
import { HotelSecretRepository } from '../prisma/mongo/repositories/hotel-secret.repository';
import { verifyMetaSignature } from '../whatsapp/signature';

export interface MetaAppCredentials {
  id: string;
  /** Decrypted app secret. Never log this value. */
  secret: string;
}

export interface MetaAppStatus {
  /** "own" app, the server's "shared" one, or null when there is none. */
  source: 'own' | 'shared' | null;
  /** Its own app only: owners read this, and the shared app is the platform's. */
  appId: string | null;
  /** Last four characters of its own secret. */
  secretPreview: string | null;
  /** True when the saved secret cannot be decrypted with the current key. */
  unreadable: boolean;
  encryptionConfigured: boolean;
}

/** An account in a webhook whose signature its own business vouches for. */
export interface VerifiedAccount {
  /** Null when no business has this account id. */
  hotel: Hotel | null;
  appId: string | null;
}

type Channel = 'whatsapp' | 'instagram';

/** Unverified callers get this many account lookups before being turned away. */
const MAX_UNVERIFIED_ACCOUNTS = 5;

/**
 * The Meta app a business connects WhatsApp and Instagram through.
 *
 * Each business can have its own, stored encrypted; one without uses the
 * META_APP_* / WHATSAPP_APP_* env values. Id and secret always come from the same
 * place, and a saved secret that cannot be decrypted counts as not set: falling
 * back to another app's secret would only hide the problem.
 */
@Injectable()
export class MetaAppService {
  private readonly logger = new Logger(MetaAppService.name);

  constructor(
    private readonly secrets: HotelSecretRepository,
    private readonly config: ConfigService,
  ) {}

  async credentials(hotelId: string): Promise<MetaAppCredentials | null> {
    const own = await this.own(hotelId);
    return own ? complete(own) : this.serverApp();
  }

  async appId(hotelId: string): Promise<string | null> {
    const own = await this.own(hotelId);
    return own ? own.id : (this.config.metaAppId ?? null);
  }

  /** The secret that signs this business's webhooks. */
  async webhookSecret(channel: Channel, hotelId: string): Promise<string | null> {
    const own = await this.own(hotelId);
    return own ? own.secret : this.serverWebhookSecret(channel);
  }

  async set(hotelId: string, app: MetaAppCredentials): Promise<void> {
    await this.secrets.upsert(hotelId, {
      metaAppId: app.id,
      metaAppSecret: encryptSecret(app.secret, this.config.hotelConfigEncryptionKey),
    });
  }

  async clear(hotelId: string): Promise<void> {
    await this.secrets.upsert(hotelId, { metaAppId: null, metaAppSecret: null });
  }

  async status(hotelId: string): Promise<MetaAppStatus> {
    const own = await this.own(hotelId);
    return {
      source: own ? 'own' : this.serverApp() ? 'shared' : null,
      appId: own?.id ?? null,
      secretPreview: own?.secret?.slice(-4) ?? null,
      unreadable: Boolean(own && !own.secret),
      encryptionConfigured: Boolean(this.config.hotelConfigEncryptionKey),
    };
  }

  /**
   * Checks a webhook against the app of each business it is addressed to, and
   * returns the accounts that passed. The account ids come from a body nobody
   * has vouched for yet, so they only choose which secret to check: a business's
   * secret never admits messages for another one. Throws when nothing passes.
   */
  async verifyWebhook(input: {
    channel: Channel;
    rawBody: Buffer | undefined;
    signature: string | undefined;
    accountIds: string[];
    findHotel: (accountId: string) => Promise<Hotel | null>;
  }): Promise<Map<string, VerifiedAccount>> {
    const verified = new Map<string, VerifiedAccount>();
    const signedBy = new Map<string, boolean>();
    const signed = (secret: string): boolean => {
      let valid = signedBy.get(secret);
      if (valid === undefined) {
        valid = verifyMetaSignature({
          rawBody: input.rawBody,
          header: input.signature,
          appSecret: secret,
        });
        signedBy.set(secret, valid);
      }
      return valid;
    };

    let rejected = 0;
    for (const accountId of new Set(input.accountIds)) {
      const hotel = await input.findHotel(accountId);
      const secret = hotel
        ? await this.webhookSecret(input.channel, hotel.id)
        : this.serverWebhookSecret(input.channel);
      if (secret && signed(secret)) {
        const appId = hotel ? await this.appId(hotel.id) : (this.config.metaAppId ?? null);
        verified.set(accountId, { hotel, appId });
        continue;
      }
      rejected += 1;
      if (!verified.size && rejected >= MAX_UNVERIFIED_ACCOUNTS) break;
    }

    if (!verified.size) {
      // Fail loudly rather than accepting unsigned traffic.
      if (!signedBy.size)
        throw new ServiceUnavailableException(`No Meta app for ${input.channel}.`);
      throw new UnauthorizedException('Invalid webhook signature.');
    }
    if (rejected) {
      this.logger.warn(`Skipped ${rejected} ${input.channel} account(s) not signed by their app.`);
    }
    return verified;
  }

  private async own(hotelId: string): Promise<{ id: string; secret: string | null } | null> {
    const row = await this.secrets.findByHotelId(hotelId);
    if (!row?.metaAppId || !row.metaAppSecret) return null;
    try {
      return {
        id: row.metaAppId,
        secret: decryptSecret(row.metaAppSecret, this.config.hotelConfigEncryptionKey),
      };
    } catch (error) {
      this.logger.error(
        `Cannot decrypt the Meta app secret for hotel ${hotelId}: ${(error as Error).message}`,
      );
      return { id: row.metaAppId, secret: null };
    }
  }

  private serverApp(): MetaAppCredentials | null {
    return complete({
      id: this.config.metaAppId ?? null,
      secret: this.config.metaAppSecret ?? null,
    });
  }

  /** Env only: each channel keeps the variable it has always used, id or not. */
  private serverWebhookSecret(channel: Channel): string | null {
    const secret =
      channel === 'whatsapp' ? this.config.whatsappAppSecret : this.config.metaAppSecret;
    return secret ?? null;
  }
}

function complete(app: { id: string | null; secret: string | null }): MetaAppCredentials | null {
  return app.id && app.secret ? { id: app.id, secret: app.secret } : null;
}
