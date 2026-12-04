import { Module } from '@nestjs/common';
import { BookingService } from './booking.service';

/**
 * Conversational booking. Providers and the confirmation email join this module
 * in the next slice; the turn service only needs slot capture today.
 */
@Module({
  providers: [BookingService],
  exports: [BookingService],
})
export class BookingModule {}
