import { Inject, Injectable } from '@nestjs/common';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import type { Hotel } from '../generated/prisma-mongo';
import type {
  ChannelAdapter,
  ChannelTarget,
  InteractiveLimits,
  OutboundInteractive,
} from '../channels/channel.types';
import type { OutboundRich, RichLimits } from '../channels/rich';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { PermanentJobError } from '../jobs/errors';
import { WhatsAppApiError, WHATSAPP_TRANSPORT, type WhatsAppTransport } from './transport';

/** Meta's limits for one interactive message. */
export const WHATSAPP_INTERACTIVE_LIMITS: InteractiveLimits = {
  bodyChars: 1_024,
  maxButtons: 3,
  buttonTitleChars: 20,
  maxRows: 10,
  rowTitleChars: 24,
  rowDescriptionChars: 72,
  listButtonChars: 20,
  ctaLabelChars: 20,
  buttonHeader: true,
};

/** Carousel, photo and document limits (raw interactive carousel). */
export const WHATSAPP_RICH_LIMITS: RichLimits = {
  maxCards: 10,
  minCards: 2,
  singleCard: true,
  cardTitleChars: 60,
  cardSubtitleChars: 120,
  cardButtonChars: 20,
  cardsHaveBody: true,
  cardBodyChars: 1_024,
  captionChars: 1_024,
  document: true,
  textChars: 4_096,
};

/** WhatsApp Cloud API as a channel of the shared messaging pipeline. */
@Injectable()
export class WhatsAppChannelAdapter implements ChannelAdapter {
  readonly channel = 'whatsapp' as const;
  readonly maxTextLength = 4_096;
  readonly maxReplyChars = null;
  readonly interactive = WHATSAPP_INTERACTIVE_LIMITS;
  /** Only when the transport can send catalogue messages. */
  readonly rich: RichLimits | null;

  constructor(
    @Inject(WHATSAPP_TRANSPORT) private readonly transport: WhatsAppTransport,
    private readonly secrets: HotelSecretService,
  ) {
    this.rich = transport.sendRich ? WHATSAPP_RICH_LIMITS : null;
  }

  async target(hotel: Hotel, to: string): Promise<ChannelTarget> {
    const accountId = hotel.channel.whatsappPhoneNumberId;
    if (!accountId) {
      throw new PermanentJobError('channel_not_configured', 'Hotel has no WhatsApp number id.');
    }
    const credentials = await this.secrets.whatsApp(hotel.id);
    if (!credentials) {
      throw new PermanentJobError('credentials_missing', 'No usable WhatsApp access token.');
    }
    return { accountId, token: credentials.token, to };
  }

  async sendText(target: ChannelTarget, body: string): Promise<string | null> {
    const result = await this.transport.sendText({
      phoneNumberId: target.accountId,
      token: target.token,
      to: target.to,
      body,
    });
    return result.providerMessageId;
  }

  async sendInteractive(
    target: ChannelTarget,
    message: OutboundInteractive,
  ): Promise<string | null> {
    const result = await this.transport.sendInteractive({
      phoneNumberId: target.accountId,
      token: target.token,
      to: target.to,
      message,
    });
    return result.providerMessageId;
  }

  async sendRich(target: ChannelTarget, message: OutboundRich): Promise<string | null> {
    if (!this.transport.sendRich)
      throw new Error('This WhatsApp transport cannot send rich messages.');
    if (message.kind === 'text' || message.kind === 'link' || message.kind === 'photoButton') {
      throw new Error(`${message.kind} is not a rich WhatsApp message.`);
    }
    const result = await this.transport.sendRich({
      phoneNumberId: target.accountId,
      token: target.token,
      to: target.to,
      message,
    });
    return result.providerMessageId;
  }

  showTyping(target: ChannelTarget, providerMessageId: string): Promise<void> {
    return this.transport.showTyping({
      phoneNumberId: target.accountId,
      token: target.token,
      waMessageId: providerMessageId,
    });
  }

  async downloadMedia(
    target: ChannelTarget,
    media: { mediaId: string | null; url: string | null },
  ): Promise<ImagePhoto | null> {
    if (!media.mediaId || !this.transport.downloadMedia) return null;
    return this.transport.downloadMedia({ mediaId: media.mediaId, token: target.token });
  }

  permanentReason(error: unknown): string | null {
    return error instanceof WhatsAppApiError && error.permanent
      ? `meta_${error.code ?? error.status}`
      : null;
  }
}
