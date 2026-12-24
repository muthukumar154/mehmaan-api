import { Inject, Injectable } from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import type {
  ChannelAdapter,
  ChannelProfile,
  ChannelTarget,
  InteractiveLimits,
  OutboundInteractive,
} from '../channels/channel.types';
import { downloadPhoto } from '../channels/media-download';
import type { OutboundRich, RichLimits } from '../channels/rich';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { PermanentJobError } from '../jobs/errors';
import { InstagramApiError, INSTAGRAM_TRANSPORT, type InstagramTransport } from './transport';

/**
 * What Instagram Direct can render: up to 13 quick-reply chips (titles of 20
 * characters, no descriptions, no list) and a link button whose text is at
 * most 640 characters.
 */
export const INSTAGRAM_INTERACTIVE_LIMITS: InteractiveLimits = {
  bodyChars: 1_000,
  maxButtons: 13,
  buttonTitleChars: 20,
  maxRows: 13,
  rowTitleChars: 20,
  // Not shown on Instagram; kept sane because the planner still stores them.
  rowDescriptionChars: 72,
  listButtonChars: 20,
  ctaLabelChars: 20,
  ctaBodyChars: 640,
};

/**
 * Catalogue on Instagram: a generic template of up to 10 cards (title 80,
 * subtitle 80, one postback button), photos as image attachments without a
 * caption, and PDFs as a link button (Instagram cannot send files).
 */
export const INSTAGRAM_RICH_LIMITS: RichLimits = {
  maxCards: 10,
  minCards: 1,
  cardTitleChars: 80,
  cardSubtitleChars: 80,
  cardButtonChars: 20,
  cardsHaveBody: false,
  cardBodyChars: 0,
  captionChars: 0,
  document: false,
  textChars: 1_000,
};

/** Instagram Direct as a channel of the shared messaging pipeline. */
@Injectable()
export class InstagramChannelAdapter implements ChannelAdapter {
  readonly channel = 'instagram' as const;
  /** Instagram's per-message limit; longer replies go out in parts. */
  readonly maxTextLength = 1_000;
  /** Leaves headroom under the hard limit so most replies stay one message. */
  readonly maxReplyChars = 800;
  readonly interactive = INSTAGRAM_INTERACTIVE_LIMITS;
  /** Only when the transport can send catalogue messages. */
  readonly rich: RichLimits | null;

  constructor(
    @Inject(INSTAGRAM_TRANSPORT) private readonly transport: InstagramTransport,
    private readonly secrets: HotelSecretService,
  ) {
    this.rich = transport.sendRich ? INSTAGRAM_RICH_LIMITS : null;
  }

  async target(hotel: Hotel, to: string): Promise<ChannelTarget> {
    const accountId = hotel.channel.instagramAccountId;
    if (!accountId || !hotel.channel.instagramEnabled) {
      throw new PermanentJobError('channel_not_configured', 'Hotel has no Instagram account.');
    }
    const credentials = await this.secrets.instagram(hotel.id);
    if (!credentials) {
      throw new PermanentJobError('credentials_missing', 'No usable Instagram access token.');
    }
    return { accountId, token: credentials.token, to };
  }

  sendText(target: ChannelTarget, body: string): Promise<string | null> {
    return this.transport.sendText(target, body);
  }

  sendInteractive(target: ChannelTarget, message: OutboundInteractive): Promise<string | null> {
    return this.transport.sendInteractive(target, message);
  }

  async sendRich(target: ChannelTarget, message: OutboundRich): Promise<string | null> {
    if (!this.transport.sendRich)
      throw new Error('This Instagram transport cannot send rich messages.');
    if (message.kind !== 'cards' && message.kind !== 'image' && message.kind !== 'video') {
      throw new Error(`Instagram cannot send a ${message.kind} rich message.`);
    }
    return this.transport.sendRich(target, message);
  }

  async showTyping(target: ChannelTarget): Promise<void> {
    // Instagram has no per-message read receipt; seen + typing is per thread.
    await this.transport.senderAction(target, 'mark_seen');
    await this.transport.senderAction(target, 'typing_on');
  }

  /** Meta serves the photo from its CDN; the link needs no token. */
  async downloadMedia(
    _target: ChannelTarget,
    media: { mediaId: string | null; url: string | null },
  ): Promise<ImagePhoto | null> {
    return media.url ? downloadPhoto(media.url) : null;
  }

  profile(target: ChannelTarget): Promise<ChannelProfile | null> {
    return this.transport.profile(target);
  }

  permanentReason(error: unknown): string | null {
    return error instanceof InstagramApiError && error.permanent
      ? `instagram_${error.code ?? error.status}`
      : null;
  }
}
