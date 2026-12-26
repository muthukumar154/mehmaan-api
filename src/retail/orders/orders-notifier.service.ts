import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Hotel, Order } from '../../generated/prisma-mongo';
import type { ChannelName } from '../../channels/channel.types';
import { ChannelOutboundService } from '../../channels/outbound.service';
import { ConversationRepository } from '../../prisma/mongo/repositories/conversation.repository';
import { orderDecisionText } from './order-messages';
import { orderPolicyOf, OrdersService } from './orders.service';

const SWEEP_EVERY_MS = 60 * 1_000;
const FIRST_SWEEP_AFTER_MS = 20 * 1_000;

export type CustomerNotice = 'sent' | 'window_closed' | 'no_chat' | 'none';

/**
 * Tells the customer, in their chat, what the shop decided; once a minute
 * expires requests nobody answered and reminds shops about waiting ones.
 *
 * WhatsApp and Instagram only allow free-form messages within 24 hours of the
 * customer's last message. Outside that window nothing is sent and the caller
 * says so, so the owner knows to phone the customer.
 */
@Injectable()
export class OrdersNotifier implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OrdersNotifier.name);
  private timers: NodeJS.Timeout[] = [];
  private sweeping = false;

  constructor(
    private readonly orders: OrdersService,
    private readonly outbound: ChannelOutboundService,
    private readonly conversations: ConversationRepository,
  ) {}

  onApplicationBootstrap(): void {
    const run = () => void this.sweep();
    this.timers = [setTimeout(run, FIRST_SWEEP_AFTER_MS), setInterval(run, SWEEP_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  /** Never throws. */
  async sweep(now = new Date()): Promise<{ expired: number; reminded: number }> {
    if (this.sweeping) return { expired: 0, reminded: 0 };
    this.sweeping = true;
    try {
      const reminded = await this.orders.remindDue(now);
      const expired = await this.orders.expireDue(now);
      for (const { shop, order } of expired) {
        this.logger.log(`Order ${order.code} expired`);
        await this.tellCustomer(shop, order, null);
      }
      return { expired: expired.length, reminded: reminded.length };
    } catch (error) {
      this.logger.warn(`Order sweep failed: ${(error as Error).message}`);
      return { expired: 0, reminded: 0 };
    } finally {
      this.sweeping = false;
    }
  }

  async tellCustomer(shop: Hotel, order: Order, note: string | null): Promise<CustomerNotice> {
    const text = orderDecisionText(order, shop.name, orderPolicyOf(shop), note);
    if (!text) return 'none';
    if (!order.conversationId) return 'no_chat';
    try {
      const conversation = await this.conversations.findById(order.conversationId);
      if (!conversation) return 'no_chat';
      const windowEndsAt = conversation.serviceWindowEndsAt;
      if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) return 'window_closed';
      await this.outbound.queue({
        hotelId: shop.id,
        conversationId: conversation.id,
        channel: conversation.channel as ChannelName,
        text,
        // One message per decision, even if the request is retried.
        clientMessageId: `order:${order.id}:${order.status}`,
        payload: { intent: 'order_update', orderId: order.id },
      });
      return 'sent';
    } catch (error) {
      this.logger.warn(
        `Could not message the customer about ${order.code}: ${(error as Error).message}`,
      );
      return 'none';
    }
  }
}
