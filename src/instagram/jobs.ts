import { z } from 'zod';
import type { InboundTurn } from '../channels/channel.types';
import type { InstagramInbound } from './payload';

export const INSTAGRAM_INBOUND_JOB = 'instagram.inbound';
export const INSTAGRAM_SEND_JOB = 'instagram.send';
export const INSTAGRAM_TOKEN_REFRESH_JOB = 'instagram.token_refresh';

/**
 * Echoes run a few seconds late: the send job stores the provider id right
 * after Meta answers, and the echo can arrive before that. By then the id is
 * known and the echo is recognised as our own send.
 */
export const ECHO_DELAY_MS = 8_000;

export const instagramInboundJobSchema = z.object({
  hotelId: z.string().min(1),
  accountId: z.string().min(1),
  userId: z.string().min(1),
  mid: z.string().min(1),
  receivedAt: z.string().min(1),
  kind: z.enum(['text', 'media', 'story', 'echo']),
  text: z.string().nullable(),
  mediaType: z.string().nullable(),
  rawType: z.string(),
  // Optional so jobs queued before quick replies existed still parse.
  choiceId: z.string().nullable().optional(),
  sharedPostId: z.string().nullable().optional(),
  mediaUrl: z.string().nullable().optional(),
});

export type InstagramInboundJobPayload = z.infer<typeof instagramInboundJobSchema>;

export function toInstagramJobPayload(
  hotelId: string,
  message: InstagramInbound,
): InstagramInboundJobPayload {
  return {
    hotelId,
    accountId: message.accountId,
    userId: message.userId,
    mid: message.mid,
    receivedAt: message.receivedAt.toISOString(),
    kind: message.kind,
    text: message.text,
    mediaType: message.mediaType,
    rawType: message.rawType,
    choiceId: message.choiceId,
    sharedPostId: message.sharedPostId,
    mediaUrl: message.mediaUrl ?? null,
  };
}

export function instagramToInboundTurn(payload: InstagramInboundJobPayload): InboundTurn {
  return {
    channel: 'instagram',
    hotelId: payload.hotelId,
    accountId: payload.accountId,
    userId: payload.userId,
    providerMessageId: payload.mid,
    receivedAt: payload.receivedAt,
    kind: payload.kind,
    text: payload.text,
    mediaType: payload.mediaType,
    mediaId: null,
    contactName: null,
    username: null,
    phone: null,
    rawType: payload.rawType,
    choiceId: payload.choiceId ?? null,
    replyToProviderMessageId: null,
    sharedPostId: payload.sharedPostId ?? null,
    mediaUrl: payload.mediaUrl ?? null,
  };
}

export const INSTAGRAM_COMMENT_JOB = 'instagram.comment';
export const INSTAGRAM_COMMENT_PUBLIC_JOB = 'instagram.comment_public';

export const instagramCommentJobSchema = z.object({
  hotelId: z.string().min(1),
  accountId: z.string().min(1),
  commentId: z.string().min(1),
  mediaId: z.string().min(1),
  text: z.string(),
  fromId: z.string().min(1),
  username: z.string().nullable(),
  receivedAt: z.string().min(1),
});
export type InstagramCommentJobPayload = z.infer<typeof instagramCommentJobSchema>;

/** The public "Sent you a DM" reply, queued after the private reply went out. */
export const instagramCommentPublicJobSchema = z.object({
  hotelId: z.string().min(1),
  commentId: z.string().min(1),
  text: z.string().min(1),
});
