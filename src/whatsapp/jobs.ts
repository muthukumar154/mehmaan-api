import { z } from 'zod';
import type { InboundMessage, InboundStatus } from './payload';

/** Job type names live in one place: the webhook writes them, the worker reads them. */
export const WHATSAPP_INBOUND_JOB = 'whatsapp.inbound';
export const WHATSAPP_SEND_JOB = 'whatsapp.send';
export const WHATSAPP_STATUS_JOB = 'whatsapp.status';

export const inboundJobSchema = z.object({
  hotelId: z.string().min(1),
  phoneNumberId: z.string().min(1),
  waId: z.string().min(1),
  waMessageId: z.string().min(1),
  /** ISO string: Prisma's Json column cannot hold a Date. */
  receivedAt: z.string().min(1),
  kind: z.enum(['text', 'media', 'unsupported']),
  text: z.string().nullable(),
  mediaType: z.string().nullable(),
  mediaId: z.string().nullable(),
  contactName: z.string().nullable(),
  rawType: z.string(),
});

export type InboundJobPayload = z.infer<typeof inboundJobSchema>;

/**
 * Meta's message id is the idempotency key for an inbound event. Statuses use
 * their own scheme because one message id produces sent, delivered and read
 * callbacks, each a separate event.
 */
export function whatsappMessageEventId(waMessageId: string): string {
  return waMessageId;
}

export function whatsappStatusEventId(status: InboundStatus): string {
  return `status:${status.waMessageId}:${status.status}:${status.timestamp.getTime()}`;
}

export const sendJobSchema = z.object({
  hotelId: z.string().min(1),
  messageId: z.string().min(1),
});

export type SendJobPayload = z.infer<typeof sendJobSchema>;

/**
 * Per-guest FIFO scope for inbound turns: two hotels can share a phone number
 * only by mistake, so hotelId is part of the key.
 */
export function inboundOrderingKey(hotelId: string, waId: string): string {
  return `inbound:${hotelId}:${waId}`;
}

/** Replies to one conversation are delivered in the order they were queued. */
export function sendOrderingKey(conversationId: string): string {
  return `send:${conversationId}`;
}

export const statusJobSchema = z.object({
  hotelId: z.string().nullable(),
  waMessageId: z.string().min(1),
  status: z.string().min(1),
  receivedAt: z.string().min(1),
  errorCode: z.number().int().nullable(),
  errorTitle: z.string().nullable(),
});

export type StatusJobPayload = z.infer<typeof statusJobSchema>;

export function toInboundJobPayload(hotelId: string, message: InboundMessage): InboundJobPayload {
  return {
    hotelId,
    phoneNumberId: message.phoneNumberId,
    waId: message.waId,
    waMessageId: message.waMessageId,
    receivedAt: message.receivedAt.toISOString(),
    kind: message.kind,
    text: message.text,
    mediaType: message.mediaType,
    mediaId: message.mediaId,
    contactName: message.contactName,
    rawType: message.rawType,
  };
}

export function toStatusJobPayload(
  hotelId: string | null,
  status: InboundStatus,
): StatusJobPayload {
  return {
    hotelId,
    waMessageId: status.waMessageId,
    status: status.status,
    receivedAt: status.timestamp.toISOString(),
    errorCode: status.errorCode,
    errorTitle: status.errorTitle,
  };
}
