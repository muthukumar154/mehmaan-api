import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { DirectBookingModule } from '../booking/direct/direct-booking.module';
import { ReservationNotifier } from './reservation-notifier.service';
import { ReservationsController } from './reservations.controller';

/**
 * The hotel team's side of booking requests: list, accept, reject, cancel,
 * plus guest messages and the hold-expiry sweep.
 */
@Module({
  imports: [DirectBookingModule, ChannelsModule],
  controllers: [ReservationsController],
  providers: [ReservationNotifier],
})
export class ReservationsModule {}
