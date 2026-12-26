import { Injectable, Logger, Optional } from '@nestjs/common';
import { ChannelOutboundService } from '../channels/outbound.service';
import { ConfigService } from '../config/config.service';
import type { Hotel } from '../generated/prisma-mongo';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { RetrievalService } from '../knowledge/retrieval.service';
import { MailService } from '../mail/mail.service';
import { CallLogRepository } from '../prisma/mongo/repositories/call-log.repository';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { RealtimeService } from '../realtime/realtime.service';
import { replyLanguage } from '../retail/language';
import { OrdersService, orderPolicyOf } from '../retail/orders/orders.service';
import { ProductSearchService } from '../retail/product-search';
import { ProductsService } from '../retail/products/products.service';
import type { InboundCall } from '../whatsapp/payload';
import { CallAudio } from './call-audio';
import { followUp } from './call-follow-up';
import { CallMedia } from './call-media';
import { CallSignalingClient } from './call-signaling.client';
import { LiveSession } from './live-session';
import { GREETING_PROMPT, voiceInstructions } from './voice-instructions';
import { runTool } from './voice-tools';

export interface TranscriptLine {
  who: 'caller' | 'assistant';
  text: string;
}

interface ActiveCall {
  hotel: Hotel;
  call: InboundCall;
  conversationId: string;
  media: CallMedia;
  audio: CallAudio;
  live: LiveSession;
  startedAt: Date;
  timer: NodeJS.Timeout;
  quiet: NodeJS.Timeout;
  transcript: TranscriptLine[];
  tools: string[];
  looked: string[];
  order: { id: string; code: string } | null;
  handOff: string | null;
  hangUp: () => Promise<void>;
}

/** The longest a call may last. */
const MAX_CALL_MS = 10 * 60_000;
/** Nobody has spoken for this long: say goodbye and hang up. */
export const SILENCE_MS = 30_000;
/** Time for the goodbye to be heard before hanging up. */
const GOODBYE_MS = 8_000;
const GOODBYE_PROMPT =
  'The caller has been silent for a while. Say one short goodbye in their language, and that they can call or message any time.';
/** A call opens WhatsApp's 24-hour window, as a message does (Meta's calling pricing page). */
const SERVICE_WINDOW_MS = 24 * 60 * 60_000;
/** Lines of the call quoted in the owner's email. */
const EMAIL_LINES = 8;

/** Adds a transcript piece to the last line when the same side is still talking. */
export function addLine(lines: TranscriptLine[], who: TranscriptLine['who'], text: string): void {
  const last = lines.at(-1);
  if (last?.who === who) last.text = `${last.text}${text}`;
  else lines.push({ who, text: text.trimStart() });
}

