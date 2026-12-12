import { Injectable, Optional, Logger } from '@nestjs/common';
import type { Hotel, Message } from '../generated/prisma-mongo';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { PermanentJobError, WindowClosedError } from '../jobs/errors';
import { ChannelAdapterRegistry } from './adapter.registry';
import type {
  ChannelAdapter,
  ChannelTarget,
  InteractiveHeader,
  OutboundInteractive,
} from './channel.types';
import {
  planRich,
  readContentPayload,
  textWithDocumentLink,
  type ContentPayload,
  type OutboundRich,
} from './rich';
import { planInteractive, readCandidates } from './interactive';
import { type SendJobPayload } from './jobs';
import { splitMessage } from './split';
import { RealtimeService } from '../realtime/realtime.service';

/**
 * Delivers one stored outbound message through its conversation's channel.
 *
 * The service window is checked here, not at the webhook: time passes between
 * the guest's message and the send, and Meta rejects free-form text outside
 * 24 hours. That rejection is permanent — retrying cannot reopen the window —
 * so it fails the job instead of burning five attempts.
 *
 * A body longer than the channel allows goes out as several parts. Each
 * delivered part is recorded before the next is sent, so a retry resumes at
 * the first undelivered part instead of repeating earlier ones.
 */
@Injectable()
export class ChannelSendService {
  private readonly logger = new Logger(ChannelSendService.name);

