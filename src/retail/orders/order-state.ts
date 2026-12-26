/**
 * Order statuses and who may move an order between them. Every change of
 * status goes through `orderTransition`; anything not listed is refused.
 *
 * Stock: confirming takes the confirmed pieces out of the counts; cancelling a
 * confirmed order puts them back. A request holds no stock, so rejecting or
 * expiring it changes nothing.
 */

export const ORDER_STATUSES = [
  'requested',
  'confirmed',
  'rejected',
  'expired',
  'cancelled',
  'completed',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type OrderActor = 'system' | 'customer' | 'staff';
export type OrderAction = 'confirm' | 'reject' | 'expire' | 'cancel' | 'complete';
export type StockEffect = 'take' | 'give_back' | 'none';

interface Transition {
  from: OrderStatus;
  to: OrderStatus;
  actors: OrderActor[];
  stock: StockEffect;
}

const TRANSITIONS: Record<OrderAction, Transition[]> = {
  confirm: [{ from: 'requested', to: 'confirmed', actors: ['staff'], stock: 'take' }],
  reject: [{ from: 'requested', to: 'rejected', actors: ['staff'], stock: 'none' }],
  expire: [{ from: 'requested', to: 'expired', actors: ['system'], stock: 'none' }],
  cancel: [
    { from: 'requested', to: 'cancelled', actors: ['staff', 'customer'], stock: 'none' },
    { from: 'confirmed', to: 'cancelled', actors: ['staff'], stock: 'give_back' },
  ],
  complete: [{ from: 'confirmed', to: 'completed', actors: ['staff'], stock: 'none' }],
};

export type OrderTransition =
  { ok: true; to: OrderStatus; stock: StockEffect } | { ok: false; reason: 'not_allowed' };

export function orderTransition(
  action: OrderAction,
  from: string,
  actor: OrderActor,
): OrderTransition {
  const t = TRANSITIONS[action].find((x) => x.from === from && x.actors.includes(actor));
  return t ? { ok: true, to: t.to, stock: t.stock } : { ok: false, reason: 'not_allowed' };
}

/** Still waiting for the shop, or confirmed and not yet done. */
export const isOpen = (status: string) => status === 'requested' || status === 'confirmed';
