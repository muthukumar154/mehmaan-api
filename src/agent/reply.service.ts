import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { industryOf } from '../hotels/industry';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { ConversationTurnService } from '../conversation/turn.service';
import { RealtimeService } from '../realtime/realtime.service';
import { readContentPayload, type ContentPayload } from '../channels/rich';
import { originalPhotoUrl } from '../booking/provider-photo.controller';
import {
  checkFormDates,
  describeBookingForm,
  formSlots,
  type BookingForm,
} from '../booking/booking-form';
import { todayIn } from '../booking/stay';
import { BookingFormRecorder } from '../booking/booking-form.recorder';

/**
 * Public web chat: one guest turn, end to end.
 *
 * Order matters: the inbound message is durable before any model call, so a
 * provider outage never loses a guest's message. `clientMessageId` makes the
 * whole turn idempotent — a client retry returns the reply already produced
 * instead of duplicating it or paying for a second completion.
 *
 * The agent itself lives in ConversationTurnService, shared with WhatsApp.
 */

export interface ChatInput {
  hotelSlug: string;
  message: string;
  sessionId?: string;
  locale?: 'en' | 'hi' | 'hinglish';
  clientMessageId?: string;
  /** The booking form, filled in inside the widget; replaces `message`. */
  form?: BookingForm;
}

export interface ChatResult {
  conversationId: string;
  sessionId: string;
  reply: string | null;
  awaitingStaff: boolean;
  replayed: boolean;
  intent: string;
  confidence: number;
  needsHuman: boolean;
  sources: Array<{ title: string; type: string }>;
  degraded: string[];
  provider: string;
  model: string;
  timings: { retrievalMs: number; modelMs: number; totalMs: number };
  /** Catalogue cards, photo or PDF for this reply (additive; null otherwise). */
  content: ContentPayload | null;
  /** Quick-reply buttons for this reply (e.g. Confirm / Edit). */
  options: Array<{ title: string; value: string }>;
  /** A link button the server made (e.g. Complete booking); null otherwise. */
  link: { label: string; url: string } | null;
}

const CHANNEL = 'web';

@Injectable()
export class ReplyService {
  constructor(
    private readonly hotels: HotelRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly turns: ConversationTurnService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly formRecorder?: BookingFormRecorder,
  ) {}

  private publishChange(hotelId: string, conversationId: string): void {
    this.realtime?.publish({ type: 'message.created', hotelId, conversationId });
  }

  async handle(input: ChatInput): Promise<ChatResult> {
    const started = performance.now();
    const hotel = await this.hotels.findBySlug(input.hotelSlug);
    if (!hotel || hotel.status !== 'active') throw new NotFoundException('Hotel not found.');
    if (input.form && industryOf(hotel) !== 'hotel') {
      throw new NotFoundException('This business does not take room bookings.');
    }
    const dateProblem = input.form ? checkFormDates(input.form, todayIn(hotel.timezone)) : null;
    if (dateProblem) throw new BadRequestException(dateProblem);

    const sessionId = input.sessionId ?? randomUUID().replace(/-/g, '');
    const locale = input.locale ?? hotel.persona.defaultLocale;

    const conversation = await this.conversations.ensure({
      hotelId: hotel.id,
      channel: CHANNEL,
      channelUserId: sessionId,
      contact: { locale },
    });
    // Staff resolved this chat: the guest's next message starts a new session.
    await this.conversations.startSessionIfResolved(conversation);

    const clientMessageId = input.clientMessageId;

    if (clientMessageId) {
      const previous = await this.messages.findByClientMessageId(
        conversation.id,
        clientMessageId,
        'agent',
      );
      if (previous?.text) {
        return this.replay(conversation.id, sessionId, previous, started);
      }
    }

    const form = input.form ?? null;
    const text = form ? describeBookingForm(form) : input.message;
    const inbound = await this.persistInbound({
      hotelId: hotel.id,
      conversationId: conversation.id,
      text,
      clientMessageId,
      form,
    });

    this.publishChange(hotel.id, conversation.id);

    // Saved for staff before the bot answers, so a paused chat still has it.
    if (form && inbound.created) await this.formRecorder?.record(hotel, conversation, form);

    if (conversation.botPaused || conversation.status === 'waiting_human') {
      return {
        conversationId: conversation.id,
        sessionId,
        reply: null,
        awaitingStaff: true,
        replayed: false,
        intent: conversation.context?.intent ?? 'other',
        confidence: 0,
        needsHuman: true,
        sources: [],
        degraded: [],
        provider: 'none',
        model: 'none',
        timings: this.timings(started, 0, 0),
        content: null,
        options: [],
        link: null,
      };
    }

    const turn = await this.turns.run({
      hotel,
      conversation,
      text,
      inboundMessageId: inbound.id,
      locale,
      clientMessageId,
      bookingForm: form ? formSlots(form) : null,
    });

    this.publishChange(hotel.id, conversation.id);

    return {
      conversationId: conversation.id,
      sessionId,
      reply: turn.reply,
      awaitingStaff: false,
      replayed: false,
      intent: turn.intent,
      confidence: turn.confidence,
      needsHuman: turn.needsHuman,
      sources: turn.sources,
      degraded: turn.degraded,
      provider: turn.provider,
      model: turn.model,
      timings: this.timings(started, turn.timings.retrievalMs, turn.timings.modelMs),
      content: forBrowser(turn.content),
      options: chatOptions(turn.decision?.options),
      link: turn.link,
    };
  }

