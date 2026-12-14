import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/content.module';
import { BookingSetupController } from './setup.controller';
import { BookingSetupService } from './setup.service';

/**
 * The direct booking engine (hotel.provider.type = 'direct'): room types,
 * rate plans, nightly prices and availability, and the booking settings.
 */
@Module({
  imports: [ContentModule],
  controllers: [BookingSetupController],
  providers: [BookingSetupService],
  exports: [BookingSetupService],
})
export class DirectBookingModule {}
