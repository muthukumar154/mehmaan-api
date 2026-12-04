import { Injectable, Optional } from '@nestjs/common';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { type StatusJobPayload } from './jobs';
import { RealtimeService } from '../realtime/realtime.service';

/**
 * Delivery callbacks: sent → delivered → read, or failed with a Meta error.
 *
 * `failed` updates are folded into the stored message payload; they do not
 * trigger a retry. Meta failing to deliver is usually a blocked number or an
 * unreachable device, and the outbound job itself already succeeded.
 */
@Injectable()
export class WhatsAppStatusService {
  constructor(
    private readonly messages: MessageRepository,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  async handle(payload: StatusJobPayload): Promise<void> {
    const message = await this.messages.findByProviderMessageId(payload.waMessageId);
    // Unknown ids are normal: older sends, or messages sent outside the app.
    if (!message) return;

    await this.messages.mergeDelivery(message.id, {
      status: payload.status,
      at: payload.receivedAt,
      errorCode: payload.errorCode,
      errorTitle: payload.errorTitle,
    });
    this.realtime?.publish({
      type: 'message.updated',
      hotelId: message.hotelId,
      conversationId: message.conversationId,
    });
  }
}