  constructor(
    private readonly messages: MessageRepository,
    private readonly conversations: ConversationRepository,
    private readonly hotels: HotelRepository,
    private readonly adapters: ChannelAdapterRegistry,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  async handle(payload: SendJobPayload): Promise<void> {
    try {
      await this.send(payload);
    } catch (error) {
      // A send that will never succeed must show as failed in the inbox,
      // otherwise staff believe the guest got the reply.
      if (error instanceof PermanentJobError || error instanceof WindowClosedError) {
        await this.markFailed(payload, error);
      }
      throw error;
    }
  }

  private async markFailed(payload: SendJobPayload, error: Error): Promise<void> {
    const message = await this.messages.findById(payload.messageId).catch(() => null);
    if (!message) return;
    await this.messages.mergeDelivery(message.id, {
      status: 'failed',
      at: new Date().toISOString(),
      errorCode: error instanceof PermanentJobError ? error.reason : 'window_closed',
      errorTitle: failureTitle(error),
    });
    this.realtime?.publish({
      type: 'message.updated',
      hotelId: message.hotelId,
      conversationId: message.conversationId,
    });
  }

  private async send(payload: SendJobPayload): Promise<void> {
    const message = await this.messages.findById(payload.messageId);
    if (!message) throw new PermanentJobError('message_missing');

    // A retried job must not send the same text twice.
    if (message.providerMessageId) return;

    const conversation = await this.conversations.findById(message.conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');

    const windowEndsAt = conversation.serviceWindowEndsAt;
    if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) throw new WindowClosedError();

    const hotel = await this.hotels.findById(payload.hotelId);
    if (!hotel) throw new PermanentJobError('hotel_missing');

    const adapter = this.adapters.get(conversation.channel);
    const target = await adapter.target(hotel, conversation.channelUserId);

    const reply = message.text?.trim();
    if (!reply) throw new PermanentJobError('empty_message');

    // Catalogue answers first: cards, a photo, a menu PDF. Any of these the
    // channel cannot show falls through to the interactive/text path below.
    const content = readContentPayload(message.payload);

    // The welcome: its photo/video/PDF and its buttons (Book a room + the
    // catalogue categories) together.
    if (
      isWelcomeWithOptions(message.payload) &&
      (await this.sendWelcome(adapter, hotel, conversation.id, message, target, reply, content))
    ) {
      return;
    }

    if (
      content &&
      (await this.sendRich(adapter, hotel, conversation.id, message, target, reply, content))
    ) {
      return;
    }
    // Without the PDF message, its link goes in the text instead.
    const body = textWithDocumentLink(reply, content);

    // Interactive first: a planned message carries the same text in its body,
    // so it is still a complete answer if the channel rejects it.
    if (await this.sendInteractive(adapter, hotel, conversation.id, message.id, target, body)) {
      return;
    }

    // Without a link button, a server-made link (the booking page) goes in the text.
    const links = trustedLinks(message.payload).filter((link) => !body.includes(link));
    const parts = splitMessage(
      links.length ? body + '\n\n' + links.join('\n') : body,
      adapter.maxTextLength,
    );
    const alreadySent = parts.length > 1 ? (message.providerMessageIds ?? []).length : 0;

    try {
      let lastId: string | null = null;
      for (let index = alreadySent; index < parts.length; index += 1) {
        lastId = await adapter.sendText(target, parts[index]);
        if (parts.length > 1) await this.messages.recordPartSent(message.id, lastId);
      }

      // For a split send the first part's id is the one Meta's callbacks and
      // echoes quote first; every id is also in providerMessageIds.
      const primaryId =
        parts.length > 1
          ? ((await this.messages.findById(message.id))?.providerMessageIds?.[0] ?? lastId)
          : lastId;
      await this.messages.markSent(message.id, primaryId);
      this.realtime?.publish({
        type: 'message.updated',
        hotelId: hotel.id,
        conversationId: conversation.id,
      });

      this.logger.log(
        `Sent ${conversation.channel} message ${message.id} to ${mask(conversation.channelUserId)}` +
          `${parts.length > 1 ? ` in ${parts.length} parts` : ''} (${primaryId ?? 'no id'})`,
      );
    } catch (error) {
      const reason = adapter.permanentReason(error);
      if (reason) throw new PermanentJobError(reason, (error as Error).message);
      throw error;
    }
  }

  /**
   * Sends a catalogue answer as rich messages. Returns false, with nothing
   * sent, when the channel cannot show it or rejects the first message; the
   * caller then sends the same answer as interactive/text.
   *
   * Each delivered message is recorded before the next, so a retried job
   * resumes instead of repeating photos. A later message that is rejected is
   * skipped: the guest already has the answer.
   */
  private async sendRich(
    adapter: ChannelAdapter,
    hotel: Hotel,
    conversationId: string,
    message: Message,
    target: ChannelTarget,
    reply: string,
    content: ContentPayload,
  ): Promise<boolean> {
    if (!adapter.rich || !adapter.sendRich) return false;
    const plan = planRich(content, reply, adapter.rich);
    if (!plan) return false;

    const alreadySent = (message.providerMessageIds ?? []).length;
    let firstId: string | null = message.providerMessageIds?.[0] ?? null;

    for (let index = alreadySent; index < plan.messages.length; index += 1) {
      const part = plan.messages[index];
      try {
        const id = await this.deliverRich(adapter, target, part);
        firstId ??= id;
        await this.messages.recordPartSent(message.id, id);
      } catch (error) {
        const reason = adapter.permanentReason(error);
        if (!reason || reason === 'meta_131047') {
          if (reason) throw new PermanentJobError(reason, (error as Error).message);
          throw error;
        }
        // The cards are the answer: without them, send the full reply instead
        // (an intro line already delivered is harmless). Same for a first part.
        if (index === 0 || part.kind === 'cards') {
          this.logger.warn(
            `Rich ${part.kind} rejected (${reason}); falling back for ${message.id}`,
          );
          // The fallback counts its own parts from zero.
          if (index > 0) await this.messages.resetParts(message.id);
          return false;
        }
        this.logger.warn(
          `Rich ${part.kind} part ${index + 1} skipped (${reason}) for ${message.id}`,
        );
      }
    }

    await this.messages.markSent(message.id, firstId, plan.stored);
    this.realtime?.publish({ type: 'message.updated', hotelId: hotel.id, conversationId });
    this.logger.log(
      `Sent ${content.kind} content ${message.id} to ${mask(target.to)} in ${plan.messages.length} message(s)`,
    );
    return true;
  }

  private async deliverRich(
    adapter: ChannelAdapter,
    target: ChannelTarget,
    part: OutboundRich,
  ): Promise<string | null> {
    if (part.kind === 'text') {
      // A rich answer's text fits one message on every channel with cards.
      return adapter.sendText(target, part.body.slice(0, adapter.maxTextLength));
    }
    if (part.kind === 'photoButton') {
      if (!adapter.sendInteractive) throw new Error('photo button needs interactive messages');
      return adapter.sendInteractive(target, {
        kind: 'buttons',
        body: part.body,
        options: [{ id: part.button.id, title: part.button.title, value: part.button.title }],
        header: { kind: 'image', url: part.imageUrl },
      });
    }
    if (part.kind === 'link') {
      if (adapter.sendInteractive && adapter.interactive) {
        return adapter.sendInteractive(target, {
          kind: 'cta_url',
          body: part.body,
          cta: { label: part.label, url: part.url },
        });
      }
      return adapter.sendText(target, `${part.body}: ${part.url}`);
    }
    return (adapter.sendRich as NonNullable<ChannelAdapter['sendRich']>)(target, part);
  }

  /**
   * Tries the model's proposed choices. Returns true when an interactive
   * message was delivered, false when the caller should send plain text.
   *
   * A permanent rejection (an invalid row, an unreachable link) is
   * not the guest's problem: the text still answers them. A closed window is
   * different �?" text would fail too, so it is surfaced as permanent.
   */
  /**
   * The welcome with its buttons. On WhatsApp, up to three buttons sit under
   * the photo/video/PDF in one message; otherwise the media goes first and the
   * welcome text carries the buttons (or a list). Returns false, with nothing
   * sent, when the channel cannot show choices: the caller sends media + text.
   *
   * Each part is recorded before the next, so a retried job does not repeat
   * the media. A rejected header or media is skipped; rejected buttons become
   * the text with the choices listed.
   */
  private async sendWelcome(
    adapter: ChannelAdapter,
    hotel: Hotel,
    conversationId: string,
    message: Message,
    target: ChannelTarget,
    reply: string,
    content: ContentPayload | null,
  ): Promise<boolean> {
    if (!adapter.interactive || !adapter.sendInteractive) return false;
    const media = welcomeMedia(content, adapter);
    const body = media.link ? `${reply}\n\n${media.link}` : reply;
    const plan = planInteractive({
      body,
      options: readCandidates(message.payload).options,
      cta: null,
      limits: adapter.interactive,
      allowedUrls: [],
    });
    if (!plan || (plan.kind !== 'buttons' && plan.kind !== 'list')) return false;

    const sent = message.providerMessageIds ?? [];
    const done = async (
      primaryId: string | null,
      stored: OutboundInteractive | null,
      how: string,
    ) => {
      await this.messages.markSent(message.id, primaryId, stored);
      this.realtime?.publish({ type: 'message.updated', hotelId: hotel.id, conversationId });
      this.logger.log(`Sent welcome ${message.id} to ${mask(target.to)} as ${how}`);
    };
    // A closed window or an outage is retried / surfaced; anything else Meta
    // refuses (a bad header, an unreachable file) only changes the shape.
    const refused = (error: unknown): string => {
      const reason = adapter.permanentReason(error);
      if (!reason) throw error;
      if (reason === 'meta_131047') throw new PermanentJobError(reason, (error as Error).message);
      return reason;
    };

    if (
      !sent.length &&
      plan.kind === 'buttons' &&
      media.header &&
      adapter.interactive.buttonHeader
    ) {
      try {
        const id = await adapter.sendInteractive(target, { ...plan, header: media.header });
        await done(id, plan, `buttons under its ${media.header.kind}`);
        return true;
      } catch (error) {
        this.logger.warn(`Welcome header rejected (${refused(error)}); sending it separately`);
      }
    }

    let firstId: string | null = sent[0] ?? null;
    if (media.rich && !sent.length) {
      try {
        firstId = await this.deliverRich(adapter, target, media.rich);
        await this.messages.recordPartSent(message.id, firstId);
      } catch (error) {
        this.logger.warn(
          `Welcome ${media.rich.kind} skipped (${refused(error)}) for ${message.id}`,
        );
      }
    }

    try {
      const id = await adapter.sendInteractive(target, plan);
      await done(firstId ?? id, plan, media.rich ? `${media.rich.kind} + ${plan.kind}` : plan.kind);
    } catch (error) {
      this.logger.warn(`Welcome ${plan.kind} rejected (${refused(error)}); sending text`);
      const choices = plan.options.map((option) => `• ${option.title}`).join('\n');
      const id = await adapter.sendText(
        target,
        `${body}\n\n${choices}`.slice(0, adapter.maxTextLength),
      );
      await done(firstId ?? id, null, 'text');
    }
    return true;
  }

  private async sendInteractive(
    adapter: ChannelAdapter,
    hotel: Hotel,
    conversationId: string,
    messageId: string,
    target: ChannelTarget,
    body: string,
  ): Promise<boolean> {
    if (!adapter.interactive || !adapter.sendInteractive) return false;

    const payload = (await this.messages.findById(messageId))?.payload;
    const candidates = readCandidates(payload);
    const plan = planInteractive({
      body,
      ...candidates,
      limits: adapter.interactive,
      allowedUrls: [...hotelLinks(hotel), ...trustedLinks(payload)],
    });
    if (!plan) return false;

    try {
      const providerMessageId = await adapter.sendInteractive(target, plan);
      await this.messages.markSent(messageId, providerMessageId, plan);
      this.realtime?.publish({
        type: 'message.updated',
        hotelId: hotel.id,
        conversationId,
      });
      this.logger.log(
        `Sent ${plan.kind} message ${messageId} to ${mask(target.to)} (${providerMessageId ?? 'no id'})`,
      );
      return true;
    } catch (error) {
      const reason = adapter.permanentReason(error);
      if (!reason || reason === 'meta_131047') {
        if (reason) throw new PermanentJobError(reason, (error as Error).message);
        throw error;
      }
      this.logger.warn(
        `Interactive ${plan.kind} rejected (${reason}); falling back to text for ${messageId}`,
      );
      return false;
    }
  }
}

/** The hotel's own links: the only URLs a CTA button may open. */
function hotelLinks(hotel: Hotel): string[] {
  return [hotel.contact?.website, hotel.address?.mapsUrl]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
}

function failureTitle(error: Error): string {
  if (error instanceof WindowClosedError) return 'Not sent: the 24-hour reply window closed.';
  if (
    error instanceof PermanentJobError &&
    (error.reason === 'credentials_missing' || error.reason === 'channel_not_configured')
  ) {
    return 'Not sent: this channel is not connected for the hotel.';
  }
  return 'Not sent: the channel rejected the message.';
}

/** Guest ids are personal data; logs keep only the last four characters. */
function mask(value: string): string {
  return value.length <= 4 ? value : `***${value.slice(-4)}`;
}

/**
 * Links the server itself put on a reply (e.g. the booking page from the
 * provider's quote). Written by turn code only, never from model output.
 */
function trustedLinks(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const links = (payload as { trustedLinks?: unknown }).trustedLinks;
  return Array.isArray(links)
    ? links.filter(
        (link): link is string => typeof link === 'string' && link.startsWith('https://'),
      )
    : [];
}

function isWelcomeWithOptions(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { intent?: unknown }).intent === 'welcome' &&
    readCandidates(payload).options.length > 0
  );
}

