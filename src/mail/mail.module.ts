import { Module } from '@nestjs/common';
import { MailService } from './mail.service';

/**
 * Outbound email. The queue lives in Mongo (`email_outbox`), so importing this
 * module does not imply a working SMTP server: without credentials the rows
 * simply wait, and the rest of the product is unaffected.
 */
@Module({
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
