import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { ConversationContact, Hotel } from '../generated/prisma-mongo';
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
import { type InboundJobPayload } from './jobs';
import { isOptOut } from './opt-out';
import { WhatsAppOutboundService } from './outbound.service';

/** One polite line for anything the bot cannot read. No retry, no guessing. */
const NON_TEXT_REPLY =
  'Sorry, I can only read text messages right now. Could you type your question?';

const OPT_OUT_REPLY =
  'You will not receive any more messages from us. If you change your mind, just message us again.';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1_000;

/**
 * Inbound WhatsApp message → guest turn → queued reply.
 *
 * Runs inside the job worker, after the webhook already acked Meta. Everything
 * here is retry-safe: the inbound message is stored once (unique WhatsApp id),
 * and the reply send is a separate idempotent job.
 */
@Injectable()
export class WhatsAppInboundService {
  private readonly logger = new Logger(WhatsAppInboundService.name);

  constructor(
    private readonly hotels: HotelRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly leads: LeadRepository,
    private readonly gaps: KnowledgeGapRepository,
    private readonly events: WebhookEventRepository,
    private readonly outbound: WhatsAppOutboundService,
    private readonly turns: ConversationTurnService,
  ) {}

  async handle(payload: InboundJobPayload): Promise<void> {
    await this.process(payload);
    await this.events
      .markProcessedByEventId('whatsapp', payload.waMessageId)
      .catch(() => undefined);
  }

  private async process(payload: InboundJobPayload): Promise<void> {
    const hotel = await this.hotels.findById(payload.hotelId);
    if (!hotel || hotel.status !== 'active') {
      throw new PermanentJobError('hotel_inactive', `Hotel ${payload.hotelId} is not active.`);
    }

    // A redelivered webhook (or a retried job) must not answer twice.
    if (await this.messages.findByWaMessageId(payload.waMessageId)) return;

    const receivedAt = parseDate(payload.receivedAt);
    const conversation = await this.conversations.ensure({
      hotelId: hotel.id,
      channel: 'whatsapp',
      channelUserId: payload.waId,
      contact: {
        phone: payload.waId,
        name: payload.contactName,
        locale: hotel.persona.defaultLocale,
      },
    });

    // The 24h service window is anchored to the latest inbound message; every
    // free-form send (bot or staff) checks it before calling Meta.
    await this.conversations.update(conversation.id, {
      serviceWindowEndsAt: new Date(receivedAt.getTime() + SERVICE_WINDOW_MS),
      contact: mergeContact(conversation.contact, {
        phone: payload.waId,
        name: payload.contactName,
        locale: hotel.persona.defaultLocale,
      }),
    });

    const inboundId = randomUUID().replace(/-/g, '');
    const type =
      payload.kind === 'text' ? 'text' : payload.kind === 'media' ? 'media' : 'unsupported';

    await this.messages.create({
      id: inboundId,
      hotelId: hotel.id,
      conversationId: conversation.id,
      waMessageId: payload.waMessageId,
      direction: 'inbound',
      role: 'guest',
      type,
      text: payload.text,
      mediaId: payload.mediaId,
      payload: { rawType: payload.rawType, mediaType: payload.mediaType },
      createdAt: receivedAt,
    });

    await this.conversations.appendTurn(conversation.id, {
      id: inboundId,
      direction: 'inbound',
      role: 'guest',
      type,
      text: payload.text,
      mediaId: payload.mediaId,
      createdAt: receivedAt,
    });

    await this.ensureLead(hotel.id, conversation.id, conversation.leadId, payload);

    // A guest who opted out stays silent even if they message again: the next
    // real conversation must be started by them asking to be re-subscribed.
    if (conversation.status === 'opted_out') return;

    if (conversation.status === 'waiting_human' || conversation.botPaused) {
      // The bot is paused: the message is stored for staff and nothing is sent.
      return;
    }

    if (payload.kind === 'text' && payload.text && isOptOut(payload.text)) {
      await this.conversations.update(conversation.id, { status: 'opted_out', botPaused: true });
      await this.outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        text: OPT_OUT_REPLY,
      });
      return;
    }

    if (payload.kind !== 'text' || !payload.text) {
      await this.outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        text: NON_TEXT_REPLY,
      });
      return;
    }

    await this.answer(hotel, conversation.id, payload, inboundId, conversation.leadId);
  }

  private async answer(
    hotel: Hotel,
    conversationId: string,
    payload: InboundJobPayload,
    inboundId: string,
    leadId: string | null,
  ): Promise<void> {
    // `conversation` is re-read by the turn service, so a staff pause that
    // happened while this job was queued is honoured inside `run` too.
    const conversation = await this.conversations.findById(conversationId);
    if (!conversation) throw new PermanentJobError('conversation_missing');
    if (conversation.status === 'waiting_human' || conversation.botPaused) return;

    const turn = await this.turns.run({
      hotel,
      conversation,
      text: payload.text ?? '',
      inboundMessageId: inboundId,
      locale: hotel.persona.defaultLocale,
    });

    if (turn.outboundMessageId) {
      await this.outbound.enqueue(hotel.id, turn.outboundMessageId, conversation.id);
    }

    if (turn.knowledgeGapWorthy) {
      try {
        const normalized = normalizeQuestion(payload.text ?? '');
        await this.gaps.record({
          hotelId: hotel.id,
          question: payload.text ?? '',
          normalized,
          hash: createHash('sha256').update(normalized).digest('hex'),
          conversationId,
        });
      } catch (error) {
        // A gap is an analytics signal; never fail a guest reply for it.
        this.logger.warn(`Knowledge gap record failed: ${(error as Error).message}`);
      }
    }

    if (leadId) {
      await this.leads.touch(leadId, { intent: turn.intent }).catch((error: Error) => {
        this.logger.warn(`Lead touch failed: ${error.message}`);
      });
    }
  }

  /**
   * First inbound message creates the lead. It is deliberately separate from
   * the reply path: a lead-write failure must not block answering the guest.
   */
  private async ensureLead(
    hotelId: string,
    conversationId: string,
    existingLeadId: string | null,
    payload: InboundJobPayload,
  ): Promise<void> {
    if (existingLeadId) return;

    try {
      const existing = await this.leads.findByConversation(conversationId);
      const lead =
        existing ??
        (await this.leads.create({
          hotelId,
          conversationId,
          phone: payload.waId,
          name: payload.contactName,
          source: 'whatsapp',
          status: 'new',
        }));

      await this.conversations.update(conversationId, { leadId: lead.id });
    } catch (error) {
      this.logger.warn(
        `Lead creation failed for conversation ${conversationId}: ${(error as Error).message}`,
      );
    }
  }
}

function parseDate(value: string): Date {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function mergeContact(
  current: ConversationContact,
  next: { phone: string; name: string | null; locale: string },
): ConversationContact {
  return {
    phone: current.phone ?? next.phone,
    name: next.name ?? current.name ?? null,
    locale: current.locale ?? next.locale,
  };
}
