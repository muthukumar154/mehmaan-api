import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Conversation, ConversationContact, Hotel } from '../generated/prisma-mongo';
import { StaffCorrectionService } from '../conversation/staff-correction.service';
import { ConversationTurnService } from '../conversation/turn.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { industryOf } from '../hotels/industry';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { LeadRepository } from '../prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import {
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../prisma/mongo/repositories/ops.repository';
import { PermanentJobError } from '../jobs/errors';
import { normalizeQuestion } from '../common/text.util';
import { isOptOut } from '../whatsapp/opt-out';
import { ChannelAdapterRegistry } from './adapter.registry';
import type { ChannelAdapter, InboundTurn } from './channel.types';
import { readStoredInteractive } from './interactive';
import { ChannelOutboundService } from './outbound.service';
import {
  describeBookingForm,
  formSlots,
  type BookingForm,
  type BookingFormData,
} from '../booking/booking-form';
import { BookingFormRecorder } from '../booking/booking-form.recorder';
import { BookingLinkService } from '../booking/booking-link.service';
import { BOOKING_FORM_CTA } from '../conversation/turn.service';
import { RealtimeService } from '../realtime/realtime.service';
import { ConfigService } from '../config/config.service';
import { isGreeting } from '../common/intents';
import { BOOK_A_ROOM, welcomeMessage } from './welcome';
import { LOOK_BACK_ROWS, looksAutomated } from './automated-sender';
import { ContentService } from '../content/content.service';
import { productChoiceText } from '../retail/product-choice';
import { realtyChoiceText } from '../realty/chat/replies';

/** One polite line for anything the bot cannot read. No retry, no guessing. */
const NON_TEXT_REPLY =
  'Sorry, I can only read text messages right now. Could you type your question?';

/** Sent with the booking-form button when the guest taps Book a room. */
export const BOOKING_FORM_PROMPT =
  'Tap below to share your stay details: dates, guests and contact info. It takes under a minute.';

const OPT_OUT_REPLY =
  'You will not receive any more messages from us. If you change your mind, just message us again.';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** How far back an echo is matched against our own recent sends by text. */
const ECHO_MATCH_WINDOW_MS = 5 * 60 * 1_000;

/**
 * Inbound channel message → guest turn → queued reply.
 *
 * Runs inside the job worker, after the webhook already acked Meta. Everything
 * here is retry-safe: the inbound message is stored once (unique provider id),
 * and the reply send is a separate idempotent job.
 */
@Injectable()
export class ChannelInboundService {
  private readonly logger = new Logger(ChannelInboundService.name);

  constructor(
    private readonly hotels: HotelRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly leads: LeadRepository,
    private readonly gaps: KnowledgeGapRepository,
    private readonly events: WebhookEventRepository,
    private readonly outbound: ChannelOutboundService,
    private readonly turns: ConversationTurnService,
    private readonly adapters: ChannelAdapterRegistry,
    @Optional() private readonly realtime?: RealtimeService,
    /** Builds the welcome media links; without it the welcome is text only. */
    @Optional() private readonly config?: ConfigService,
    /** The catalogue categories shown as welcome buttons. */
    @Optional() private readonly content?: ContentService,
    @Optional() private readonly bookingLinks?: BookingLinkService,
    @Optional() private readonly formRecorder?: BookingFormRecorder,
    @Optional() private readonly corrections?: StaffCorrectionService,
  ) {}

  async handle(turn: InboundTurn): Promise<void> {
    await this.process(turn);
    await this.events
      .markProcessedByEventId(turn.channel, turn.providerMessageId)
      .catch(() => undefined);
  }

  private async process(turn: InboundTurn): Promise<void> {
    const hotel = await this.hotels.findById(turn.hotelId);
    if (!hotel || hotel.status !== 'active') {
      throw new PermanentJobError('hotel_inactive', `Hotel ${turn.hotelId} is not active.`);
    }
    const adapter = this.adapters.get(turn.channel);

    // A redelivered webhook (or a retried job) must not answer twice. For an
    // echo, a known id means it is a copy of something this app sent.
    if (await this.messages.findByProviderMessageId(turn.providerMessageId)) return;

    if (turn.kind === 'echo') {
      await this.recordEcho(hotel, turn);
      return;
    }

    // A tapped option is resolved before anything is
    // stored, so the transcript shows what the guest actually meant and the
    // model receives ordinary text rather than a provider id.
    const enrichment = await this.enrich(turn);

    const receivedAt = parseDate(turn.receivedAt);
    const contact = contactOf(turn, hotel);
    const conversation = await this.conversations.ensure({
      hotelId: hotel.id,
      channel: turn.channel,
      channelUserId: turn.userId,
      contact,
    });
    // A message to a resolved chat starts a new session (fresh bot memory, welcome again).
    await this.conversations.startSessionIfResolved(conversation, receivedAt);

    // The 24h service window is anchored to the latest inbound message; every
    // free-form send (bot or staff) checks it before calling Meta.
    let mergedContact = mergeContact(conversation.contact, contact);
    if (!mergedContact.name && !mergedContact.username) {
      mergedContact = mergeContact(mergedContact, await this.lookupProfile(adapter, hotel, turn));
    }
    await this.conversations.update(conversation.id, {
      serviceWindowEndsAt: new Date(receivedAt.getTime() + SERVICE_WINDOW_MS),
      contact: mergedContact,
    });

    const inboundId = randomUUID().replace(/-/g, '');
    const type = turn.kind;

    await this.messages.create({
      id: inboundId,
      hotelId: hotel.id,
      conversationId: conversation.id,
      providerMessageId: turn.providerMessageId,
      direction: 'inbound',
      role: 'guest',
      type,
      text: turn.text,
      mediaId: turn.mediaId,
      payload: {
        rawType: turn.rawType,
        mediaType: turn.mediaType,
        ...(turn.sharedPostId ? { sharedPostId: turn.sharedPostId } : {}),
        ...(enrichment.choice ? { choice: enrichment.choice } : {}),
      },
      createdAt: receivedAt,
    });

    await this.conversations.appendTurn(conversation.id, {
      id: inboundId,
      direction: 'inbound',
      role: 'guest',
      type,
      text: turn.text,
      mediaId: turn.mediaId,
      createdAt: receivedAt,
    });

    await this.ensureLead(hotel.id, conversation, turn, mergedContact);
    this.publish('message.created', hotel.id, conversation.id);

    // A guest who opted out stays silent even if they message again: the next
    // real conversation must be started by them asking to be re-subscribed.
    if (conversation.status === 'opted_out') return;

    if (conversation.status === 'waiting_human' || conversation.botPaused) {
      // The bot is paused: the message is stored for staff and nothing is sent.
      return;
    }

    // Story mentions and story replies are kept for staff; a canned "text
    // only" answer to someone tagging the hotel would read as a bot glitch.
    // A shop's customers ask "Price?" by replying to a story, so that is answered.
    const shop = industryOf(hotel) === 'retail';
    const storyQuestion =
      shop && turn.kind === 'story' && turn.rawType === 'story_reply' && hasWords(turn.text);
    if (turn.kind === 'story' && !storyQuestion) return;
    const isText = turn.kind === 'text' || storyQuestion;
    // A shop can ask for the product's code when it gets a photo or a post.
    // Real estate reads photos too (a flat in an ad), and searches near a pin.
    const realty = industryOf(hotel) === 'realty';
    const attachment = (shop || realty) && turn.kind === 'media' && turn.mediaType !== 'sticker';
    const pinned = realty && Boolean(turn.location);

    const reply = { hotelId: hotel.id, conversationId: conversation.id, channel: turn.channel };

    if (isText && turn.text && isOptOut(turn.text)) {
      await this.conversations.update(conversation.id, { status: 'opted_out', botPaused: true });
      await this.outbound.queue({ ...reply, text: OPT_OUT_REPLY });
      return;
    }

    // Before anything is sent, or the welcome alone could keep a loop going.
    if (await this.isAutomated(conversation)) {
      await this.conversations.setHandoff(conversation.id, { reason: 'automatic_replies' });
      await this.conversations.setBotPaused(conversation.id, true);
      this.logger.warn(`Chat ${conversation.id} looks automated: paused for staff`);
      this.publish('conversation.updated', hotel.id, conversation.id);
      return;
    }

    // A new guest gets the hotel's welcome (text + photo/video/PDF + Book a room
    // and the catalogue buttons) first. It is queued before the reply, and sends
    // are ordered per conversation. A returning guest who only says hello gets
    // it again, so the buttons are always one "hi" away. When the guest only
    // said hello, the welcome is the whole answer.
    const firstContact = !conversation.messages?.length;
    const greeting = isText && Boolean(turn.text) && isGreeting(turn.text ?? '');
    const welcoming = firstContact || greeting;
    if (welcoming) void this.showTyping(adapter, hotel, turn);
    const welcomed = welcoming && (await this.sendWelcome(hotel, reply));
    if (welcomed && greeting) return;

    // "Book a room" opens the booking form straight away: no model call.
    if (
      industryOf(hotel) === 'hotel' &&
      enrichment.choice?.value === BOOK_A_ROOM.value &&
      (await this.offerBookingForm(reply))
    ) {
      return;
    }

    if (!attachment && !pinned && (!isText || !turn.text)) {
      await this.outbound.queue({ ...reply, text: NON_TEXT_REPLY });
      return;
    }

    await this.answer(
      hotel,
      adapter,
      conversation.id,
      turn,
      inboundId,
      null,
      welcoming,
      attachment,
    );
  }

  /** Downloads the customer's photo when asked; null when it cannot. Never throws. */
  private photoReader(adapter: ChannelAdapter, hotel: Hotel, turn: AnswerTurn) {
    if (turn.mediaType !== 'image' || !adapter.downloadMedia) return null;
    return async () => {
      try {
        const target = await adapter.target(hotel, turn.userId);
        return await adapter.downloadMedia!(target, {
          mediaId: turn.mediaId ?? null,
          url: turn.mediaUrl ?? null,
        });
      } catch (error) {
        this.logger.warn(`Photo not downloaded: ${(error as Error).message}`);
        return null;
      }
    };
  }

  /** Another bot on the other side. A failed look-up must not cost a reply. */
  private async isAutomated(conversation: Conversation): Promise<boolean> {
    try {
      const rows = await this.messages.listByConversation(conversation.id, {
        take: LOOK_BACK_ROWS,
      });
      // A chat staff turned back on, or resolved, starts counting afresh.
      const restarts = [conversation.handoff?.resumedAt, conversation.sessionStartedAt];
      const restarted = Math.max(...restarts.map((at) => at?.getTime() ?? 0));
      return looksAutomated(rows, new Date(), restarted);
    } catch (error) {
      this.logger.warn(`Automation check failed: ${(error as Error).message}`);
      return false;
    }
  }

  /**
   * The booking-form button, sent instead of a model reply when the guest taps
   * Book a room. Returns false (the model answers instead) when no link could
   * be made, so the tap is never left unanswered.
   */
  private async offerBookingForm(reply: {
    hotelId: string;
    conversationId: string;
    channel: InboundTurn['channel'];
  }): Promise<boolean> {
    const conversation = await this.conversations.findById(reply.conversationId);
    if (!this.bookingLinks || !conversation) return false;
    try {
      const url = await this.bookingLinks.create(conversation);
      await this.outbound.queue({
        ...reply,
        text: BOOKING_FORM_PROMPT,
        payload: {
          intent: 'booking_form',
          cta: { label: BOOKING_FORM_CTA, url },
          trustedLinks: [url],
        },
      });
      return true;
    } catch (error) {
      this.logger.warn(
        `Booking form link failed for ${conversation.id}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /**
   * A guest submitted the booking form from a WhatsApp or Instagram link.
   *
   * The submission is stored as the guest's message before anything else, so
   * it is never lost. `reply` then saves it on the enquiry and lead and queues
   * the bot's answer (or hands the chat to staff when no reply can be sent);
   * the page does not wait for it.
   *
   * Deliberately not routed through `process()`: a form is not a channel
   * message, so it must not move the 24-hour reply window.
   */
  async submitBookingForm(input: {
    conversationId: string;
    /** Unique per submission (link id + count); a retried request is a no-op. */
    submissionKey: string;
    form: BookingForm;
  }): Promise<{ reply: Promise<void> }> {
    const done = { reply: Promise.resolve() };
    const conversation = await this.conversations.findById(input.conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');
    const hotel = await this.hotels.findById(conversation.hotelId);
    if (!hotel || hotel.status !== 'active') throw new PermanentJobError('hotel_inactive');
    if (industryOf(hotel) !== 'hotel') throw new PermanentJobError('booking_not_supported');

    const providerMessageId = `form:${input.submissionKey}`;
    if (await this.messages.findByProviderMessageId(providerMessageId)) return done;
    await this.conversations.startSessionIfResolved(conversation);

    const text = describeBookingForm(input.form);
    const inboundId = randomUUID().replace(/-/g, '');
    const createdAt = new Date();
    await this.messages.create({
      id: inboundId,
      hotelId: hotel.id,
      conversationId: conversation.id,
      providerMessageId,
      direction: 'inbound',
      role: 'guest',
      type: 'form',
      text,
      payload: { rawType: 'booking_form', form: { ...input.form } },
      createdAt,
    });
    await this.conversations.appendTurn(conversation.id, {
      id: inboundId,
      direction: 'inbound',
      role: 'guest',
      type: 'form',
      text,
      createdAt,
    });
    this.publish('message.created', hotel.id, conversation.id);

    // The rest (enquiry, lead, the bot's answer) is many database round trips
    // and a model call: it runs after the page has its answer.
    return { reply: this.followUpBookingForm(hotel, conversation, input.form, text, inboundId) };
  }

  private async followUpBookingForm(
    hotel: Hotel,
    conversation: Conversation,
    form: BookingForm,
    text: string,
    inboundId: string,
  ): Promise<void> {
    await this.formRecorder?.record(hotel, conversation, form);

    if (conversation.status === 'opted_out') return;
    if (conversation.status === 'waiting_human' || conversation.botPaused) return;

    // Past the 24-hour window the bot may not message the guest: staff follow up.
    const windowEndsAt = conversation.serviceWindowEndsAt;
    if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) {
      await this.conversations.setHandoff(conversation.id, {
        reason: 'booking_form_window_closed',
      });
      this.publish('conversation.updated', hotel.id, conversation.id);
      return;
    }

    const adapter = this.adapters.get(conversation.channel);
    // The form has no channel message of its own: "typing…" is shown against
    // the guest's last real message (usually the tap that opened the form).
    const lastMessageId = await this.messages
      .latestInboundProviderId(conversation.id, new Date(Date.now() - TYPING_LOOKBACK_MS))
      .catch(() => null);
    const turn: AnswerTurn = {
      text,
      channel: conversation.channel as InboundTurn['channel'],
      userId: conversation.channelUserId,
      providerMessageId: lastMessageId,
    };
    await this.answer(hotel, adapter, conversation.id, turn, inboundId, formSlots(form));
  }

  /** Never throws: a welcome that cannot be queued must not cost the guest their reply. */
  private async sendWelcome(
    hotel: Hotel,
    reply: { hotelId: string; conversationId: string; channel: InboundTurn['channel'] },
  ): Promise<boolean> {
    const categories = await this.content?.welcomeCategories(hotel.id).catch((error: Error) => {
      this.logger.warn(`Welcome categories failed for ${hotel.slug}: ${error.message}`);
      return [];
    });
    const welcome = welcomeMessage(
      hotel,
      this.config ? (fileId, name) => this.config!.mediaUrl(fileId, name) : null,
      categories ?? [],
    );
    if (!welcome) return false;
    try {
      await this.outbound.queue({ ...reply, text: welcome.text, payload: welcome.payload });
      return true;
    } catch (error) {
      this.logger.warn(`Welcome not queued for ${hotel.slug}: ${(error as Error).message}`);
      return false;
    }
  }

  private async answer(
    hotel: Hotel,
    adapter: ChannelAdapter,
    conversationId: string,
    turn: AnswerTurn,
    inboundId: string,
    bookingForm: BookingFormData | null,
    /** The welcome step already showed "typing…" for this message. */
    typingShown = false,
    /** Shops: a photo, post or voice message, which the assistant cannot open. */
    attachment = false,
  ): Promise<void> {
    // `conversation` is re-read by the turn service, so a staff pause that
    // happened while this job was queued is honoured inside `run` too.
    const conversation = await this.conversations.findById(conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');
    if (conversation.status === 'waiting_human' || conversation.botPaused) return;

    // Not awaited: the guest sees "typing…" while the model works, and a
    // failure here must never delay or block the actual reply.
    if (!typingShown) void this.showTyping(adapter, hotel, turn);

    const result = await this.turns.run({
      hotel,
      conversation,
      text: turn.text ?? '',
      inboundMessageId: inboundId,
      locale: hotel.persona.defaultLocale,
      maxReplyChars: adapter.maxReplyChars,
      supportsInteractive:
        Boolean(adapter.interactive) && typeof adapter.sendInteractive === 'function',
      bookingForm,
      attachment,
      photo: attachment ? this.photoReader(adapter, hotel, turn) : null,
      sharedPostId: turn.sharedPostId ?? null,
      location: turn.location ?? null,
    });

    if (result.outboundMessageId) {
      await this.outbound.enqueue({
        hotelId: hotel.id,
        messageId: result.outboundMessageId,
        conversationId: conversation.id,
        channel: turn.channel,
      });
    }

    if (result.knowledgeGapWorthy) {
      try {
        const normalized = normalizeQuestion(turn.text ?? '');
        await this.gaps.record({
          hotelId: hotel.id,
          question: turn.text ?? '',
          normalized,
          hash: createHash('sha256').update(normalized).digest('hex'),
          conversationId,
        });
      } catch (error) {
        // A gap is an analytics signal; never fail a guest reply for it.
        this.logger.warn(`Knowledge gap record failed: ${(error as Error).message}`);
      }
    }

    const leadId = conversation.leadId;
    if (leadId) {
      await this.leads.touch(leadId, { intent: result.intent }).catch((error: Error) => {
        this.logger.warn(`Lead touch failed: ${error.message}`);
      });
    }
  }

  /**
   * A message the business sent from outside this app, typically staff typing
   * in the Instagram app. It is stored as a staff turn and takes the
   * conversation over exactly like a reply from the inbox would, so the bot
   * never talks over a person.
   *
   * Copies of our own sends are filtered before this point by provider id; the
   * text match below covers an echo that beat the send job's bookkeeping.
   */
  private async recordEcho(hotel: Hotel, turn: InboundTurn): Promise<void> {
    const conversation = await this.conversations.findByChannelIdentity(
      hotel.id,
      turn.channel,
      turn.userId,
    );
    // Staff starting a brand-new thread from the app: nothing to take over.
    if (!conversation) return;

    if (await this.isOwnRecentSend(conversation.id, turn)) return;

    const createdAt = parseDate(turn.receivedAt);
    const id = randomUUID().replace(/-/g, '');
    const type = turn.text ? 'text' : 'media';

    await this.messages.create({
      id,
      hotelId: hotel.id,
      conversationId: conversation.id,
      providerMessageId: turn.providerMessageId,
      direction: 'outbound',
      role: 'staff',
      type,
      text: turn.text,
      mediaId: turn.mediaId,
      payload: { source: `${turn.channel}_app`, rawType: turn.rawType },
      createdAt,
    });

    await this.conversations.appendTurn(conversation.id, {
      id,
      direction: 'outbound',
      role: 'staff',
      type,
      text: turn.text,
      mediaId: turn.mediaId,
      createdAt,
    });

    this.publish('message.created', hotel.id, conversation.id);
    void this.corrections?.record(conversation, id, turn.text);
    if (conversation.status === 'opted_out') return;
    await this.conversations.setBotPaused(conversation.id, true);
    await this.conversations.setHandoff(conversation.id, { reason: `staff_${turn.channel}_app` });
    if (conversation.ownerAttention) await this.conversations.clearOwnerAttention(conversation.id);
    this.publish('conversation.updated', hotel.id, conversation.id);
    this.logger.log(
      `Staff replied in the ${turn.channel} app; bot paused for conversation ${conversation.id}`,
    );
  }

  /**
   * Resolves a tapped option into text the model can read.
   * The raw tap is kept for the inbox; the resolved value is what the guest
   * would have typed, so history and retrieval behave normally.
   */
  private async enrich(turn: InboundTurn): Promise<{
    choice: { id: string; title: string; value: string; kind: string | null } | null;
  }> {
    if (!turn.choiceId) return { choice: null };

    // A product card's button says which product it belongs to.
    const product = productChoiceText(turn.choiceId) ?? realtyChoiceText(turn.choiceId);
    if (product) {
      const title = turn.text ?? product;
      turn.text = product;
      return { choice: { id: turn.choiceId, title, value: product, kind: 'cards' } };
    }

    // Resolve against the message that was actually tapped, never against the
    // model's latest proposal: an old message keeps its old meaning. Instagram
    // taps carry no reply-to id, but its chips only show on the latest message,
    // so the latest agent message that offered choices is the one tapped.
    const referenced =
      (turn.replyToProviderMessageId
        ? await this.messages.findByProviderMessageId(turn.replyToProviderMessageId)
        : null) ?? (await this.latestInteractiveReply(turn));
    const stored = readStoredInteractive(referenced?.payload ?? null);
    const option = stored.options.find((candidate) => candidate.id === turn.choiceId);
    if (option) turn.text = option.value;

    const value = option?.value ?? turn.text;
    if (!value) return { choice: null };

    return {
      choice: {
        id: turn.choiceId,
        title: option?.title ?? value,
        value,
        kind: stored.kind,
      },
    };
  }

  /** The newest agent message in this guest's conversation that offered choices. */
  private async latestInteractiveReply(turn: InboundTurn) {
    const conversation = await this.conversations.findByChannelIdentity(
      turn.hotelId,
      turn.channel,
      turn.userId,
    );
    if (!conversation) return null;
    const recent = await this.messages.listByConversation(conversation.id, { take: 10 });
    return (
      recent.find(
        (message) => message.role === 'agent' && readStoredInteractive(message.payload).kind,
      ) ?? null
    );
  }

  private publish(
    type: 'message.created' | 'conversation.updated',
    hotelId: string,
    conversationId: string,
  ): void {
    this.realtime?.publish({ type, hotelId, conversationId });
  }

  private async isOwnRecentSend(conversationId: string, turn: InboundTurn): Promise<boolean> {
    const text = turn.text?.trim();
    if (!text) return false;

    const recent = await this.messages.listRecentOutbound(
      conversationId,
      new Date(Date.now() - ECHO_MATCH_WINDOW_MS),
    );
    // A split reply echoes part by part, so a part is matched by containment.
    return recent.some((message) => message.text?.trim().includes(text));
  }

  private async lookupProfile(
    adapter: ChannelAdapter,
    hotel: Hotel,
    turn: InboundTurn,
  ): Promise<Partial<ConversationContact>> {
    if (!adapter.profile) return {};
    try {
      const target = await adapter.target(hotel, turn.userId);
      const profile = await adapter.profile(target);
      return profile ? { name: profile.name, username: profile.username } : {};
    } catch (error) {
      this.logger.warn(`Profile lookup failed: ${(error as Error).message}`);
      return {};
    }
  }

  private async showTyping(
    adapter: ChannelAdapter,
    hotel: Hotel,
    turn: Pick<AnswerTurn, 'userId' | 'providerMessageId'>,
  ) {
    // No channel message to mark as read (e.g. a form with no earlier message).
    if (!turn.providerMessageId) return;
    try {
      const target = await adapter.target(hotel, turn.userId);
      await adapter.showTyping(target, turn.providerMessageId);
    } catch (error) {
      this.logger.warn(`Typing indicator skipped: ${(error as Error).message}`);
    }
  }

  /**
   * First inbound message creates the lead. It is deliberately separate from
   * the reply path: a lead-write failure must not block answering the guest.
   */
  private async ensureLead(
    hotelId: string,
    conversation: Conversation,
    turn: InboundTurn,
    contact: ConversationContact,
  ): Promise<void> {
    if (conversation.leadId) return;

    try {
      const existing = await this.leads.findByConversation(conversation.id);
      const lead =
        existing ??
        (await this.leads.create({
          hotelId,
          conversationId: conversation.id,
          phone: turn.phone,
          name: contact.name ?? null,
          username: contact.username ?? null,
          source: turn.channel,
          status: 'new',
        }));

      await this.conversations.update(conversation.id, { leadId: lead.id });
      // The turn service re-reads the conversation; keep the local copy honest.
      conversation.leadId = lead.id;
    } catch (error) {
      this.logger.warn(
        `Lead creation failed for conversation ${conversation.id}: ${(error as Error).message}`,
      );
    }
  }
}

/** What `answer()` needs from a turn; a form submission has no provider message. */
/** How far back a booking form's typing indicator looks for the guest's message. */
const TYPING_LOOKBACK_MS = 24 * 60 * 60 * 1000;

type AnswerTurn = Pick<InboundTurn, 'text' | 'channel' | 'userId' | 'sharedPostId'> &
  Partial<Pick<InboundTurn, 'mediaType' | 'mediaId' | 'mediaUrl' | 'location'>> & {
    providerMessageId: string | null;
  };

/** False for a lone emoji or sticker-like reply, which asks nothing. */
function hasWords(text: string | null): boolean {
  return /[\p{L}\p{N}?]/u.test(text ?? '');
}

function contactOf(turn: InboundTurn, hotel: Hotel): ConversationContact {
  return {
    phone: turn.phone,
    name: turn.contactName,
    username: turn.username,
    locale: hotel.persona.defaultLocale,
  };
}

function parseDate(value: string): Date {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function mergeContact(
  current: ConversationContact,
  next: Partial<ConversationContact>,
): ConversationContact {
  return {
    phone: current.phone ?? next.phone ?? null,
    name: next.name ?? current.name ?? null,
    username: next.username ?? current.username ?? null,
    locale: current.locale ?? next.locale ?? null,
  };
}
