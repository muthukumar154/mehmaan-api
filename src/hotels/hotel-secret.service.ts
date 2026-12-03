import { Injectable, Logger } from '@nestjs/common';
import { decryptSecret, encryptSecret, isEncrypted } from '../common/crypto.util';
import { ConfigService } from '../config/config.service';
import { HotelSecretRepository } from '../prisma/mongo/repositories/hotel-secret.repository';

export interface WhatsAppCredentials {
  /** Decrypted Cloud API access token. Never log this value. */
  token: string;
  businessAccountId: string | null;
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