/**
 * How the welcome's media travels on this channel: as a button header, as its
 * own message, or (when the channel cannot send the file) as a link in the text.
 */
function welcomeMedia(
  content: ContentPayload | null,
  adapter: ChannelAdapter,
): { header: InteractiveHeader | null; rich: OutboundRich | null; link: string | null } {
  const canSend = Boolean(adapter.rich) && typeof adapter.sendRich === 'function';
  if (content?.video) {
    const { url } = content.video;
    return canSend
      ? { header: { kind: 'video', url }, rich: { kind: 'video', url, caption: null }, link: null }
      : { header: null, rich: null, link: `Video: ${url}` };
  }
  const image = content?.images[0];
  if (image) {
    return canSend
      ? {
          header: { kind: 'image', url: image.url },
          rich: { kind: 'image', url: image.url, caption: null },
          link: null,
        }
      : { header: null, rich: null, link: null };
  }
  const document = content?.document;
  if (document) {
    const header: InteractiveHeader = {
      kind: 'document',
      url: document.url,
      filename: document.filename,
    };
    return canSend && adapter.rich?.document
      ? {
          header,
          rich: { kind: 'document', url: document.url, filename: document.filename, caption: null },
          link: null,
        }
      : { header: null, rich: null, link: `${document.label}: ${document.url}` };
  }
  return { header: null, rich: null, link: null };
}
