import { Injectable, Logger } from '@nestjs/common';
import { decryptSecret, encryptSecret, isEncrypted } from '../common/crypto.util';
import { ConfigService } from '../config/config.service';
import { HotelSecretRepository } from '../prisma/mongo/repositories/hotel-secret.repository';

export interface InstagramCredentials {
  /** Decrypted Business Integration System User token. Never log this value. */
  token: string;
  /** Null when unknown, or when the token never expires. */
  expiresAt: Date | null;
  neverExpires: boolean;
}

export interface InstagramTokenExpiry {
  expiresAt: Date | null;
  neverExpires: boolean;
}

export interface WhatsAppCredentials {
  /** Decrypted Cloud API access token. Never log this value. */
  token: string;
  businessAccountId: string | null;
}

/**
 * Every hotel credential the admin console can manage. `sensitive` values are
 * encrypted at rest and only shown after a password check; the others are ids
 * that are useless on their own and are shown in full.
 */
export const SECRET_KEYS = {
  'whatsapp.token': { column: 'whatsappToken', sensitive: true },
  'whatsapp.businessAccountId': { column: 'whatsappBusinessAccountId', sensitive: false },
  'instagram.token': { column: 'instagramToken', sensitive: true },
  'djubo.apiKey': { column: 'djuboApiKey', sensitive: true },
  'djubo.hotelId': { column: 'djuboHotelId', sensitive: false },
  'djubo.taHotelId': { column: 'djuboTaHotelId', sensitive: false },
  'supabase.listingsKey': { column: 'supabaseListingsKey', sensitive: true },
} as const;

export type SecretKey = keyof typeof SECRET_KEYS;

export function isSecretKey(value: string): value is SecretKey {
  return Object.prototype.hasOwnProperty.call(SECRET_KEYS, value);
}

export interface SecretStatus {
  key: SecretKey;
  sensitive: boolean;
  configured: boolean;
  /** Last four characters of a sensitive value; the whole value otherwise. */
  preview: string | null;
  /** True when a stored sensitive value cannot be decrypted with the current key. */
  unreadable: boolean;
  updatedAt: Date | null;
}

export interface DjuboCredentials {
  /** Decrypted Djubo API key. Never log this value. */
  apiKey: string;
  /** The hotel's id inside Djubo (`partner_hotel_code`). */
  djuboHotelId: string;
  /** The hotel's TripAdvisor id (`ta_hotel_id`), digits. */
  taHotelId: string;
}

/**
 * Owns the encryption boundary for hotel-owned credentials.
 *
 * Repositories store ciphertext; nothing outside this service sees plaintext,
 * and a decryption failure degrades one hotel instead of crashing the process.
 */
@Injectable()
export class HotelSecretService {
  private readonly logger = new Logger(HotelSecretService.name);

  constructor(
    private readonly secrets: HotelSecretRepository,
    private readonly config: ConfigService,
  ) {}

  async setWhatsApp(input: {
    hotelId: string;
    token: string;
    businessAccountId?: string | null;
  }): Promise<void> {
    await this.secrets.upsert(input.hotelId, {
      whatsappToken: encryptSecret(input.token, this.config.hotelConfigEncryptionKey),
      whatsappBusinessAccountId: input.businessAccountId?.trim() || null,
    });
  }

  async setInstagram(
    input: { hotelId: string; token: string } & InstagramTokenExpiry,
  ): Promise<void> {
    await this.secrets.upsert(input.hotelId, {
      instagramToken: encryptSecret(input.token, this.config.hotelConfigEncryptionKey),
      instagramTokenExpiresAt: input.expiresAt,
      instagramTokenNeverExpires: input.neverExpires,
    });
  }

  /** Records what Meta says about the stored token's expiry; the token is untouched. */
  async setInstagramExpiry(hotelId: string, expiry: InstagramTokenExpiry): Promise<void> {
    await this.secrets.upsert(hotelId, {
      instagramTokenExpiresAt: expiry.expiresAt,
      instagramTokenNeverExpires: expiry.neverExpires,
    });
  }

