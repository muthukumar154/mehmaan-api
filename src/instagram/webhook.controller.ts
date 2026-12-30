import { Controller, ForbiddenException, Get, Logger, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators';
import { inboundOrderingKey } from '../channels/jobs';
import { industryOf } from '../hotels/industry';
import { ConfigService } from '../config/config.service';
import { MetaAppService } from '../hotels/meta-app.service';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { WebhookEventRepository } from '../prisma/mongo/repositories/ops.repository';
import { verifyHandshakeToken } from '../whatsapp/signature';
import {
  ECHO_DELAY_MS,
  INSTAGRAM_COMMENT_JOB,
  INSTAGRAM_INBOUND_JOB,
  toInstagramJobPayload,
  type InstagramCommentJobPayload,
} from './jobs';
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
    private readonly metaApp: MetaAppService,
  ) {}

  // With or without the business slug: Meta keeps one URL per app, and events
  // are routed by the number or account they are for.
  @Get(['/', ':slug'])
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

  @Post(['/', ':slug'])
  @Public()
  async receive(
    @Req() request: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    // Read before it is verified: the account it is for decides which app's
    // secret must have signed it. Nothing is stored or queued until that passes.
    const parsed = parseInstagramWebhook(request.body);
    if (!parsed.messages.length && !parsed.comments.length) {
      res.status(200).json({ received: true, ignored: parsed.ignored });
      return;
    }

    const accounts = await this.metaApp.verifyWebhook({
      channel: 'instagram',
      rawBody: request.rawBody,
      signature: request.header('x-hub-signature-256') ?? undefined,
      accountIds: [
        ...parsed.messages.map((message) => message.accountId),
        ...parsed.comments.map((comment) => comment.accountId),
      ],
      findHotel: (id) => this.hotels.findByInstagramAccountId(id),
    });

    let queued = 0;
    let duplicates = 0;
    let unroutable = 0;
    let ownEchoes = 0;

    for (const message of parsed.messages) {
      const account = accounts.get(message.accountId);
      if (!account) continue;
      const { hotel, appId: ownAppId } = account;

      // An echo stamped with the sending app's id is a copy of a bot/inbox send.
      if (message.kind === 'echo' && ownAppId && message.appId === ownAppId) {
        ownEchoes += 1;
        continue;
      }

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

    // Comments: only shops answer them, by private DM (see CommentReplyService).
    for (const comment of parsed.comments) {
      const hotel = accounts.get(comment.accountId)?.hotel;
      if (!hotel || !hotel.channel.instagramEnabled || industryOf(hotel) !== 'retail') continue;
      const eventId = `comment:${comment.commentId}`;
      const { queue } = await this.events.recordOnce({
        provider: 'instagram',
        eventId,
        hotelId: hotel.id,
        payload: { kind: 'comment', mediaId: comment.mediaId, userId: comment.fromId },
      });
      if (!queue) {
        duplicates += 1;
        continue;
      }
      const payload: InstagramCommentJobPayload = {
        hotelId: hotel.id,
        accountId: comment.accountId,
        commentId: comment.commentId,
        mediaId: comment.mediaId,
        text: comment.text,
        fromId: comment.fromId,
        username: comment.username,
        receivedAt: comment.receivedAt.toISOString(),
      };
      await this.jobs.enqueue({
        type: INSTAGRAM_COMMENT_JOB,
        payload,
        idempotencyKey: `${INSTAGRAM_COMMENT_JOB}:${comment.commentId}`,
        orderingKey: `comment:instagram:${hotel.id}:${comment.fromId}`,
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
