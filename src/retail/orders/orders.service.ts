import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type {
  Hotel,
  Order,
  OrderCart,
  OrderItem,
  ShopOrderPolicy,
} from '../../generated/prisma-mongo';
import { MailService } from '../../mail/mail.service';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { OrderRepository } from '../../prisma/mongo/repositories/order.repository';
import { ProductRepository } from '../../prisma/mongo/repositories/product.repository';
import { RealtimeService } from '../../realtime/realtime.service';
import { isAvailable } from '../products/product-types';
import { rupees } from '../replies';
import type { CatalogueProduct } from '../products/products.service';
import { itemLine, subtotal } from './order-flow';
import { orderTransition, type OrderAction, type OrderActor } from './order-state';

/** What a shop that never set up orders gets. */
export const DEFAULT_ORDER_POLICY: ShopOrderPolicy = {
  upiId: null,
  upiName: null,
  holdHours: 12,
  remindAfterHours: 2,
  delivery: true,
  pickup: false,
  pickupAddress: null,
};

export const orderPolicyOf = (shop: Pick<Hotel, 'orderPolicy'>): ShopOrderPolicy => ({
  ...DEFAULT_ORDER_POLICY,
  ...(shop.orderPolicy ?? {}),
});

const FIRST_CODE = 1001;
/** Customers sending at the same moment each take the next free number. */
const CODE_TRIES = 12;

export type SendResult =
  | { ok: true; order: Order; created: boolean }
  /** Lines that ran out or left the catalogue since they were added; the rest stay in the cart. */
  | { ok: false; gone: OrderItem[]; kept: OrderItem[] };

export interface ConfirmInput {
  /** Pieces kept for each line, by position; missing lines keep what was asked. 0 takes a line out. */
  quantities?: number[];
  /** Paise. */
  deliveryCharge?: number | null;
}

export interface OrderDecision {
  order: Order;
  from: string;
  to: string;
}

