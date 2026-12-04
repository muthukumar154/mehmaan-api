import { Inject, Injectable } from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import type { ChannelAdapter, ChannelProfile, ChannelTarget } from '../channels/channel.types';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { PermanentJobError } from '../jobs/errors';
import { InstagramApiError, INSTAGRAM_TRANSPORT, type InstagramTransport } from './transport';

/** Instagram Direct as a channel of the shared messaging pipeline. */
@Injectable()
export class InstagramChannelAdapter implements ChannelAdapter {
  readonly channel = 'instagram' as const;
  /** Instagram's per-message limit; longer replies go out in parts. */
  readonly maxTextLength = 1_000;
  /** Leaves headroom under the hard limit so most replies stay one message. */
  readonly maxReplyChars = 800;

  constructor(
    @Inject(INSTAGRAM_TRANSPORT) private readonly transport: InstagramTransport,
    private readonly secrets: HotelSecretService,
  ) {}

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

  async showTyping(target: ChannelTarget): Promise<void> {
    // Instagram has no per-message read receipt; seen + typing is per thread.
    await this.transport.senderAction(target, 'mark_seen');
    await this.transport.senderAction(target, 'typing_on');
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
