import { z } from 'zod';
import type { InboundTurn } from '../channels/channel.types';
import type { InboundMessage, InboundStatus } from './payload';

// Shared with every channel; re-exported so existing imports keep working.
export {
  inboundOrderingKey,
  sendJobSchema,
  sendOrderingKey,
  type SendJobPayload,
} from '../channels/jobs';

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
  kind: z.enum(['text', 'media', 'flow', 'unsupported']),
  text: z.string().nullable(),
  mediaType: z.string().nullable(),
  mediaId: z.string().nullable(),
  contactName: z.string().nullable(),
  rawType: z.string(),
  /** A tapped reply button / list row, resolved against the sent message. */
  choiceId: z.string().nullable().default(null),
  replyToProviderMessageId: z.string().nullable().default(null),
  flowResponse: z.record(z.string(), z.unknown()).nullable().default(null),
  flowResponseRaw: z.string().nullable().default(null),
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
    choiceId: message.choiceId,
    replyToProviderMessageId: message.replyToProviderMessageId,
    flowResponse: message.flowResponse,
    flowResponseRaw: message.flowResponseRaw,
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

/** A queued WhatsApp inbound job, in the shared pipeline's terms. */
export function toInboundTurn(payload: InboundJobPayload): InboundTurn {
  return {
    channel: 'whatsapp',
    hotelId: payload.hotelId,
    accountId: payload.phoneNumberId,
    userId: payload.waId,
    providerMessageId: payload.waMessageId,
    receivedAt: payload.receivedAt,
    kind: payload.kind,
    text: payload.text,
    mediaType: payload.mediaType,
    mediaId: payload.mediaId,
    contactName: payload.contactName,
    username: null,
    phone: payload.waId,
    rawType: payload.rawType,
    choiceId: payload.choiceId,
    replyToProviderMessageId: payload.replyToProviderMessageId,
    flowResponse: payload.flowResponse,
    flowResponseRaw: payload.flowResponseRaw,
  };
}
