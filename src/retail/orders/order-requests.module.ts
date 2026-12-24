import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
import { OrdersService } from './orders.service';

/**
 * Sending orders from the chat. Kept apart from OrdersModule, which needs the
 * channels, so the conversation side can import it without a cycle.
 */
@Module({
  imports: [MailModule],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrderRequestsModule {}
