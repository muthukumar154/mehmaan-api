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
import { inboundOrderingKey } from '../channels/jobs';
import { ConfigService } from '../config/config.service';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { WebhookEventRepository } from '../prisma/mongo/repositories/ops.repository';
import { verifyHandshakeToken, verifyMetaSignature } from '../whatsapp/signature';
import { ECHO_DELAY_MS, INSTAGRAM_INBOUND_JOB, toInstagramJobPayload } from './jobs';
import { parseInstagramWebhook } from './payload';

/**
 * Instagram messaging webhook (Instagram API with Instagram Login).
 *
 * Same contract as the WhatsApp webhook: authenticate, record once, enqueue,
 * answer in milliseconds. Meta retries anything slow or non-2xx.
 */
@Controller('api/webhooks/instagram')
export class InstagramWebhookController {
  private readonly logger = new Logger(InstagramWebhookController.name);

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

    if (mode !== 'subscribe' || !verifyHandshakeToken(token, this.config.instagramVerifyToken)) {
      throw new ForbiddenException('Webhook verification failed.');
    }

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
    // Unified Login webhooks come from the Meta app's `instagram` object and
    // are signed with the Meta app secret.
    const appSecret = this.config.metaAppSecret;
    if (!appSecret) {
      throw new ServiceUnavailableException('Instagram is not configured.');
    }

    const signature = request.header('x-hub-signature-256') ?? undefined;
    if (!verifyMetaSignature({ rawBody: request.rawBody, header: signature, appSecret })) {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    const parsed = parseInstagramWebhook(request.body);
    let queued = 0;
    let duplicates = 0;
    let unroutable = 0;
    let ownEchoes = 0;

    for (const message of parsed.messages) {
      // An echo stamped with our own app id is a copy of a bot/inbox send.
      const ownAppId = this.config.metaAppId;
      if (message.kind === 'echo' && ownAppId && message.appId === ownAppId) {
        ownEchoes += 1;
        continue;
      }

      const hotel = await this.hotels.findByInstagramAccountId(message.accountId);
      if (!hotel || !hotel.channel.instagramEnabled) {
        unroutable += 1;
        await this.events.recordOnce({
          provider: 'instagram',
          eventId: message.mid,
          payload: { kind: 'unroutable', accountId: message.accountId },
        });
        continue;
      }

      const { queue } = await this.events.recordOnce({
        provider: 'instagram',
        eventId: message.mid,
        hotelId: hotel.id,
        payload: { kind: message.kind, type: message.rawType, userId: message.userId },
      });
      // A redelivery of an event that never reached the queue goes through.
      if (!queue) {
        duplicates += 1;
        continue;
      }

      const echo = message.kind === 'echo';
      await this.jobs.enqueue({
        type: INSTAGRAM_INBOUND_JOB,
        payload: toInstagramJobPayload(hotel.id, message),
        idempotencyKey: `${INSTAGRAM_INBOUND_JOB}:${message.mid}`,
        // Echoes run late and on their own key, so they never hold up the
        // guest's next message behind the delay.
        orderingKey: echo
          ? `echo:instagram:${hotel.id}:${message.userId}`
          : inboundOrderingKey(hotel.id, message.userId, 'instagram'),
        runAt: echo ? new Date(Date.now() + ECHO_DELAY_MS) : undefined,
      });
      queued += 1;
    }

    if (unroutable) {
      this.logger.warn(`${unroutable} Instagram message(s) had no matching hotel account id.`);
    }

    res.status(200).json({
      received: true,
      queued,
      duplicates,
      unroutable,
      ignored: parsed.ignored + ownEchoes,
    });
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
