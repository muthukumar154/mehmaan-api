import type { Conversation, Hotel } from '../generated/prisma-mongo';

/**
 * Who a trace belongs to in Langfuse, as langchainbot names it: the session
 * is the business, channel and channel user; the user is the channel user.
 * On WhatsApp the channel user is the phone number, so it reaches Langfuse;
 * on Instagram it is the Instagram id, on web chat a random id.
 */
export function traceIdentity(
  business: Pick<Hotel, 'id'>,
  conversation: Pick<Conversation, 'channel' | 'channelUserId'>,
): { sessionId: string; userId: string } {
  return {
    sessionId: `${business.id}:${conversation.channel}:${conversation.channelUserId}`,
    userId: conversation.channelUserId,
  };
}
