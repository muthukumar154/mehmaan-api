import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/content.module';
import { BookingSetupController } from './setup.controller';
import { BookingSetupService } from './setup.service';
import { DirectQuoteService } from './direct-quote';
import { ReservationService } from './reservation.service';

/**
 * The direct booking engine (hotel.provider.type = 'direct'): room types,
 * rate plans, nightly prices and availability, the booking settings, and
 * live quotes for the assistant (DirectQuoteService).
 */
@Module({
  imports: [ContentModule],
  controllers: [BookingSetupController],
  providers: [BookingSetupService, DirectQuoteService, ReservationService],
  exports: [BookingSetupService, DirectQuoteService, ReservationService],
})
export class DirectBookingModule {}
