import { z } from 'zod';
import type { RenderedEmail } from './inquiry-email';

/**
 * The shop's email when a caller needs the owner: the voice agent could not
 * help, or they asked for a person. Stored as data, rendered when sent. Pure.
 */

export const callHandOffEmailSchema = z.object({
  shopName: z.string().trim().min(1),
  caller: z.string().trim().min(1),
  /** "26 Dec, 8:02 pm" in India time. */
  when: z.string().trim().min(1),
  need: z.string().trim().min(1),
  /** The last lines of the call. */
  transcript: z.array(z.string()),
  inboxUrl: z.string().trim().min(1),
});

export type CallHandOffEmailData = z.infer<typeof callHandOffEmailSchema>;

export function renderCallHandOffEmail(data: CallHandOffEmailData): RenderedEmail {
  const subject = `A caller needs you: ${data.caller} — ${data.shopName}`;
  const lines = [
    `${data.caller} called ${data.shopName} on WhatsApp at ${data.when}.`,
    '',
    `They need: ${data.need}`,
    '',
    ...(data.transcript.length ? ['From the call:', ...data.transcript, ''] : []),
    'Call or message them back on WhatsApp.',
    '',
    `Open the chat: ${data.inboxUrl}`,
  ];
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">${lines
    .map((line) =>
      line.startsWith('Open the chat: ')
        ? `<p><a href="${escapeHtml(data.inboxUrl)}">Open the chat</a></p>`
        : line
          ? `<div>${escapeHtml(line)}</div>`
          : '<br>',
    )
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
