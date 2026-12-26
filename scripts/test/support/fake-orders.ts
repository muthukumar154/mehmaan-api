/** The real OrdersService over an in-memory order store. */
import type { Hotel, Order, OrderEvent } from '../../../src/generated/prisma-mongo';
import { OrdersService } from '../../../src/retail/orders/orders.service';
import type { fakeCatalogue } from './fake-catalogue';

export function fakeOrders(shop: Hotel, catalogue: ReturnType<typeof fakeCatalogue>) {
  const orders: Order[] = [];
  const events: OrderEvent[] = [];
  const emails: Array<{ kind: string; code: string }> = [];
  const published: string[] = [];
  let id = 0;
  let clock = Date.now();

  const find = (hotelId: string, orderId: string) =>
    orders.find((order) => order.hotelId === hotelId && order.id === orderId) ?? null;
  const repo = {
    create: (data: Partial<Order>) => {
      if (orders.some((o) => o.hotelId === data.hotelId && o.code === data.code)) {
        return Promise.reject(Object.assign(new Error('duplicate code'), { code: 'P2002' }));
      }
      if (
        orders.some((o) => o.hotelId === data.hotelId && o.idempotencyKey === data.idempotencyKey)
      ) {
        return Promise.reject(Object.assign(new Error('duplicate key'), { code: 'P2002' }));
      }
      const at = new Date((clock += 1000));
      const order = {
        ...{ remindedAt: null, paidAt: null, decidedBy: null, decisionNote: null, decidedAt: null },
        ...data,
        id: `o${++id}`,
        createdAt: at,
        updatedAt: at,
      } as Order;
      orders.push(order);
      return Promise.resolve(order);
    },
    findById: (hotelId: string, orderId: string) => Promise.resolve(find(hotelId, orderId)),
    findByKey: (hotelId: string, key: string) =>
      Promise.resolve(
        orders.find((o) => o.hotelId === hotelId && o.idempotencyKey === key) ?? null,
      ),
    lastNumber: (hotelId: string) => {
      const numbers = orders.filter((o) => o.hotelId === hotelId).map((o) => o.number);
      return Promise.resolve(numbers.length ? Math.max(...numbers) : null);
    },
    list: (hotelId: string, statuses: string[] | null) =>
      Promise.resolve(
        orders
          .filter((o) => o.hotelId === hotelId && (!statuses || statuses.includes(o.status)))
          .reverse(),
      ),
    forConversation: (hotelId: string, conversationId: string) =>
      Promise.resolve(
        orders.filter((o) => o.hotelId === hotelId && o.conversationId === conversationId),
      ),
    counts: () => Promise.resolve({}),
    listExpired: (now: Date) =>
      Promise.resolve(orders.filter((o) => o.status === 'requested' && o.holdExpiresAt <= now)),
    listUnreminded: (before: Date) =>
      Promise.resolve(
        orders.filter((o) => o.status === 'requested' && !o.remindedAt && o.createdAt <= before),
      ),
    markReminded: (hotelId: string, orderId: string, at: Date) => {
      const order = find(hotelId, orderId);
      if (!order || order.remindedAt) return Promise.resolve(false);
      order.remindedAt = at;
      return Promise.resolve(true);
    },
    moveStatus: (hotelId: string, orderId: string, from: string, data: Partial<Order>) => {
      const order = find(hotelId, orderId);
      if (!order || order.status !== from) return Promise.resolve(false);
      Object.assign(order, data);
      return Promise.resolve(true);
    },
    update: (hotelId: string, orderId: string, data: Partial<Order>) => {
      const order = find(hotelId, orderId);
      if (order) Object.assign(order, data);
      return Promise.resolve({ count: order ? 1 : 0 });
    },
    addEvent: (data: Omit<OrderEvent, 'id' | 'createdAt'>) => {
      const event = { ...data, id: `e${events.length + 1}`, createdAt: new Date() };
      events.push(event);
      return Promise.resolve(event);
    },
    listEvents: (orderId: string) => Promise.resolve(events.filter((e) => e.orderId === orderId)),
  };

  const service = new OrdersService(
    repo as never,
    catalogue.repo as never,
    { findById: (hotelId: string) => Promise.resolve(hotelId === shop.id ? shop : null) } as never,
    {
      notifyOrder: (input: { data: { kind: string; code: string } }) => {
        emails.push({ kind: input.data.kind, code: input.data.code });
        return Promise.resolve(null);
      },
    } as never,
    {
      publish: (event: { type: string }) => {
        published.push(event.type);
      },
    } as never,
  );
  return { service, orders, events, emails, published };
}
