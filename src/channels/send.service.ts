import { Injectable, Optional, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Hotel } from '../generated/prisma-mongo';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { PermanentJobError, WindowClosedError } from '../jobs/errors';
import { ChannelAdapterRegistry } from './adapter.registry';
import type { ChannelAdapter, ChannelTarget } from './channel.types';
import { planInteractive, readCandidates } from './interactive';
import { type SendJobPayload } from './jobs';
import { splitMessage } from './split';
import { RealtimeService } from '../realtime/realtime.service';

/**
 * Delivers one stored outbound message through its conversation's channel.
 *
 * The service window is checked here, not at the webhook: time passes between
 * the guest's message and the send, and Meta rejects free-form text outside
 * 24 hours. That rejection is permanent — retrying cannot reopen the window —
 * so it fails the job instead of burning five attempts.
 *
 * A body longer than the channel allows goes out as several parts. Each
 * delivered part is recorded before the next is sent, so a retry resumes at
 * the first undelivered part instead of repeating earlier ones.
 */
@Injectable()
export class ChannelSendService {
  private readonly logger = new Logger(ChannelSendService.name);

  constructor(
    private readonly messages: MessageRepository,
    private readonly conversations: ConversationRepository,
    private readonly hotels: HotelRepository,
    private readonly adapters: ChannelAdapterRegistry,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  async handle(payload: SendJobPayload): Promise<void> {
    try {
      await this.send(payload);
    } catch (error) {
      // A send that will never succeed must show as failed in the inbox,
      // otherwise staff believe the guest got the reply.
      if (error instanceof PermanentJobError || error instanceof WindowClosedError) {
        await this.markFailed(payload, error);
      }
      throw error;
    }
  }

  private async markFailed(payload: SendJobPayload, error: Error): Promise<void> {
    const message = await this.messages.findById(payload.messageId).catch(() => null);
    if (!message) return;
    await this.messages.mergeDelivery(message.id, {
      status: 'failed',
      at: new Date().toISOString(),
      errorCode: error instanceof PermanentJobError ? error.reason : 'window_closed',
      errorTitle: failureTitle(error),
    });
    this.realtime?.publish({
      type: 'message.updated',
      hotelId: message.hotelId,
      conversationId: message.conversationId,
    });
  }

  private async send(payload: SendJobPayload): Promise<void> {
    const message = await this.messages.findById(payload.messageId);
    if (!message) throw new PermanentJobError('message_missing');

    // A retried job must not send the same text twice.
    if (message.providerMessageId) return;

    const conversation = await this.conversations.findById(message.conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');

    const windowEndsAt = conversation.serviceWindowEndsAt;
    if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) throw new WindowClosedError();

    const hotel = await this.hotels.findById(payload.hotelId);
    if (!hotel) throw new PermanentJobError('hotel_missing');

    const adapter = this.adapters.get(conversation.channel);
    const target = await adapter.target(hotel, conversation.channelUserId);

    const body = message.text?.trim();
    if (!body) throw new PermanentJobError('empty_message');

    // Interactive first: a planned message carries the same text in its body,
    // so it is still a complete answer if the channel rejects it.
    if (await this.sendInteractive(adapter, hotel, conversation.id, message.id, target, body)) {
      return;
    }

    const parts = splitMessage(body, adapter.maxTextLength);
    const alreadySent = parts.length > 1 ? (message.providerMessageIds ?? []).length : 0;

    try {
      let lastId: string | null = null;
      for (let index = alreadySent; index < parts.length; index += 1) {
        lastId = await adapter.sendText(target, parts[index]);
        if (parts.length > 1) await this.messages.recordPartSent(message.id, lastId);
      }

      // For a split send the first part's id is the one Meta's callbacks and
      // echoes quote first; every id is also in providerMessageIds.
      const primaryId =
        parts.length > 1
          ? ((await this.messages.findById(message.id))?.providerMessageIds?.[0] ?? lastId)
          : lastId;
      await this.messages.markSent(message.id, primaryId);
      this.realtime?.publish({
        type: 'message.updated',
        hotelId: hotel.id,
        conversationId: conversation.id,
      });

      this.logger.log(
        `Sent ${conversation.channel} message ${message.id} to ${mask(conversation.channelUserId)}` +
          `${parts.length > 1 ? ` in ${parts.length} parts` : ''} (${primaryId ?? 'no id'})`,
      );
    } catch (error) {
      const reason = adapter.permanentReason(error);
      if (reason) throw new PermanentJobError(reason, (error as Error).message);
      throw error;
    }
  }

  /**
   * Tries the model's proposed choices. Returns true when an interactive
   * message was delivered, false when the caller should send plain text.
   *
   * A permanent rejection (an invalid row, a Flow that is not published) is
   * not the guest's problem: the text still answers them. A closed window is
   * different �?" text would fail too, so it is surfaced as permanent.
   */
  private async sendInteractive(
    adapter: ChannelAdapter,
    hotel: Hotel,
    conversationId: string,
    messageId: string,
    target: ChannelTarget,
    body: string,
  ): Promise<boolean> {
    if (!adapter.interactive || !adapter.sendInteractive) return false;

    const candidates = readCandidates((await this.messages.findById(messageId))?.payload);
    const plan = planInteractive({
      body,
      ...candidates,
      limits: adapter.interactive,
      flowConfig: flowConfigFor(hotel),
      allowedUrls: hotelLinks(hotel),
    });
    if (!plan) return false;

    try {
      const providerMessageId = await adapter.sendInteractive(target, plan);
      await this.messages.markSent(messageId, providerMessageId, plan);
      this.realtime?.publish({
        type: 'message.updated',
        hotelId: hotel.id,
        conversationId,
      });
      this.logger.log(
        `Sent ${plan.kind} message ${messageId} to ${mask(target.to)} (${providerMessageId ?? 'no id'})`,
      );
      return true;
    } catch (error) {
      const reason = adapter.permanentReason(error);
      if (!reason || reason === 'meta_131047') {
        if (reason) throw new PermanentJobError(reason, (error as Error).message);
        throw error;
      }
      this.logger.warn(
        `Interactive ${plan.kind} rejected (${reason}); falling back to text for ${messageId}`,
      );
      return false;
    }
  }
}

/** The hotel's own links: the only URLs a CTA button may open. */
function hotelLinks(hotel: Hotel): string[] {
  return [hotel.contact?.website, hotel.address?.mapsUrl]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
}

/** A Flow is only offered when the hotel has published one. */
function flowConfigFor(hotel: Hotel): { id: string; token: string } | null {
  const id = hotel.channel.flowId?.trim();
  if (!hotel.channel.flowEnabled || !id) return null;
  // A static Flow ignores the token; it still must be unique per send so the
  // response can be traced back if the Flow later gains a data endpoint.
  return { id, token: randomUUID().replace(/-/g, '') };
}

function failureTitle(error: Error): string {
  if (error instanceof WindowClosedError) return 'Not sent: the 24-hour reply window closed.';
  if (
    error instanceof PermanentJobError &&
    (error.reason === 'credentials_missing' || error.reason === 'channel_not_configured')
  ) {
    return 'Not sent: this channel is not connected for the hotel.';
  }
  return 'Not sent: the channel rejected the message.';
}

/** Guest ids are personal data; logs keep only the last four characters. */
function mask(value: string): string {
  return value.length <= 4 ? value : `***${value.slice(-4)}`;
}
