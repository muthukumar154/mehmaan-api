import { Module } from '@nestjs/common';
import { BookingModule } from '../booking/booking.module';
import { HotelsController } from './hotels.controller';
import { MetaAppController } from './meta-app.controller';
import { MetaConnectController } from './meta-connect.controller';
import { MetaConnectService } from './meta-connect.service';
import { MetaGraph } from './meta-graph';
import { PlatformHotelsController } from './platform-hotels.controller';
import { SecretsModule } from './secrets.module';

/**
 * Hotel settings for owners (HotelsController) and per-hotel configuration
 * for platform admins (PlatformHotelsController). Re-exports SecretsModule so
 * modules that import HotelsModule for credentials keep working.
 */
@Module({
  imports: [SecretsModule, BookingModule],
  controllers: [
    HotelsController,
    PlatformHotelsController,
    MetaConnectController,
    MetaAppController,
  ],
  providers: [MetaGraph, MetaConnectService],
  exports: [SecretsModule],
})
export class HotelsModule {}