  private async persistInbound(input: {
    hotelId: string;
    conversationId: string;
    text: string;
    clientMessageId?: string;
    form?: BookingForm | null;
  }): Promise<{ id: string; created: boolean }> {
    if (input.clientMessageId) {
      const existing = await this.messages.findByClientMessageId(
        input.conversationId,
        input.clientMessageId,
        'guest',
      );
      if (existing) return { id: existing.id, created: false };
    }
    const type = input.form ? 'form' : 'text';

    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();

    await this.messages.create({
      id,
      hotelId: input.hotelId,
      conversationId: input.conversationId,
      direction: 'inbound',
      role: 'guest',
      type,
      text: input.text,
      clientMessageId: input.clientMessageId,
      ...(input.form ? { payload: { rawType: 'booking_form', form: { ...input.form } } } : {}),
      createdAt,
    });

    await this.conversations.appendTurn(input.conversationId, {
      id,
      direction: 'inbound',
      role: 'guest',
      type,
      text: input.text,
      createdAt,
    });

    return { id, created: true };
  }

  private replay(
    conversationId: string,
    sessionId: string,
    previous: { text: string | null; payload: unknown },
    started: number,
  ): ChatResult {
    const payload = (previous.payload ?? {}) as Record<string, unknown>;
    return {
      conversationId,
      sessionId,
      reply: previous.text,
      awaitingStaff: false,
      replayed: true,
      intent: typeof payload.intent === 'string' ? payload.intent : 'other',
      confidence: typeof payload.confidence === 'number' ? payload.confidence : 0,
      needsHuman: payload.needsHuman === true,
      sources: Array.isArray(payload.sources)
        ? (payload.sources as Array<{ title: string; type: string }>)
        : [],
      degraded: Array.isArray(payload.degraded) ? (payload.degraded as string[]) : [],
      provider: typeof payload.provider === 'string' ? payload.provider : 'unknown',
      model: typeof payload.model === 'string' ? payload.model : 'unknown',
      timings: this.timings(started, 0, 0),
      content: forBrowser(readContentPayload(payload)),
      options: chatOptions(payload.options),
      link: replayLink(payload),
    };
  }

  private timings(started: number, retrievalMs: number, modelMs: number): ChatResult['timings'] {
    return {
      retrievalMs,
      modelMs,
      totalMs: Math.round(performance.now() - started),
    };
  }
}

/** Buttons as the widget shows them; cards already carry their own buttons. */
function chatOptions(raw: unknown): Array<{ title: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((option: unknown) => {
      if (!option || typeof option !== 'object') return [];
      const { title, value } = option as { title?: unknown; value?: unknown };
      if (typeof title !== 'string' || !title.trim()) return [];
      return [
        {
          title: title.trim(),
          value: typeof value === 'string' && value.trim() ? value.trim() : title.trim(),
        },
      ];
    })
    .slice(0, 10);
}

/** On replay, only a server-made link (listed in trustedLinks) is shown. */
function replayLink(payload: Record<string, unknown>): { label: string; url: string } | null {
  const cta = payload.cta as { label?: unknown; url?: unknown } | null | undefined;
  const trusted = Array.isArray(payload.trustedLinks) ? payload.trustedLinks : [];
  return cta &&
    typeof cta.label === 'string' &&
    typeof cta.url === 'string' &&
    trusted.includes(cta.url)
    ? { label: cta.label, url: cta.url }
    : null;
}

/** Room photos in the web widget load from the provider directly (see originalPhotoUrl). */
function forBrowser(content: ContentPayload | null): ContentPayload | null {
  if (!content || content.kind !== 'rooms') return content;
  return {
    ...content,
    cards: content.cards.map((card) =>
      card.imageUrl ? { ...card, imageUrl: originalPhotoUrl(card.imageUrl) } : card,
    ),
  };
}
