import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Conversation, ConversationContact, Hotel, Prisma } from '../generated/prisma-mongo';
import { ConversationTurnService } from '../conversation/turn.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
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
import { describeFlowBooking, normalizeFlowResponse, type FlowBooking } from '../booking/flow';
import { RealtimeService } from '../realtime/realtime.service';

/** One polite line for anything the bot cannot read. No retry, no guessing. */
const NON_TEXT_REPLY =
  'Sorry, I can only read text messages right now. Could you type your question?';

const FLOW_UNREADABLE_REPLY =
  'Sorry, I could not read the form. Could you type your stay details instead?';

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

    // A tapped option or a completed Flow is resolved before anything is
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
        ...(enrichment.choice ? { choice: enrichment.choice } : {}),
        ...(enrichment.flow ? { flow: enrichment.flow } : {}),
      } as Prisma.InputJsonValue,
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
    if (turn.kind === 'story') return;

    const reply = { hotelId: hotel.id, conversationId: conversation.id, channel: turn.channel };

    if (turn.kind === 'text' && turn.text && isOptOut(turn.text)) {
      await this.conversations.update(conversation.id, { status: 'opted_out', botPaused: true });
      await this.outbound.queue({ ...reply, text: OPT_OUT_REPLY });
      return;
    }

    // A Flow response is a normal guest turn once it has been summarised; its
    // slots are authoritative and passed to the turn alongside the model's.
    if (turn.kind === 'flow') {
      if (!turn.text) {
        await this.outbound.queue({ ...reply, text: FLOW_UNREADABLE_REPLY });
        return;
      }
      await this.answer(
        hotel,
        adapter,
        conversation.id,
        turn,
        inboundId,
        enrichment.flow?.booking ?? null,
      );
      return;
    }

    if (turn.kind !== 'text' || !turn.text) {
      await this.outbound.queue({ ...reply, text: NON_TEXT_REPLY });
      return;
    }

    await this.answer(hotel, adapter, conversation.id, turn, inboundId, null);
  }

  private async answer(
    hotel: Hotel,
    adapter: ChannelAdapter,
    conversationId: string,
    turn: InboundTurn,
    inboundId: string,
    flowBooking: FlowBooking | null,
  ): Promise<void> {
    // `conversation` is re-read by the turn service, so a staff pause that
    // happened while this job was queued is honoured inside `run` too.
    const conversation = await this.conversations.findById(conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');
    if (conversation.status === 'waiting_human' || conversation.botPaused) return;

    // Not awaited: the guest sees "typing…" while the model works, and a
    // failure here must never delay or block the actual reply.
    void this.showTyping(adapter, hotel, turn);

    const result = await this.turns.run({
      hotel,
      conversation,
      text: turn.text ?? '',
      inboundMessageId: inboundId,
      locale: hotel.persona.defaultLocale,
      maxReplyChars: adapter.maxReplyChars,
      supportsInteractive:
        Boolean(adapter.interactive) && typeof adapter.sendInteractive === 'function',
      flowBooking,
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
    if (conversation.status === 'opted_out') return;
    await this.conversations.setBotPaused(conversation.id, true);
    await this.conversations.setHandoff(conversation.id, { reason: `staff_${turn.channel}_app` });
    this.publish('conversation.updated', hotel.id, conversation.id);
    this.logger.log(
      `Staff replied in the ${turn.channel} app; bot paused for conversation ${conversation.id}`,
    );
  }

  /**
   * Resolves a tapped option or a completed Flow into text the model can read.
   * The raw tap is kept for the inbox; the resolved value is what the guest
   * would have typed, so history and retrieval behave normally.
   */
  private async enrich(turn: InboundTurn): Promise<{
    choice: { id: string; title: string; value: string; kind: string | null } | null;
    flow: { response: Record<string, unknown>; booking: FlowBooking | null } | null;
  }> {
    if (turn.kind === 'flow' && turn.flowResponse) {
      const booking = normalizeFlowResponse(turn.flowResponse);
      turn.text = describeFlowBooking(booking);
      return { choice: null, flow: { response: turn.flowResponse, booking } };
    }

    if (!turn.choiceId) return { choice: null, flow: null };

    // Resolve against the message that was actually tapped, never against the
    // model's latest proposal: an old message keeps its old meaning.
    const referenced = turn.replyToProviderMessageId
      ? await this.messages.findByProviderMessageId(turn.replyToProviderMessageId)
      : null;
    const stored = readStoredInteractive(referenced?.payload ?? null);
    const option = stored.options.find((candidate) => candidate.id === turn.choiceId);
    if (option) turn.text = option.value;

    const value = option?.value ?? turn.text;
    if (!value) return { choice: null, flow: null };

    return {
      choice: {
        id: turn.choiceId,
        title: option?.title ?? value,
        value,
        kind: stored.kind,
      },
      flow: null,
    };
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

  private async showTyping(adapter: ChannelAdapter, hotel: Hotel, turn: InboundTurn) {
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
