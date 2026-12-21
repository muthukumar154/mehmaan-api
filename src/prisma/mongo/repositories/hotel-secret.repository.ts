import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { HotelSecret } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/**
 * Encrypted per-hotel provider credentials.
 *
 * Values are ciphertext by the time they reach this layer — encryption lives in
 * `HotelSecretService` so the repository stays a thin Mongo wrapper like every
 * other repository.
 */
@Injectable()
export class HotelSecretRepository {
  private readonly client = mongoClient;

  findByHotelId(hotelId: string): Promise<HotelSecret | null> {
    return this.client.hotelSecret.findUnique({ where: { hotelId } });
  }

  async upsert(
    hotelId: string,
    data: {
      whatsappToken?: string | null;
      whatsappBusinessAccountId?: string | null;
      instagramToken?: string | null;
      instagramTokenExpiresAt?: Date | null;
      instagramTokenNeverExpires?: boolean | null;
      djuboApiKey?: string | null;
      djuboHotelId?: string | null;
      djuboTaHotelId?: string | null;
      metaAppId?: string | null;
      metaAppSecret?: string | null;
    },
  ): Promise<HotelSecret> {
    return this.client.hotelSecret.upsert({
      where: { hotelId },
      create: {
        id: randomUUID().replace(/-/g, ''),
        hotelId,
        ...data,
      },
      update: data,
    });
  }

  /** Every hotel with an Instagram token, for the daily expiry check. */
  listInstagram(): Promise<HotelSecret[]> {
    return this.client.hotelSecret.findMany({ where: { instagramToken: { not: null } } });
  }
}
