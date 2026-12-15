import { Module } from '@nestjs/common';
import { HotelSecretService } from './hotel-secret.service';
import { MetaAppService } from './meta-app.service';

/**
 * The encryption boundary for hotel and Meta app credentials, on its own so booking
 * (Djubo keys) and hotels (admin console) can both use it without importing
 * each other.
 */
@Module({
  providers: [HotelSecretService, MetaAppService],
  exports: [HotelSecretService, MetaAppService],
})
export class SecretsModule {}
