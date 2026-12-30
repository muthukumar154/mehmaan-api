import { z } from 'zod';
import type { RenderedEmail } from './inquiry-email';

/**
 * The real-estate business's email for a new qualified lead, or for a customer
 * who asked to be called back. Stored as data, rendered when sent. Pure.
 */

export const realtyLeadEmailSchema = z.object({
  businessName: z.string().trim().min(1),
  kind: z.enum(['lead', 'callback']),
  customer: z.string().trim().min(1),
  phone: z.string().trim().nullable(),
  /** "WhatsApp", "Instagram", "Web chat". */
  channel: z.string().trim().min(1),
  /** "Rent · 2 BHK flat · Anna Nagar · under ₹25,000", one fact per line. */
  requirement: z.array(z.string()),
  /** "NR-104 · 2 BHK in Anna Nagar · ₹22,000/month". */
  listings: z.array(z.string()),
  note: z.string().nullable(),
  leadsUrl: z.string().trim().min(1),
  chatUrl: z.string().trim().nullable(),
});

export type RealtyLeadEmailData = z.infer<typeof realtyLeadEmailSchema>;

export function renderRealtyLeadEmail(data: RealtyLeadEmailData): RenderedEmail {
  const subject =
    data.kind === 'callback'
      ? `Call back: ${data.customer} — ${data.businessName}`
      : `New lead: ${data.customer} — ${data.businessName}`;
  const lines = [
    data.kind === 'callback'
      ? `${data.customer} asked ${data.businessName} to call them back.`
      : `${data.customer} is looking for a property with ${data.businessName}.`,
    '',
    `Phone: ${data.phone ?? 'not shared yet'}`,
    `Came from: ${data.channel}`,
    ...(data.note ? [`Note: ${data.note}`] : []),
    '',
    ...(data.requirement.length
      ? ['Looking for:', ...data.requirement.map((line) => `• ${line}`), '']
      : []),
    ...(data.listings.length
      ? ['Listings discussed:', ...data.listings.map((line) => `• ${line}`), '']
      : []),
    'Assign it to someone on the Leads page.',
    '',
    ...(data.chatUrl ? [`Open the chat: ${data.chatUrl}`] : []),
    `Open leads: ${data.leadsUrl}`,
  ];
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">${lines
    .map((line) => {
      if (line.startsWith('Open the chat: ') && data.chatUrl)
        return `<p><a href="${escapeHtml(data.chatUrl)}">Open the chat</a></p>`;
      if (line.startsWith('Open leads: '))
        return `<p><a href="${escapeHtml(data.leadsUrl)}">Open leads</a></p>`;
      return line ? `<div>${escapeHtml(line)}</div>` : '<br>';
    })
    .join('')}</div>`;
  return { subject, text: lines.join('\n'), html };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
