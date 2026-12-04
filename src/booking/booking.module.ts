import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module';
import { BookingService } from './booking.service';

/**
 * Conversational booking: slot capture, the enquiry record and the front-desk
 * notification. Room availability stays behind a provider that is not wired in
 * this milestone, so nothing here can quote a price.
 */
@Module({
  imports: [MailModule],
  providers: [BookingService],
  exports: [BookingService],
})
export class BookingModule {}
