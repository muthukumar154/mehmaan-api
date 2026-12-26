import type { Order, ShopOrderPolicy } from '../../generated/prisma-mongo';
import { isLang, type Lang } from '../language';
import { rupees } from '../replies';
import { itemLine } from './order-flow';
import { orderText } from './order-replies';

/**
 * What the customer is told when the shop decides: what was kept and what was
 * not, the total, and where to pay. Null for a change they need not hear
 * about. Pure.
 */
export function orderDecisionText(
  order: Pick<
    Order,
    | 'code'
    | 'status'
    | 'items'
    | 'subtotal'
    | 'deliveryCharge'
    | 'total'
    | 'fulfilment'
    | 'language'
  >,
  shop: string,
  policy: Pick<ShopOrderPolicy, 'upiId' | 'upiName' | 'pickupAddress'>,
  note: string | null,
): string | null {
  const lang: Lang = isLang(order.language) ? order.language : 'en';
  const t = orderText(lang);
  const withNote = (text: string) => (note ? `${text}\n${t.note(note)}` : text);
  switch (order.status) {
    case 'confirmed': {
      const kept = order.items.filter((item) => (item.confirmedQuantity ?? item.quantity) > 0);
      const lines = kept.map(
        (item) => `• ${itemLine(item, item.confirmedQuantity ?? item.quantity)}`,
      );
      const notAvailable = order.items
        .filter((item) => (item.confirmedQuantity ?? item.quantity) < item.quantity)
        .map((item) =>
          t.removedByShop(
            itemLine(item, item.quantity - (item.confirmedQuantity ?? item.quantity)),
          ),
        );
      const delivery = order.fulfilment === 'delivery';
      const total = rupees(order.total);
      const upi = policy.upiId?.trim();
      return withNote(
        [
          t.confirmed(order.code, shop),
          ...lines,
          ...notAvailable,
          t.subtotal(rupees(order.subtotal)),
          ...(delivery ? [t.deliveryCharge(rupees(order.deliveryCharge ?? 0))] : []),
          t.total(total),
          ...(!delivery && policy.pickupAddress?.trim()
            ? [t.pickupAt(policy.pickupAddress.trim())]
            : []),
          '',
          upi
            ? t.payTo(total, policy.upiName?.trim() ? `${upi} (${policy.upiName.trim()})` : upi)
            : t.payShop(shop),
        ].join('\n'),
      );
    }
    case 'rejected':
      return withNote(t.rejected(order.code, shop));
    case 'expired':
      return t.expired(order.code, shop);
    case 'cancelled':
      return withNote(t.cancelledByShop(order.code, shop));
    default:
      return null;
  }
}
