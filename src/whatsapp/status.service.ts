import { Injectable } from '@nestjs/common';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { type StatusJobPayload } from './jobs';

/**
 * Delivery callbacks: sent → delivered → read, or failed with a Meta error.
 *
 * `failed` updates are folded into the stored message payload; they do not
 * trigger a retry. Meta failing to deliver is usually a blocked number or an
 * unreachable device, and the outbound job itself already succeeded.
 */
@Injectable()
export class WhatsAppStatusService {
  constructor(private readonly messages: MessageRepository) {}

  async handle(payload: StatusJobPayload): Promise<void> {
    const message = await this.messages.findByWaMessageId(payload.waMessageId);
    // Unknown ids are normal: older sends, or messages sent outside the app.
    if (!message) return;

    await this.messages.mergeDelivery(message.id, {
      status: payload.status,
      at: payload.receivedAt,
      errorCode: payload.errorCode,
      errorTitle: payload.errorTitle,
    });
  }
}
