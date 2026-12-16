import {
  Controller,
  ForbiddenException,
  Get,
  Logger,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators';
import { ConfigService } from '../config/config.service';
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
import { verifyHandshakeToken, verifyMetaSignature } from './signature';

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
  ) {}

  @Get()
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

  @Post()
  @Public()
  async receive(
    @Req() request: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    const appSecret = this.config.whatsappAppSecret;
    if (!appSecret) {
      // Fail loudly rather than accepting unsigned traffic.
      throw new ServiceUnavailableException('WhatsApp is not configured.');
    }

    const signature = request.header('x-hub-signature-256') ?? undefined;
    if (!verifyMetaSignature({ rawBody: request.rawBody, header: signature, appSecret })) {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    // A verified payload we cannot interpret is Meta's problem; acking avoids
    // an endless retry loop over something we will never handle.
    const parsed = parseWhatsappWebhook(request.body);
    if (!parsed.messages.length && !parsed.statuses.length) {
      res.status(200).json({ received: true });
      return;
    }

    let queued = 0;
    let duplicates = 0;
    let unroutable = 0;

    for (const message of parsed.messages) {
      const hotel = await this.hotels.findByWhatsappPhoneNumberId(message.phoneNumberId);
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
      const eventId = whatsappStatusEventId(status);
      const hotel = await this.hotels.findByWhatsappPhoneNumberId(status.phoneNumberId);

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
