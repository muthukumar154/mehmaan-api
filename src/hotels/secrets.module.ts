import { Module } from '@nestjs/common';
import { HotelSecretService } from './hotel-secret.service';

/**
 * The encryption boundary for hotel credentials, on its own so booking
 * (Djubo keys) and hotels (admin console) can both use it without importing
 * each other.
 */
@Module({
  providers: [HotelSecretService],
  exports: [HotelSecretService],
})
export class SecretsModule {}