/** "2:41" */
export function callLength(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * WhatsApp voice calls the customer starts, answered by Gemini Live. The
 * caller's audio goes to Gemini; its voice comes back to the caller; product
 * and shop questions are answered from the shop's own data through tools.
 * After the call: the call log, an entry in the chat, the products as cards,
 * and the owner told when the caller needs them.
 */
@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private readonly calls = new Map<string, ActiveCall>();
  /** Calls being set up (not yet in `calls`), for the at-once limit. */
  private connecting = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly signaling: CallSignalingClient,
    private readonly secrets: HotelSecretService,
    private readonly products: ProductsService,
    private readonly retrieval: RetrievalService,
    private readonly orders: OrdersService,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly callLogs: CallLogRepository,
    private readonly outbound: ChannelOutboundService,
    @Optional() private readonly search?: ProductSearchService,
    @Optional() private readonly mail?: MailService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  /** Never throws: the webhook must still be acknowledged. */
  async handle(hotel: Hotel, call: InboundCall): Promise<void> {
    try {
      if (call.event === 'connect') await this.connect(hotel, call);
      else if (call.event === 'terminate') await this.ended(call);
      else this.logger.log(`Call ${call.callId}: event ${call.event} ignored`);
    } catch (error) {
      this.logger.error(`Call ${call.callId} (${call.event}) failed: ${(error as Error).message}`);
      if (call.event === 'connect' && !this.calls.has(call.callId)) {
        await this.notAnswered(hotel, call, 'failed', (error as Error).message);
      }
    }
  }

  private async connect(hotel: Hotel, call: InboundCall): Promise<void> {
    if (this.calls.has(call.callId)) return;
    // A call opens the 24-hour window, answered or not: the chat can reply after it.
    const conversation = await this.conversations.ensure({
      hotelId: hotel.id,
      channel: 'whatsapp',
      channelUserId: call.waId,
      contact: { phone: call.waId, ...(call.contactName ? { name: call.contactName } : {}) },
    });
    await this.conversations.update(conversation.id, {
      serviceWindowEndsAt: new Date(call.at.getTime() + SERVICE_WINDOW_MS),
    });

    const token = (await this.secrets.whatsApp(hotel.id))?.token;
    const apiKey = this.config.geminiApiKey;
    if (!token || !call.sdp || !apiKey) {
      const reason = !token
        ? 'no WhatsApp token'
        : !call.sdp
          ? 'no SDP offer'
          : 'no GEMINI_API_KEY';
      this.logger.warn(`Call ${call.callId}: not answered (${reason})`);
      await this.notAnswered(hotel, call, 'not_answered', reason, conversation.id);
      return;
    }
    const decline = async (reason: string) => {
      this.logger.warn(`Call ${call.callId}: declined (${reason})`);
      await this.signaling
        .send({ token, phoneNumberId: call.phoneNumberId, callId: call.callId, action: 'reject' })
        .catch((error: Error) =>
          this.logger.warn(`Call ${call.callId}: reject failed: ${error.message}`),
        );
      await this.typeInstead(hotel, call, conversation.id);
      await this.notAnswered(hotel, call, 'not_answered', reason, conversation.id);
    };
    const refusal = await this.refusal(hotel);
    if (refusal) {
      await decline(refusal);
      return;
    }
    const signal = (action: 'pre_accept' | 'accept' | 'terminate', sdp?: string) =>
      this.signaling.send({
        token,
        phoneNumberId: call.phoneNumberId,
        callId: call.callId,
        action,
        sdp,
      });

    const transcript: TranscriptLine[] = [];
    let lastSpoken = Date.now();
    let saidGoodbye = false;
    const tools: string[] = [];
    const looked: string[] = [];
    const state: { order: ActiveCall['order']; handOff: string | null } = {
      order: null,
      handOff: null,
    };
    let live: LiveSession | null = null;
    let audio: CallAudio | null = null;
    const media = new CallMedia(call.callId, (packet) => {
      const pcm = audio?.hear(packet);
      if (pcm) live?.hear(pcm);
    });
    audio = new CallAudio((packet) => media.send(packet));
    live = new LiveSession(call.callId, {
      audio: (pcm) => audio?.speak(pcm),
      interrupted: () => audio?.interrupt(),
      heard: (text) => {
        lastSpoken = Date.now();
        addLine(transcript, 'caller', text);
      },
      said: (text) => {
        lastSpoken = Date.now();
        addLine(transcript, 'assistant', text);
      },
      tool: (name, args) => {
        tools.push(name);
        this.logger.log(`Call ${call.callId}: tool ${name}`);
        return runTool(name, args, {
          shopId: hotel.id,
          phone: call.waId,
          policy: orderPolicyOf(hotel),
          products: this.products,
          search: this.search ?? null,
          retrieval: this.retrieval,
          onLooked: (codes) => looked.push(...codes),
          onHandOff: (reason) => {
            state.handOff = reason;
          },
          placeOrder: async (cart, catalogue) => {
            const caller = transcript.filter((line) => line.who === 'caller').map((l) => l.text);
            const sent = await this.orders.send({
              shop: hotel,
              cart,
              catalogue,
              conversationId: conversation.id,
              channel: 'whatsapp',
              language: replyLanguage(caller.join(' ')),
              key: `call:${call.callId}`,
            });
            if (!sent.ok) return { ok: false, soldOut: sent.gone.map((item) => item.code) };
            state.order = { id: sent.order.id, code: sent.order.code };
            return {
              ok: true,
              code: sent.order.code,
              totalRupees: Math.round(sent.order.total / 100),
              created: sent.created,
            };
          },
        });
      },
      closed: (reason) => {
        if (!this.calls.has(call.callId)) return;
        this.logger.warn(`Call ${call.callId}: Gemini closed (${reason}); hanging up`);
        void this.calls.get(call.callId)?.hangUp();
      },
    });

    this.connecting += 1;
    try {
      // Gemini first: if it can't be reached, the call is declined with a text.
      await live.connect({
        apiKey,
        model: this.config.voice.model,
        instructions: voiceInstructions({ name: hotel.name }),
      });
      const answer = await media.answer(call.sdp);
      await signal('pre_accept', answer);
      await signal('accept', answer);
    } catch (error) {
      live.close();
      audio.stop();
      await media.close();
      await decline(`could not start: ${(error as Error).message}`);
      return;
    } finally {
      this.connecting -= 1;
    }

    const hangUp = async () => {
      await signal('terminate').catch((error: Error) =>
        this.logger.warn(`Call ${call.callId}: terminate failed: ${error.message}`),
      );
      await this.finish(call.callId);
    };
    const active: ActiveCall = {
      hotel,
      call,
      conversationId: conversation.id,
      media,
      audio,
      live,
      startedAt: new Date(),
      timer: setTimeout(() => void hangUp(), MAX_CALL_MS),
      quiet: setInterval(() => {
        if (saidGoodbye || audio.speaking || Date.now() - lastSpoken < SILENCE_MS) return;
        saidGoodbye = true;
        this.logger.log(`Call ${call.callId}: ${SILENCE_MS / 1000}s of silence; saying goodbye`);
        live.prompt(GOODBYE_PROMPT);
        setTimeout(() => void hangUp(), GOODBYE_MS);
      }, 1_000),
      transcript,
      tools,
      looked,
      get order() {
        return state.order;
      },
      get handOff() {
        return state.handOff;
      },
      hangUp,
    };
    this.calls.set(call.callId, active);
    audio.start();
    live.prompt(GREETING_PROMPT);
    this.logger.log(`Call ${call.callId} answered by ${this.config.voice.model} for ${hotel.id}`);
  }

  private async ended(call: InboundCall): Promise<void> {
    this.logger.log(
      `Call ${call.callId} ended: ${call.status ?? 'unknown'}${call.durationSeconds !== null ? `, ${call.durationSeconds}s` : ''}`,
    );
    await this.finish(call.callId);
  }

  private async finish(callId: string): Promise<void> {
    const active = this.calls.get(callId);
    if (!active) return;
    this.calls.delete(callId);
    clearTimeout(active.timer);
    clearInterval(active.quiet);
    active.live.close();
    active.audio.stop();
    await active.media.close();
    try {
      await this.afterCall(active);
    } catch (error) {
      this.logger.error(`Call ${callId}: after-call work failed: ${(error as Error).message}`);
    }
  }

  /** The call log, an entry in the chat, the cards, and the owner told. */
  private async afterCall(active: ActiveCall): Promise<void> {
    const { hotel, call } = active;
    const endedAt = new Date();
    const seconds = Math.round((endedAt.getTime() - active.startedAt.getTime()) / 1000);
    const transcript = active.transcript
      .map((line) => ({ who: line.who, text: line.text.trim() }))
      .filter((line) => line.text);
    const codes = [...new Set(active.looked)];
    const lang = replyLanguage(
      transcript
        .filter((line) => line.who === 'caller')
        .map((line) => line.text)
        .join(' '),
    );

    // Each step on its own: one failing never skips the others.
    const step = async (name: string, work: () => Promise<unknown>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (error) {
        this.logger.error(`Call ${call.callId}: ${name} failed: ${(error as Error).message}`);
        return false;
      }
    };

    let followUpState: 'sent' | 'none' | 'failed' = 'failed';
    await step('follow-up', async () => {
      followUpState = await this.sendFollowUp(active, codes, lang);
    });

    const saved = await step('call log', () =>
      this.callLogs.save({
        hotelId: hotel.id,
        callId: call.callId,
        waId: call.waId,
        callerName: call.contactName,
        conversationId: active.conversationId,
        outcome: 'answered',
        reason: null,
        startedAt: active.startedAt,
        endedAt,
        durationSeconds: seconds,
        transcript,
        tools: active.tools,
        productCodes: codes,
        orderId: active.order?.id ?? null,
        orderCode: active.order?.code ?? null,
        handOff: active.handOff,
        followUp: followUpState,
      }),
    );
    if (!saved) {
      // Not lost: the transcript stays in the server log.
      this.logger.warn(
        `Call ${call.callId} transcript:\n${transcript.map((line) => `  ${line.who}: ${line.text}`).join('\n')}`,
      );
    }

    // The call in the chat, so the owner sees it in the Inbox thread.
    await step('chat entry', () =>
      this.messages.create({
        id: `call${call.callId.replace(/[^A-Za-z0-9]/g, '').slice(-40)}`,
        hotelId: hotel.id,
        conversationId: active.conversationId,
        direction: 'inbound',
        role: 'guest',
        type: 'call',
        text: `📞 WhatsApp call · ${callLength(seconds)}`,
        payload: {
          callId: call.callId,
          seconds,
          transcript,
          productCodes: codes,
          orderCode: active.order?.code ?? null,
          handOff: active.handOff,
        },
        createdAt: active.startedAt,
      }),
    );

    // Up to the top of the Inbox list, with the call as its preview.
    await step('inbox preview', () =>
      this.conversations.update(active.conversationId, {
        lastMessageAt: endedAt,
        lastMessageText: `WhatsApp call · ${callLength(seconds)}`,
        lastMessageRole: 'guest',
        lastInboundAt: endedAt,
      }),
    );

    const handOff = active.handOff;
    if (handOff) {
      await step('owner flag', () =>
        this.conversations.setOwnerAttention(active.conversationId, `Call: ${handOff}`),
      );
      await step('hand-off email', async () =>
        this.mail?.notifyCallHandOff({
          hotel,
          key: call.callId,
          conversationId: active.conversationId,
          data: {
            caller: call.contactName ? `${call.contactName} (+${call.waId})` : `+${call.waId}`,
            when: new Intl.DateTimeFormat('en-IN', {
              timeZone: 'Asia/Kolkata',
              day: 'numeric',
              month: 'short',
              hour: 'numeric',
              minute: '2-digit',
            }).format(active.startedAt),
            need: handOff,
            transcript: transcript
              .slice(-EMAIL_LINES)
              .map((line) => `${line.who === 'caller' ? 'Caller' : 'Assistant'}: ${line.text}`),
          },
        }),
      );
    }
    this.realtime?.publish({
      type: 'message.created',
      hotelId: hotel.id,
      conversationId: active.conversationId,
    });
    this.logger.log(
      `Call ${call.callId} saved: ${callLength(seconds)}, tools ${active.tools.join(', ') || 'none'}, products ${codes.join(', ') || 'none'}${active.order ? `, order ${active.order.code}` : ''}${active.handOff ? ', handed to the owner' : ''}, follow-up ${followUpState}`,
    );
  }

  private async sendFollowUp(
    active: ActiveCall,
    codes: string[],
    lang: ReturnType<typeof replyLanguage>,
  ): Promise<'sent' | 'none'> {
    const catalogue = await this.products.visible(active.hotel.id);
    const discussed = codes
      .map((code) => catalogue.find((product) => product.code === code))
      .filter((product): product is (typeof catalogue)[number] => Boolean(product));
    const photos = await this.products.photoUrls(active.hotel.id, discussed);
    const message = followUp({
      shopName: active.hotel.name,
      lang,
      products: discussed,
      photos,
      orderCode: active.order?.code ?? null,
      canOrder: true,
    });
    if (!message) return 'none';
    await this.outbound.queue({
      hotelId: active.hotel.id,
      conversationId: active.conversationId,
      channel: 'whatsapp',
      text: message.text,
      clientMessageId: `call-follow-up:${active.call.callId}`,
      payload: {
        intent: 'call_follow_up',
        ...(message.content ? { content: message.content } : {}),
      },
    });
    return 'sent';
  }

  /** Why this call can't be answered now, or null. */
  private async refusal(hotel: Hotel): Promise<string | null> {
    if (!voiceEnabled(hotel)) return 'voice calls are off for this shop';
    const { dailyCalls, maxConcurrent } = this.config.voice;
    if (this.calls.size + this.connecting >= maxConcurrent) {
      return `${maxConcurrent} calls already in progress`;
    }
    const used = await this.callLogs.answeredSince(startOfIndianDay(new Date()));
    if (used >= dailyCalls) return `today's ${dailyCalls} free calls are used`;
    return null;
  }

  /** The shop's switch and today's use, for the Channels page. */
  async status(hotel: Hotel) {
    const { dailyCalls, maxConcurrent, model } = this.config.voice;
    return {
      enabled: voiceEnabled(hotel),
      ready: Boolean(this.config.geminiApiKey),
      model,
      today: {
        used: await this.callLogs.answeredSince(startOfIndianDay(new Date())),
        limit: dailyCalls,
      },
      inProgress: this.calls.size,
      maxConcurrent,
    };
  }

  /** After a declined call: ask them to type (the call opened the 24-hour window). */
  private async typeInstead(hotel: Hotel, call: InboundCall, conversationId: string) {
    await this.outbound
      .queue({
        hotelId: hotel.id,
        conversationId,
        channel: 'whatsapp',
        text: `Sorry, ${hotel.name} couldn't take your call just now. Please type your question here and we'll reply.`,
        clientMessageId: `call-declined:${call.callId}`,
        payload: { intent: 'call_declined' },
      })
      .catch((error: Error) =>
        this.logger.warn(`Call ${call.callId}: "type instead" not sent: ${error.message}`),
      );
  }

  /** A call the agent did not take: logged, so the owner can see it. */
  private async notAnswered(
    hotel: Hotel,
    call: InboundCall,
    outcome: 'not_answered' | 'failed',
    reason: string,
    conversationId: string | null = null,
  ): Promise<void> {
    await this.callLogs
      .save({
        hotelId: hotel.id,
        callId: call.callId,
        waId: call.waId,
        callerName: call.contactName,
        conversationId,
        outcome,
        reason,
        startedAt: call.at,
        transcript: [],
        tools: [],
        productCodes: [],
      })
      .catch((error: Error) =>
        this.logger.warn(`Call ${call.callId}: not logged: ${error.message}`),
      );
  }
}

export function voiceEnabled(hotel: Pick<Hotel, 'voiceSettings'>): boolean {
  return hotel.voiceSettings?.enabled === true;
}

/** Midnight in India (UTC+5:30) at the start of `now`'s Indian day. */
export function startOfIndianDay(now: Date): Date {
  const offset = 330 * 60_000;
  const local = new Date(now.getTime() + offset);
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offset,
  );
}
