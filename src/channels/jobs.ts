import { z } from 'zod';

/** Payload of every `<channel>.send` job: the stored message to deliver. */
export const sendJobSchema = z.object({
  hotelId: z.string().min(1),
  messageId: z.string().min(1),
});

export type SendJobPayload = z.infer<typeof sendJobSchema>;

/**
 * Per-guest FIFO scope for inbound turns: two hotels can share an account only
 * by mistake, so hotelId is part of the key. WhatsApp keys keep their original
 * shape so jobs queued before the channel refactor stay in order.
 */
export function inboundOrderingKey(hotelId: string, userId: string, channel = 'whatsapp'): string {
  return channel === 'whatsapp'
    ? `inbound:${hotelId}:${userId}`
    : `inbound:${channel}:${hotelId}:${userId}`;
}

/** Replies to one conversation are delivered in the order they were queued. */
export function sendOrderingKey(conversationId: string): string {
  return `send:${conversationId}`;
}