  /** Returns null when the hotel has no Instagram credential configured. */
  async instagram(hotelId: string): Promise<InstagramCredentials | null> {
    const secret = await this.secrets.findByHotelId(hotelId);
    if (!secret?.instagramToken) return null;

    try {
      if (!isEncrypted(secret.instagramToken)) {
        throw new Error('stored token is not encrypted');
      }
      return {
        token: decryptSecret(secret.instagramToken, this.config.hotelConfigEncryptionKey),
        expiresAt: secret.instagramTokenExpiresAt ?? null,
        neverExpires: secret.instagramTokenNeverExpires === true,
      };
    } catch (error) {
      this.logger.error(
        `Cannot decrypt Instagram credentials for hotel ${hotelId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /** Returns null when the hotel has no complete Djubo credential configured. */
  async djubo(hotelId: string): Promise<DjuboCredentials | null> {
    const secret = await this.secrets.findByHotelId(hotelId);
    const djuboHotelId = secret?.djuboHotelId?.trim();
    const taHotelId = secret?.djuboTaHotelId?.trim();
    if (!secret?.djuboApiKey || !djuboHotelId || !taHotelId) return null;

    try {
      if (!isEncrypted(secret.djuboApiKey)) {
        throw new Error('stored API key is not encrypted');
      }
      return {
        apiKey: decryptSecret(secret.djuboApiKey, this.config.hotelConfigEncryptionKey),
        djuboHotelId,
        taHotelId,
      };
    } catch (error) {
      this.logger.error(
        `Cannot decrypt Djubo credentials for hotel ${hotelId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /** Stores one credential, encrypting it when it is sensitive. */
  async setValue(hotelId: string, key: SecretKey, value: string): Promise<void> {
    const spec = SECRET_KEYS[key];
    const trimmed = value.trim();
    const stored = spec.sensitive
      ? encryptSecret(trimmed, this.config.hotelConfigEncryptionKey)
      : trimmed;
    await this.secrets.upsert(hotelId, {
      [spec.column]: stored,
      // A new Instagram token has an unknown expiry until the daily check runs.
      ...(key === 'instagram.token'
        ? { instagramTokenExpiresAt: null, instagramTokenNeverExpires: null }
        : {}),
    });
  }

  async clearValue(hotelId: string, key: SecretKey): Promise<void> {
    await this.secrets.upsert(hotelId, {
      [SECRET_KEYS[key].column]: null,
      ...(key === 'instagram.token'
        ? { instagramTokenExpiresAt: null, instagramTokenNeverExpires: null }
        : {}),
    });
  }

  /** What the console may show without a password: never a sensitive value. */
  async status(hotelId: string): Promise<SecretStatus[]> {
    const secret = await this.secrets.findByHotelId(hotelId);
    return (Object.keys(SECRET_KEYS) as SecretKey[]).map((key) => {
      const spec = SECRET_KEYS[key];
      const raw = secret?.[spec.column] ?? null;
      let preview: string | null = null;
      let unreadable = false;
      if (raw && spec.sensitive) {
        try {
          preview = decryptSecret(raw, this.config.hotelConfigEncryptionKey).slice(-4);
        } catch {
          unreadable = true;
        }
      } else if (raw) {
        preview = raw;
      }
      return {
        key,
        sensitive: spec.sensitive,
        configured: Boolean(raw),
        preview,
        unreadable,
        updatedAt: raw ? (secret?.updatedAt ?? null) : null,
      };
    });
  }

  /** The plaintext value. Callers must have verified the admin's password. */
  async reveal(hotelId: string, key: SecretKey): Promise<string | null> {
    const secret = await this.secrets.findByHotelId(hotelId);
    const spec = SECRET_KEYS[key];
    const raw = secret?.[spec.column] ?? null;
    if (!raw) return null;
    return spec.sensitive ? decryptSecret(raw, this.config.hotelConfigEncryptionKey) : raw;
  }

  /** Returns null when the hotel has no WhatsApp credential configured. */
  async whatsApp(hotelId: string): Promise<WhatsAppCredentials | null> {
    const secret = await this.secrets.findByHotelId(hotelId);
    if (!secret?.whatsappToken) return null;

    try {
      // A plaintext row can only come from a manual insert. Refuse it rather
      // than silently accepting an unencrypted credential.
      if (!isEncrypted(secret.whatsappToken)) {
        throw new Error('stored token is not encrypted');
      }
      const token = decryptSecret(secret.whatsappToken, this.config.hotelConfigEncryptionKey);

      return { token, businessAccountId: secret.whatsappBusinessAccountId ?? null };
    } catch (error) {
      this.logger.error(
        `Cannot decrypt WhatsApp credentials for hotel ${hotelId}: ${(error as Error).message}`,
      );
      return null;
    }
  }
}
