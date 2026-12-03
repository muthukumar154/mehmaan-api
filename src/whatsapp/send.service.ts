import { Inject, Injectable, Logger } from '@nestjs/common';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { PermanentJobError, WindowClosedError } from '../jobs/errors';
import { type SendJobPayload } from './jobs';
import { WhatsAppApiError, WHATSAPP_TRANSPORT, type WhatsAppTransport } from './transport';

/**
 * Delivers one stored outbound message through the Cloud API.
 *
 * The service window is checked here, not at the webhook: time passes between
 * the guest's message and the send, and Meta rejects free-form text outside
 * 24 hours. That rejection is permanent — retrying cannot reopen the window —
 * so it fails the job instead of burning five attempts.
 */
@Injectable()
export class WhatsAppSendService {
  private readonly logger = new Logger(WhatsAppSendService.name);

  constructor(
    private readonly messages: MessageRepository,
    private readonly conversations: ConversationRepository,
    private readonly hotels: HotelRepository,
    private readonly secrets: HotelSecretService,
    @Inject(WHATSAPP_TRANSPORT) private readonly transport: WhatsAppTransport,
  ) {}

  async handle(payload: SendJobPayload): Promise<void> {
    const message = await this.messages.findById(payload.messageId);
    if (!message) throw new PermanentJobError('message_missing');

    // A retried job must not send the same text twice.
    if (message.waMessageId) return;

    const conversation = await this.conversations.findById(message.conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');

    const windowEndsAt = conversation.serviceWindowEndsAt;
    if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) throw new WindowClosedError();

    const hotel = await this.hotels.findById(payload.hotelId);
    const phoneNumberId = hotel?.channel.whatsappPhoneNumberId;
    if (!hotel || !phoneNumberId) {
      throw new PermanentJobError('channel_not_configured', 'Hotel has no WhatsApp number id.');
    }

    const credentials = await this.secrets.whatsApp(hotel.id);
    if (!credentials) {
      throw new PermanentJobError('credentials_missing', 'No usable WhatsApp access token.');
    }

    const body = message.text?.trim();
    if (!body) throw new PermanentJobError('empty_message');

    try {
      const result = await this.transport.sendText({
        phoneNumberId,
        token: credentials.token,
        to: conversation.channelUserId,
        body,
      });

      await this.messages.markSent(message.id, result.providerMessageId);
      this.logger.log(
        `Sent WhatsApp message ${message.id} to ${mask(conversation.channelUserId)} (${result.providerMessageId ?? 'no id'})`,
      );
    } catch (error) {
      if (error instanceof WhatsAppApiError && error.permanent) {
        throw new PermanentJobError(`meta_${error.code ?? error.status}`, error.message);
      }
      throw error;
    }
  }
}

/** Phone numbers are personal data; logs keep only the last four digits. */
function mask(value: string): string {
  return value.length <= 4 ? value : `***${value.slice(-4)}`;
}
