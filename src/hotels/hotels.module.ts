import { Module } from '@nestjs/common';
import { HotelSecretService } from './hotel-secret.service';
import { HotelsController } from './hotels.controller';

@Module({
  controllers: [HotelsController],
  providers: [HotelSecretService],
  exports: [HotelSecretService],
})
export class HotelsModule {}