/**
 * Orders sent from the chat, and what the shop does with them.
 *
 * A request holds no stock: the shop may have the piece on a hanger or not,
 * and only the owner knows. Confirming takes the confirmed pieces out of the
 * counts (where the shop counts them); cancelling a confirmed order puts them
 * back. Status changes are compare-and-set, so two people deciding at once
 * cannot both win.
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly orders: OrderRepository,
    private readonly products: ProductRepository,
    private readonly hotels: HotelRepository,
    @Optional() private readonly mail?: MailService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  // ── From the chat ─────────────────────────────────────────────────────

  async send(input: {
    shop: Hotel;
    cart: OrderCart;
    catalogue: CatalogueProduct[];
    conversationId: string;
    channel: string;
    language: string;
    /** One order per cart, even if the customer taps Send twice. */
    key: string;
  }): Promise<SendResult> {
    const { shop } = input;
    const existing = await this.orders.findByKey(shop.id, input.key);
    if (existing) return { ok: true, order: existing, created: false };

    // Prices and stock as they are now, not as they were when added.
    const gone: OrderItem[] = [];
    const kept: OrderItem[] = [];
    for (const item of input.cart.items) {
      const product = input.catalogue.find((candidate) => candidate.id === item.productId);
      const variant = product?.variants.find(
        (candidate) => candidate.colour === item.colour && candidate.size === item.size,
      );
      if (!product || !variant || !isAvailable(variant)) {
        gone.push(item);
        continue;
      }
      const quantity =
        variant.count !== null ? Math.min(item.quantity, variant.count) : item.quantity;
      kept.push({
        ...item,
        variantId: variant.id,
        name: product.name,
        quantity,
        unitPrice: product.offerPrice ?? product.price,
        confirmedQuantity: null,
      });
    }
    if (gone.length || !kept.length) return { ok: false, gone, kept };

    const policy = orderPolicyOf(shop);
    const customer = input.cart.customer ?? { name: null, phone: null, address: null, pin: null };
    const total = subtotal(kept);
    let order: Order | null = null;
    for (let attempt = 0; attempt < CODE_TRIES && !order; attempt += 1) {
      if (attempt) await pause(10 + Math.random() * 40);
      const number = nextNumber(await this.orders.lastNumber(shop.id));
      const code = `ORD-${number}`;
      try {
        order = await this.orders.create({
          hotelId: shop.id,
          code,
          number,
          status: 'requested',
          conversationId: input.conversationId,
          channel: input.channel,
          customer,
          fulfilment: input.cart.fulfilment === 'pickup' ? 'pickup' : 'delivery',
          language: input.language,
          items: kept,
          subtotal: total,
          deliveryCharge: null,
          total,
          holdExpiresAt: new Date(Date.now() + policy.holdHours * 3_600_000),
          idempotencyKey: input.key,
        });
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        // The same cart sent twice at once: the other one won.
        const raced = await this.orders.findByKey(shop.id, input.key);
        if (raced) return { ok: true, order: raced, created: false };
        // Otherwise another order took this code: try the next one.
      }
    }
    if (!order) throw new ConflictException('Could not number the order. Please try again.');

    await this.orders.addEvent({
      hotelId: shop.id,
      orderId: order.id,
      fromStatus: null,
      toStatus: 'requested',
      actorType: 'customer',
    });
    this.publish(order);
    await this.email(shop, order, 'new');
    this.logger.log(
      `Order ${order.code} for ${shop.slug}: ${kept.length} line(s), ${total / 100} rupees, ${order.fulfilment}`,
    );
    return { ok: true, order, created: true };
  }

  // ── The shop's decisions ──────────────────────────────────────────────

  async decide(
    shop: Hotel,
    id: string,
    action: OrderAction,
    actor: { type: OrderActor; id?: string | null },
    options: ConfirmInput & { note?: string | null } = {},
  ): Promise<OrderDecision> {
    const order = await this.orders.findById(shop.id, id);
    if (!order) throw new NotFoundException('Order not found.');
    const from = order.status;
    const move = orderTransition(action, from, actor.type);
    if (!move.ok) {
      throw new BadRequestException({
        code: 'not_allowed',
        message: `A ${from} order cannot be changed this way.`,
      });
    }

    const note = options.note?.trim() || null;
    let items = order.items;
    let changes: Partial<Order> = {};
    if (action === 'confirm') {
      items = confirmedItems(order.items, options.quantities);
      if (!items.some((item) => (item.confirmedQuantity ?? 0) > 0)) {
        throw new BadRequestException({
          code: 'nothing_kept',
          message: 'Keep at least one item, or reject the order.',
        });
      }
      const kept = items.map((item) => ({ ...item, quantity: item.confirmedQuantity ?? 0 }));
      const sub = subtotal(kept);
      const delivery = order.fulfilment === 'delivery' ? (options.deliveryCharge ?? 0) : 0;
      if (!Number.isInteger(delivery) || delivery < 0) {
        throw new BadRequestException('The delivery charge must be 0 or more.');
      }
      changes = { items, subtotal: sub, deliveryCharge: delivery, total: sub + delivery };
    }

    // Stock first: if it ran out, nothing changes.
    if (move.stock === 'take') await this.takeStock(shop.id, items);

    const moved = await this.orders.moveStatus(shop.id, id, from, {
      status: move.to,
      ...(changes.items ? { items: changes.items } : {}),
      ...(changes.subtotal !== undefined ? { subtotal: changes.subtotal } : {}),
      ...(changes.deliveryCharge !== undefined ? { deliveryCharge: changes.deliveryCharge } : {}),
      ...(changes.total !== undefined ? { total: changes.total } : {}),
      ...(actor.type === 'staff' || actor.type === 'system'
        ? { decidedBy: actor.id ?? null, decidedAt: new Date() }
        : {}),
      ...(note ? { decisionNote: note } : {}),
    });
    if (!moved) {
      if (move.stock === 'take') await this.giveBack(shop.id, items);
      throw new ConflictException({
        code: 'already_decided',
        message: 'Someone else changed this order just now. Refresh to see it.',
      });
    }
    if (move.stock === 'give_back') await this.giveBack(shop.id, order.items);

    await this.orders.addEvent({
      hotelId: shop.id,
      orderId: id,
      fromStatus: from,
      toStatus: move.to,
      actorType: actor.type,
      actorId: actor.id ?? null,
      note,
    });
    const updated = (await this.orders.findById(shop.id, id)) ?? order;
    this.publish(updated);
    return { order: updated, from, to: move.to };
  }

  /** The owner saw the money arrive. The app never checks payments itself. */
  async markPaid(shop: Hotel, id: string, paid: boolean, actorId: string | null) {
    const order = await this.orders.findById(shop.id, id);
    if (!order) throw new NotFoundException('Order not found.');
    if (order.status !== 'confirmed' && order.status !== 'completed') {
      throw new BadRequestException('Only a confirmed order can be marked paid.');
    }
    await this.orders.update(shop.id, id, { paidAt: paid ? new Date() : null });
    await this.orders.addEvent({
      hotelId: shop.id,
      orderId: id,
      fromStatus: order.status,
      toStatus: order.status,
      actorType: 'staff',
      actorId,
      note: paid ? 'Marked paid' : 'Marked not paid',
    });
    const updated = (await this.orders.findById(shop.id, id)) ?? order;
    this.publish(updated);
    return updated;
  }

  // ── Read ──────────────────────────────────────────────────────────────

  list(shop: Hotel, statuses: string[] | null) {
    return this.orders.list(shop.id, statuses);
  }

  counts(shop: Hotel) {
    return this.orders.counts(shop.id);
  }

  async get(shop: Hotel, id: string) {
    const order = await this.orders.findById(shop.id, id);
    if (!order) throw new NotFoundException('Order not found.');
    return { order, events: await this.orders.listEvents(id) };
  }

  forConversation(shop: Hotel, conversationId: string) {
    return this.orders.forConversation(shop.id, conversationId);
  }

  // ── Sweeps ────────────────────────────────────────────────────────────

  /** Expires every request whose time ran out; returns what was expired. */
  async expireDue(now = new Date()): Promise<Array<OrderDecision & { shop: Hotel }>> {
    const expired: Array<OrderDecision & { shop: Hotel }> = [];
    for (const order of await this.orders.listExpired(now)) {
      const shop = await this.hotels.findById(order.hotelId);
      if (!shop) continue;
      try {
        expired.push({
          shop,
          ...(await this.decide(shop, order.id, 'expire', { type: 'system' })),
        });
      } catch (error) {
        this.logger.warn(`Expiring ${order.code} failed: ${(error as Error).message}`);
      }
    }
    return expired;
  }

  /** Emails the shop once about each request waiting longer than its reminder time. */
  async remindDue(now = new Date()): Promise<Order[]> {
    // The shortest reminder any shop may set; each shop's own time is checked below.
    const waiting = await this.orders.listUnreminded(new Date(now.getTime() - 3_600_000));
    const reminded: Order[] = [];
    const shops = new Map<string, Hotel | null>();
    for (const order of waiting) {
      if (!shops.has(order.hotelId)) {
        shops.set(order.hotelId, await this.hotels.findById(order.hotelId));
      }
      const shop = shops.get(order.hotelId);
      if (!shop) continue;
      const after = orderPolicyOf(shop).remindAfterHours * 3_600_000;
      if (order.createdAt.getTime() + after > now.getTime()) continue;
      if (order.holdExpiresAt.getTime() <= now.getTime()) continue;
      if (!(await this.orders.markReminded(shop.id, order.id, now))) continue;
      await this.email(shop, order, 'reminder', now);
      this.publish(order);
      reminded.push(order);
    }
    return reminded;
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  private async takeStock(shopId: string, items: OrderItem[]) {
    const taken: OrderItem[] = [];
    for (const item of items) {
      const pieces = item.confirmedQuantity ?? item.quantity;
      if (!pieces) continue;
      const ok = await this.products.moveCount(shopId, item.productId, item, -pieces);
      if (!ok) {
        await this.giveBack(shopId, taken);
        throw new ConflictException({
          code: 'out_of_stock',
          message: `Not enough left of ${item.name} (${[item.colour, item.size].filter(Boolean).join(' / ')}). Lower it or take it out, then confirm.`,
        });
      }
      taken.push(item);
    }
  }

  private async giveBack(shopId: string, items: OrderItem[]) {
    for (const item of items) {
      const pieces = item.confirmedQuantity ?? item.quantity;
      if (!pieces) continue;
      await this.products
        .moveCount(shopId, item.productId, item, pieces)
        .catch((error: Error) =>
          this.logger.error(`Could not put back ${item.code} ${item.size}: ${error.message}`),
        );
    }
  }

  private async email(shop: Hotel, order: Order, kind: 'new' | 'reminder', now = new Date()) {
    if (!this.mail) return;
    const hoursLeft = Math.max(
      1,
      Math.round((order.holdExpiresAt.getTime() - now.getTime()) / 3_600_000),
    );
    await this.mail
      .notifyOrder({
        hotel: shop,
        orderId: order.id,
        data: {
          kind,
          code: order.code,
          customer: order.customer.name || order.customer.phone || 'A customer',
          channel: order.channel,
          fulfilment: order.fulfilment === 'pickup' ? 'pickup' : 'delivery',
          items: order.items.map((item) => itemLine(item)),
          subtotal: rupees(order.subtotal),
          expiresIn: `${hoursLeft} hour${hoursLeft === 1 ? '' : 's'}`,
        },
      })
      .catch((error: Error) =>
        this.logger.warn(`Order ${order.code} email not queued: ${error.message}`),
      );
  }

  private publish(order: Order) {
    this.realtime?.publish({
      type: 'order.updated',
      hotelId: order.hotelId,
      conversationId: order.conversationId ?? '',
    });
  }
}

/** 1001 for a shop's first order, then one more than its highest. */
export function nextNumber(last: number | null): number {
  return Math.max((last ?? 0) + 1, FIRST_CODE);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each line with what the shop kept: never more than was asked for. */
export function confirmedItems(items: OrderItem[], quantities?: number[]): OrderItem[] {
  return items.map((item, index) => {
    const asked = quantities?.[index];
    const kept =
      asked === undefined || !Number.isFinite(asked)
        ? item.quantity
        : Math.max(0, Math.min(item.quantity, Math.floor(asked)));
    return { ...item, confirmedQuantity: kept };
  });
}

function isDuplicate(error: unknown): boolean {
  return (error as { code?: string })?.code === 'P2002';
}
