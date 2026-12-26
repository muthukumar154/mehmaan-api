import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel, Order } from '../../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { ORDER_STATUSES, type OrderAction } from './order-state';
import { OrdersNotifier } from './orders-notifier.service';
import { orderPolicyOf, OrdersService } from './orders.service';

const decisionBody = z
  .object({
    note: z.string().trim().max(500).nullish(),
    /** Confirm: pieces kept per line, in order. */
    quantities: z.array(z.number().int().min(0).max(999)).max(50).optional(),
    /** Confirm: paise. */
    deliveryCharge: z.number().int().min(0).max(10_000_000).nullish(),
  })
  .strict()
  .default({});

const paidBody = z.object({ paid: z.boolean() }).strict();

const policyBody = z
  .object({
    upiId: z
      .string()
      .trim()
      .max(100)
      .regex(/^$|^[\w.-]{2,}@[a-zA-Z][\w.-]*$/, 'A UPI ID looks like name@bank.')
      .nullish(),
    upiName: z.string().trim().max(100).nullish(),
    holdHours: z.number().int().min(1).max(72).optional(),
    remindAfterHours: z.number().int().min(1).max(24).optional(),
    delivery: z.boolean().optional(),
    pickup: z.boolean().optional(),
    pickupAddress: z.string().trim().max(300).nullish(),
  })
  .strict();

const ACTIONS: Record<string, OrderAction> = {
  confirm: 'confirm',
  reject: 'reject',
  cancel: 'cancel',
  complete: 'complete',
};

/** Which statuses each tab of the Orders page shows. */
const TABS: Record<string, string[]> = {
  requested: ['requested'],
  confirmed: ['confirmed'],
  done: ['completed', 'rejected', 'expired', 'cancelled'],
};

/**
 * Orders customers sent from the chat, for the shop: see them, confirm all or
 * part (with the delivery charge), reject, mark paid, complete or cancel.
 * Every decision is audited and the customer is told in their chat.
 */
@Controller('api/hotels/:slug/orders')
@HotelScoped()
@ForIndustry('retail')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly notifier: OrdersNotifier,
    private readonly hotels: HotelRepository,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('order:read')
  async list(
    @CurrentHotel() shop: Hotel,
    @Query('tab') tab?: string,
    @Query('conversationId') conversationId?: string,
  ) {
    const orders = conversationId
      ? await this.orders.forConversation(shop, conversationId)
      : await this.orders.list(
          shop,
          TABS[tab ?? ''] ?? (tab && ORDER_STATUSES.find((s) => s === tab) ? [tab] : null),
        );
    const counts = await this.orders.counts(shop);
    const policy = orderPolicyOf(shop);
    return {
      orders: orders.map(view),
      counts,
      ready: Boolean(policy.upiId),
    };
  }

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('order:read')
  settings(@CurrentHotel() shop: Hotel) {
    return orderPolicyOf(shop);
  }

  @Put('settings')
  @RequirePermission('hotel:manage')
  async saveSettings(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(policyBody, 'order settings')) body: z.infer<typeof policyBody>,
  ) {
    const next = { ...orderPolicyOf(shop) };
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      (next as Record<string, unknown>)[key] = typeof value === 'string' ? value || null : value;
    }
    if (!next.delivery && !next.pickup) next.delivery = true;
    const updated = await this.hotels.update(shop.id, { orderPolicy: next });
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action: 'orders.settings',
      targetType: 'hotel',
      targetId: shop.id,
      metadata: { fields: Object.keys(body) },
    });
    return orderPolicyOf(updated);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('order:read')
  async get(@CurrentHotel() shop: Hotel, @Param('id') id: string) {
    const { order, events } = await this.orders.get(shop, id);
    return {
      order: view(order),
      events: events.map((e) => ({
        fromStatus: e.fromStatus ?? null,
        toStatus: e.toStatus,
        actorType: e.actorType,
        note: e.note ?? null,
        at: e.createdAt,
      })),
    };
  }

  @Post(':id/paid')
  @HttpCode(200)
  @RequirePermission('order:decide')
  async paid(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(paidBody, 'payment')) body: z.infer<typeof paidBody>,
  ) {
    const order = await this.orders.markPaid(shop, id, body.paid, actor.userId);
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action: body.paid ? 'order.paid' : 'order.unpaid',
      targetType: 'order',
      targetId: id,
      metadata: { code: order.code },
    });
    return { order: view(order) };
  }

  @Post(':id/:action')
  @HttpCode(200)
  @RequirePermission('order:decide')
  async decide(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('action') actionParam: string,
    @Body(new ZodPipe(decisionBody, 'decision')) body: z.infer<typeof decisionBody>,
  ) {
    const action = ACTIONS[actionParam];
    if (!action) throw new NotFoundException('Unknown action.');
    const note = body.note ?? null;
    const decision = await this.orders.decide(
      shop,
      id,
      action,
      { type: 'staff', id: actor.userId },
      { note, quantities: body.quantities, deliveryCharge: body.deliveryCharge },
    );
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action: `order.${action}`,
      targetType: 'order',
      targetId: id,
      metadata: {
        code: decision.order.code,
        from: decision.from,
        to: decision.to,
        total: decision.order.total,
        note,
      },
    });
    // A completed order needs no message.
    const customerNotice =
      action === 'complete' ? 'none' : await this.notifier.tellCustomer(shop, decision.order, note);
    return { order: view(decision.order), customerNotice };
  }
}

/** What the dashboard shows. The idempotency key stays server-side. */
function view(o: Order) {
  return {
    id: o.id,
    code: o.code,
    status: o.status,
    channel: o.channel,
    conversationId: o.conversationId ?? null,
    customer: o.customer,
    fulfilment: o.fulfilment,
    items: o.items.map((item) => ({
      productId: item.productId,
      code: item.code,
      name: item.name,
      colour: item.colour,
      size: item.size,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      confirmedQuantity: item.confirmedQuantity ?? null,
    })),
    subtotal: o.subtotal,
    deliveryCharge: o.deliveryCharge ?? null,
    total: o.total,
    holdExpiresAt: o.holdExpiresAt,
    remindedAt: o.remindedAt ?? null,
    paidAt: o.paidAt ?? null,
    decisionNote: o.decisionNote ?? null,
    decidedAt: o.decidedAt ?? null,
    createdAt: o.createdAt,
  };
}
