import { Module } from '@nestjs/common';
import { ChannelsModule } from '../../channels/channels.module';
import { OrderRequestsModule } from './order-requests.module';
import { OrdersController } from './orders.controller';
import { OrdersNotifier } from './orders-notifier.service';

/** The shop's side: the Orders page, customer messages, and the expiry and reminder sweep. */
@Module({
  imports: [OrderRequestsModule, ChannelsModule],
  controllers: [OrdersController],
  providers: [OrdersNotifier],
})
export class OrdersModule {}
