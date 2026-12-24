import { z } from 'zod';
import type { RenderedEmail } from './inquiry-email';

/**
 * The shop's email about an order request: a new one, or a reminder that one
 * is still waiting. Stored as data, rendered when sent. Pure.
 */

export const orderEmailSchema = z.object({
  kind: z.enum(['new', 'reminder']),
  shopName: z.string().trim().min(1),
  code: z.string().trim().min(1),
  customer: z.string().trim().min(1),
  channel: z.string().trim().min(1),
  fulfilment: z.enum(['delivery', 'pickup']),
  /** "Blue Anarkali (KUR-101), Navy Blue / XL × 1: ₹1,299" */
  items: z.array(z.string()).min(1),
  subtotal: z.string(),
  expiresIn: z.string(),
  ordersUrl: z.string().trim().min(1),
});

export type OrderEmailData = z.infer<typeof orderEmailSchema>;

export function renderOrderEmail(data: OrderEmailData): RenderedEmail {
  const subject =
    data.kind === 'new'
      ? `New order ${data.code} — ${data.subtotal} — ${data.shopName}`
      : `Waiting for you: order ${data.code} — ${data.shopName}`;
  const lead =
    data.kind === 'new'
      ? `${data.customer} sent order ${data.code} on ${channelLabel(data.channel)} (${data.fulfilment}).`
      : `Order ${data.code} from ${data.customer} is still waiting for you.`;
  const lines = [
    lead,
    '',
    ...data.items.map((item) => `• ${item}`),
    `Subtotal: ${data.subtotal}`,
    '',
    `Confirm or reject it within ${data.expiresIn}, or it expires and the customer is told.${data.fulfilment === 'delivery' ? ' Add the delivery charge when you confirm.' : ''}`,
    '',
    `Open orders: ${data.ordersUrl}`,
  ];
  const text = lines.join('\n');
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">${lines
    .map((line) =>
      line.startsWith('Open orders: ')
        ? `<p><a href="${escapeHtml(data.ordersUrl)}">Open orders</a></p>`
        : line
          ? `<div>${escapeHtml(line)}</div>`
          : '<br>',
    )
    .join('')}</div>`;
  return { subject, text, html };
}

function channelLabel(channel: string): string {
  return channel === 'instagram' ? 'Instagram' : channel === 'whatsapp' ? 'WhatsApp' : channel;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
