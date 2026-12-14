import { Module } from '@nestjs/common';
import { SecretsModule } from '../hotels/secrets.module';
import { DirectBookingModule } from './direct/direct-booking.module';
import { MailModule } from '../mail/mail.module';
import { BookingStepService } from './booking-step';
import { ProviderPhotoController } from './provider-photo.controller';
import { BookingService } from './booking.service';
import { BookingFormRecorder } from './booking-form.recorder';
import { BookingLinkService } from './booking-link.service';
import { DjuboTestController } from './djubo-test.controller';
import { DJUBO_CLIENT } from './djubo.adapter';
import { HttpDjuboClient } from './djubo.client';
import { QuoteService } from './quote.service';

/**
 * Conversational booking: slot capture, the enquiry record, the front-desk
 * notification and live quotes. A quote needs a connected provider adapter
 * (see QuoteService); without one every hotel stays enquiry-only.
 */
@Module({
  imports: [MailModule, SecretsModule, DirectBookingModule],
  controllers: [DjuboTestController, ProviderPhotoController],
  providers: [
    BookingService,
    QuoteService,
    BookingStepService,
    BookingLinkService,
    BookingFormRecorder,
    HttpDjuboClient,
    { provide: DJUBO_CLIENT, useExisting: HttpDjuboClient },
  ],
  exports: [
    BookingService,
    QuoteService,
    BookingStepService,
    BookingLinkService,
    BookingFormRecorder,
    HttpDjuboClient,
  ],
})
export class BookingModule {}
