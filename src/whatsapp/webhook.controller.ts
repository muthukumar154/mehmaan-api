import {
  Controller,
  ForbiddenException,
  Get,
  Logger,
  Optional,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { VoiceService } from '../voice/voice.service';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators';
import { ConfigService } from '../config/config.service';
import { MetaAppService } from '../hotels/meta-app.service';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { WebhookEventRepository } from '../prisma/mongo/repositories/ops.repository';
import {
  WHATSAPP_INBOUND_JOB,
  WHATSAPP_STATUS_JOB,
  inboundOrderingKey,
  toInboundJobPayload,
  toStatusJobPayload,
  whatsappStatusEventId,
} from './jobs';
import { parseWhatsappWebhook } from './payload';
import { verifyHandshakeToken } from './signature';

/**
 * WhatsApp Cloud API webhook.
 *
 * The handler's only job is to authenticate, record and enqueue. It never calls
 * a model or Meta, so it can answer in milliseconds — Meta retries anything slow
 * or non-2xx, and a retry storm is how duplicate guest messages happen.
 *
 * GET is the one-time subscription handshake; POST is every message and status.
 */
@Controller('api/webhooks/whatsapp')
export class WhatsAppWebhookController {
  private readonly logger = new Logger(WhatsAppWebhookController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly hotels: HotelRepository,
    private readonly events: WebhookEventRepository,
    private readonly jobs: OutboxJobRepository,
    private readonly metaApp: MetaAppService,
    @Optional() private readonly voice?: VoiceService,
  ) {}

  // With or without the business slug: Meta keeps one URL per app, and events
  // are routed by the number or account they are for.
  @Get(['/', ':slug'])
  @Public()
  verifyHandshake(@Query() query: Record<string, unknown>, @Res() res: Response): void {
    const mode = text(query['hub.mode']);
    const token = text(query['hub.verify_token']);
    const challenge = text(query['hub.challenge']);

    if (mode !== 'subscribe' || !verifyHandshakeToken(token, this.config.whatsappVerifyToken)) {
      throw new ForbiddenException('Webhook verification failed.');
    }

    // Meta expects the raw challenge string, not JSON.
    res
      .status(200)
      .type('text/plain')
      .send(challenge ?? '');
  }

  @Post(['/', ':slug'])
  @Public()
  async receive(
    @Req() request: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    // Read before it is verified: the number it is for decides which app's secret
    // must have signed it. Nothing is stored or queued until that check passes.
    const parsed = parseWhatsappWebhook(request.body);
    if (!parsed.messages.length && !parsed.statuses.length && !parsed.calls.length) {
      // Nothing we act on; acking avoids an endless retry loop.
      res.status(200).json({ received: true });
      return;
    }

    const accounts = await this.metaApp.verifyWebhook({
      channel: 'whatsapp',
      rawBody: request.rawBody,
      signature: request.header('x-hub-signature-256') ?? undefined,
      accountIds: [...parsed.messages, ...parsed.statuses, ...parsed.calls].map(
        (item) => item.phoneNumberId,
      ),
      findHotel: (id) => this.hotels.findByWhatsappPhoneNumberId(id),
    });

    let queued = 0;
    let duplicates = 0;
    let unroutable = 0;

    // Calls are answered at once, not queued: WhatsApp waits only ~30 seconds.
    for (const call of parsed.calls) {
      const hotel = accounts.get(call.phoneNumberId)?.hotel;
      if (!hotel || !this.voice) continue;
      const { queue } = await this.events.recordOnce({
        provider: 'whatsapp',
        eventId: `call:${call.callId}:${call.event}`,
        hotelId: hotel.id,
        payload: { kind: 'call', event: call.event, waId: call.waId },
      });
      if (!queue) {
        duplicates += 1;
        continue;
      }
      void this.voice.handle(hotel, call);
    }

    for (const message of parsed.messages) {
      const account = accounts.get(message.phoneNumberId);
      if (!account) continue;
      const { hotel } = account;
      if (!hotel) {
        unroutable += 1;
        await this.events.recordOnce({
          provider: 'whatsapp',
          eventId: message.waMessageId,
          payload: { kind: 'unroutable', phoneNumberId: message.phoneNumberId },
        });
        continue;
      }

      const { queue } = await this.events.recordOnce({
        provider: 'whatsapp',
        eventId: message.waMessageId,
        hotelId: hotel.id,
        payload: { kind: 'message', type: message.rawType, waId: message.waId },
      });
      // A redelivery of an event that never reached the queue goes through.
      if (!queue) {
        duplicates += 1;
        continue;
      }

      await this.jobs.enqueue({
        type: WHATSAPP_INBOUND_JOB,
        payload: toInboundJobPayload(hotel.id, message),
        idempotencyKey: `${WHATSAPP_INBOUND_JOB}:${message.waMessageId}`,
        orderingKey: inboundOrderingKey(hotel.id, message.waId),
      });
      queued += 1;
    }

    for (const status of parsed.statuses) {
      const account = accounts.get(status.phoneNumberId);
      if (!account) continue;
      const { hotel } = account;
      const eventId = whatsappStatusEventId(status);

      const { queue } = await this.events.recordOnce({
        provider: 'whatsapp',
        eventId,
        hotelId: hotel?.id ?? null,
        payload: { kind: 'status', status: status.status },
      });
      // A redelivery of an event that never reached the queue goes through.
      if (!queue) {
        duplicates += 1;
        continue;
      }

      await this.jobs.enqueue({
        type: WHATSAPP_STATUS_JOB,
        payload: toStatusJobPayload(hotel?.id ?? null, status),
        idempotencyKey: `${WHATSAPP_STATUS_JOB}:${eventId}`,
      });
      queued += 1;
    }

    if (unroutable) {
      this.logger.warn(`${unroutable} WhatsApp message(s) had no matching hotel phone_number_id.`);
    }

    res.status(200).json({ received: true, queued, duplicates, unroutable });
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
