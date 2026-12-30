import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ReplyDecision } from '../../agent/reply.schema';
import type { ContentPayload } from '../../channels/rich';
import type { TurnInput, TurnResult } from '../../conversation/turn.service';
import type {
  Conversation,
  Hotel,
  Lead,
  Prisma,
  RealtyChatState,
} from '../../generated/prisma-mongo';
import { RetrievalService } from '../../knowledge/retrieval.service';
import { ModelService, type ChatMessage } from '../../llm/model.service';
import { completeStructured } from '../../llm/structured';
import { MailService } from '../../mail/mail.service';
import { observe } from '../../observability/tracing';
import { ConversationRepository } from '../../prisma/mongo/repositories/conversation.repository';
import { LeadRepository } from '../../prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../prisma/mongo/repositories/message.repository';
import { ImageSearchService } from '../../retail/image-search';
import { isLang, languageOf, replyLanguage, type Lang } from '../../retail/language';
import { isButtonTap } from '../../retail/retail-turn.service';
import { buildShopPrompt, numbersAreKnown, shopAnswerSchema } from '../../retail/shop-answer';
import { codeKeyOf, isListed, publicListing } from '../listings/listing-types';
import { ListingsService } from '../listings/listings.service';
import {
  CHANNEL_NAME,
  displayPhone,
  fromLeadRequirement,
  hasInterest,
  requirementLines,
  toLeadRequirement,
} from './lead';
import {
  answerTo,
  mergeRequirement,
  nextQuestion,
  parseMessage,
  saysRequirement,
  type Landmark,
  type Parsed,
  type Question,
  type Requirement,
} from './parse';
import { cardSubtitle, detailText, listingCards, missingText, say, wantText } from './replies';
import { knownPlaces, searchListings, type Origin, type SearchListing } from './search';

/** How long the requirement and the last question still hold in a chat. */
const CONTEXT_MS = 7 * 24 * 60 * 60 * 1_000;
const HISTORY_TURNS = 6;
/** The phone was asked for so the team can call back. */
const CALLBACK_PHONE = 'callback_phone';

/** What a customer's photo came to, for the turn's trace. */
type PhotoOutcome = 'sure' | 'similar' | 'none' | 'failed';

interface Answer {
  reply: string;
  intent: ReplyDecision['intent'];
  photo?: PhotoOutcome | null;
  content?: ContentPayload | null;
  /** The team must look at this chat; the assistant stays on. */
  ownerAttention?: string | null;
  state?: Partial<RealtyChatState>;
  /** Codes the customer was shown or asked about in this turn. */
  codes?: string[];
  /** The customer asked to be called. */
  callback?: string | null;
  /** A phone number the customer gave in this turn. */
  phone?: string | null;
  sources?: TurnResult['sources'];
  degraded?: string[];
  provider?: string;
  model?: string;
  modelMs?: number;
  judgeContext?: string;
}

const EMPTY_STATE: RealtyChatState = {
  requirement: null,
  lastCodes: [],
  asked: null,
  askedAt: null,
  origin: null,
  updatedAt: null,
};

/**
 * One turn for a real-estate business. Rules decide everything a customer
 * could hold the business to (which listings fit, prices, the callback); a
 * model only answers questions about the business from its own written
 * information. Every turn updates the conversation's lead, and the team is
 * emailed once when a lead qualifies and once per callback request.
 */
@Injectable()
export class RealtyTurnService {
  private readonly logger = new Logger(RealtyTurnService.name);

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly leads: LeadRepository,
    private readonly listings: ListingsService,
    private readonly retrieval: RetrievalService,
    private readonly models: ModelService,
    @Optional() private readonly mail?: MailService,
    /** Finds a customer's photo among the listings; without it, photos are not read. */
    @Optional() private readonly images?: ImageSearchService,
  ) {}

  async run(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const business = input.hotel;
    const conversation =
      (await this.conversations.findById(input.conversation.id)) ?? input.conversation;
    const history = sessionMessages(conversation, input.inboundMessageId);
    const all = (await this.listings.list(business)).map((listing): SearchListing => ({
      ...publicListing(listing),
      photos: listing.photos,
    }));
    const landmarks = landmarksOf(business);
    const places = knownPlaces(all);
    const names = [...places, ...landmarks.flatMap((item) => [item.name, ...item.aliases])];
    const lang = this.language(input.text, history, names);

    const lead = await this.leadOf(business, conversation);
    const answer = await this.decide(input, conversation, lead, history, lang, {
      all,
      landmarks,
      places,
    });

    const id = randomUUID().replace(/-/g, '');
    const content = answer.content ?? null;
    const payload = {
      intent: answer.intent,
      confidence: 1,
      needsHuman: false,
      handoffReason: null,
      provider: answer.provider ?? 'none',
      model: answer.model ?? 'realty-rules',
      modelCalls: answer.provider ? 1 : 0,
      language: lang,
      options: [],
      ...(content ? { content } : {}),
      ...(answer.sources?.length ? { sources: answer.sources } : {}),
      ...(answer.degraded?.length ? { degraded: answer.degraded } : {}),
    };
    const turn = {
      id,
      direction: 'outbound' as const,
      role: 'agent' as const,
      type: 'text',
      text: answer.reply,
      payload: payload as never,
      createdAt: new Date(),
    };
    await this.messages.create({
      ...turn,
      hotelId: business.id,
      conversationId: conversation.id,
      clientMessageId: input.clientMessageId ?? null,
    });
    await this.conversations.appendTurn(conversation.id, turn);

    if (answer.state) {
      await this.conversations.setRealtyState(conversation.id, {
        ...EMPTY_STATE,
        ...currentState(conversation),
        ...answer.state,
        updatedAt: new Date(),
      });
    }
    if (answer.ownerAttention) {
      await this.conversations.setOwnerAttention(
        conversation.id,
        answer.ownerAttention.slice(0, 300),
      );
    }
    if (lead) {
      try {
        await this.syncLead(business, conversation, lead, answer);
      } catch (error) {
        // The customer already has the reply; the lead catches up next turn.
        this.logger.warn(`Lead ${lead.id} not updated: ${(error as Error).message}`);
      }
    }

    return {
      reply: answer.reply,
      decision: {
        reply: answer.reply,
        intent: answer.intent,
        confidence: 1,
        needsHuman: false,
        handoffReason: null,
        options: [],
      },
      outboundMessageId: id,
      intent: answer.intent,
      confidence: 1,
      needsHuman: false,
      sources: answer.sources ?? [],
      degraded: answer.degraded ?? [],
      provider: answer.provider ?? 'none',
      model: answer.model ?? 'realty-rules',
      knowledgeGapWorthy: Boolean(answer.ownerAttention) && !answer.callback,
      inquiryId: null,
      content,
      link: null,
      ownerAttention: Boolean(answer.ownerAttention),
      retail: {
        photoMatch: answer.photo ?? null,
        judgeContext: answer.provider && answer.reply ? (answer.judgeContext ?? null) : null,
      },
      timings: {
        retrievalMs: 0,
        modelMs: answer.modelMs ?? 0,
        totalMs: Math.round(performance.now() - started),
      },
    };
  }

  /** A tap answers in the language of the message tapped; words decide otherwise. */
  private language(text: string, history: StoredTurn[], places: string[]): Lang {
    // "Anna Nagar" is a place, not Tamil; "Kumar Nagar" not Hindi.
    const plain = (said: string) => withoutPlaces(said, places);
    text = plain(text);
    const lastReply = history.findLast((turn) => turn.role === 'agent')?.payload as
      { language?: string } | null | undefined;
    const before = lastReply?.language;
    if (before && isLang(before) && (isButtonTap(lastReply, text) || !languageOf(text)))
      return before;
    return replyLanguage(
      text,
      history.filter((turn) => turn.role === 'guest').map((turn) => plain(turn.text ?? '')),
    );
  }

  private async decide(
    input: TurnInput,
    conversation: Conversation,
    lead: Lead | null,
    history: StoredTurn[],
    lang: Lang,
    stock: { all: SearchListing[]; landmarks: Landmark[]; places: string[] },
  ): Promise<Answer> {
    const t = say(lang);
    const { all, landmarks, places } = stock;
    const parsed = parseMessage(input.text, { places, landmarks });
    const state = currentState(conversation);
    const asked = state.asked;
    const before = fromLeadRequirement(state.requirement);
    const knownPhone = lead?.phone ?? null;

    // 1. The phone number that was asked for.
    if (asked === 'phone' || asked === CALLBACK_PHONE) {
      if (parsed.phone) {
        const wanted = asked === CALLBACK_PHONE;
        return {
          reply: t.gotPhone(displayPhone(parsed.phone)),
          intent: 'other',
          phone: parsed.phone,
          callback: wanted ? 'Asked to be called back' : null,
          ownerAttention: wanted ? 'Asked to be called back' : null,
          state: { asked: null, askedAt: null },
        };
      }
      if (/\d{6,}/.test(input.text.replace(/\s|-/g, ''))) {
        return { reply: t.badPhone, intent: 'other' };
      }
    }
    const phone = parsed.phone ?? knownPhone;

    // 2. "Call me" or "talk to a person": the team calls back.
    const codes = this.codesIn(parsed, all);
    if (parsed.wantsCallback || parsed.wantsPerson) {
      const note = parsed.wantsPerson ? 'Wants to talk to the team' : 'Asked to be called back';
      if (!phone) {
        return {
          reply: t.askPhone,
          intent: 'other',
          codes: codes.found.map((listing) => listing.code),
          state: { asked: CALLBACK_PHONE, askedAt: new Date() },
        };
      }
      return {
        reply: t.callbackOn(displayPhone(phone)),
        intent: 'other',
        phone: parsed.phone,
        callback: note,
        ownerAttention: note,
        codes: codes.found.map((listing) => listing.code),
        state: { asked: null, askedAt: null },
      };
    }

    // 3. A listing code, typed or tapped.
    if (codes.found.length) {
      const listing = codes.found[0];
      if (listing.status !== 'available' && !isListed(listing)) {
        return { reply: t.notAvailable(listing.code), intent: 'other', codes: [listing.code] };
      }
      const hit = { listing, km: null, over: false };
      const reply = detailText(listing, lang);
      return {
        reply,
        intent: 'rates',
        content: listing.photos.length ? listingCards([hit], reply, lang) : null,
        codes: [listing.code],
        phone: parsed.phone,
        state: { lastCodes: [listing.code] },
      };
    }
    if (codes.unknown) return { reply: t.unknownCode(codes.unknown), intent: 'other' };

    // 3b. A photo: one of these listings, or ones that look like it.
    if (input.attachment) {
      const seen = await this.readPhoto(input.hotel.id, input, all);
      if (seen.kind === 'sure') {
        const listing = seen.listing;
        const reply = `${t.photoSure(listing.code)}\n\n${detailText(listing, lang)}`;
        return {
          reply,
          intent: 'rates',
          photo: 'sure',
          content: listingCards(
            [{ listing, km: null, over: false }],
            t.photoSure(listing.code),
            lang,
          ),
          codes: [listing.code],
          state: { lastCodes: [listing.code] },
        };
      }
      if (seen.kind === 'similar') {
        const hits = seen.listings.map((listing) => ({ listing, km: null, over: false }));
        const lines = hits.map(
          (hit) => `• ${hit.listing.code} · ${hit.listing.title} · ${cardSubtitle(hit.listing)}`,
        );
        return {
          reply: [t.photoSimilar, lines.join('\n')].join('\n\n'),
          intent: 'rates',
          photo: 'similar',
          content: listingCards(hits, t.photoSimilar, lang),
          state: { lastCodes: hits.map((hit) => hit.listing.code) },
        };
      }
      // Words with the photo ("2bhk like this in Porur") still search below.
      if (!saysRequirement(parsed)) {
        return {
          reply: seen.kind === 'unread' ? t.photoUnread : t.photoNone,
          intent: 'other',
          photo: seen.kind === 'none' ? 'none' : seen.kind === 'failed' ? 'failed' : null,
        };
      }
    }

    // 4. What they are looking for: a pin, words, or the answer to the last question.
    const pin = input.location
      ? {
          lat: input.location.lat,
          lng: input.location.lng,
          label: input.location.label ?? 'your location',
        }
      : null;
    const answered = recentlyAsked(state) ? answerTo(asked, parsed, input.text) : {};
    const said: Requirement = { ...answered, ...parsed.requirement };
    if (pin) said.near = pin.label;
    let want = mergeRequirement(before, said);
    let origin = originOf(want, parsed, pin, state, landmarks);

    if (pin || saysRequirement(parsed)) {
      let found = searchListings(all, want, { origin, radiusKm: parsed.radiusKm });
      // Nothing fits only because of an earlier wish ("rent", said two messages
      // ago, when this one asks about a flat for sale): this message alone decides.
      if (!found.hits.length && Object.keys(before).length) {
        const fresh = mergeRequirement({}, said);
        const freshOrigin = originOf(fresh, parsed, pin, EMPTY_STATE, landmarks);
        const again = searchListings(all, fresh, {
          origin: freshOrigin,
          radiusKm: parsed.radiusKm,
        });
        if (again.hits.length) {
          want = fresh;
          origin = freshOrigin;
          found = again;
        }
      }
      const question = nextQuestion(want, { hasPhone: Boolean(phone), hasOrigin: Boolean(origin) });
      const ask = question ? t.ask[question] : '';
      const opener = pin ? t.pinThanks(pin.label) : '';
      const nextState: Partial<RealtyChatState> = {
        requirement: toLeadRequirement(want),
        origin: pin ?? (origin && want.near === origin.label ? origin : null),
        ...asking(question),
      };
      if (!found.hits.length) {
        return {
          reply: [opener, missingText(found.missing!, want, lang), ask].filter(Boolean).join(' '),
          intent: 'rates',
          phone: parsed.phone,
          state: nextState,
        };
      }
      const intro = [opener, t.found(found.total, wantText(want))].filter(Boolean).join(' ');
      const lines = found.hits.map(
        (hit) =>
          `• ${hit.listing.code} · ${hit.listing.title} · ${cardSubtitle(hit.listing, hit.km)}${hit.over ? ' *' : ''}`,
      );
      const notes = [
        found.hits.some((hit) => hit.over) ? `* ${t.overBudget}` : '',
        found.total > found.hits.length ? t.more(found.total - found.hits.length) : '',
      ].filter(Boolean);
      const reply = [intro, lines.join('\n'), ...notes, ask].filter(Boolean).join('\n\n');
      const codesShown = found.hits.map((hit) => hit.listing.code);
      return {
        reply,
        intent: 'rates',
        content: listingCards(found.hits, [intro, ask].filter(Boolean).join('\n\n'), lang),
        phone: parsed.phone,
        state: { ...nextState, lastCodes: codesShown },
      };
    }

    // 5. A short answer to the last qualifying question ("yes", "self use").
    if (
      Object.keys(answered).length ||
      parsed.requirement.timeline ||
      parsed.requirement.loan ||
      parsed.requirement.purpose
    ) {
      const question = nextQuestion(want, { hasPhone: Boolean(phone), hasOrigin: Boolean(origin) });
      return {
        reply: question ? `${t.noted} ${t.ask[question]}` : t.noted,
        intent: 'other',
        phone: parsed.phone,
        state: { requirement: toLeadRequirement(want), ...asking(question) },
      };
    }

    // 6. A question about the business itself: its own written information.
    return this.fromBusinessInfo(input, history, lang, hasInterest(want, []));
  }

  /** The customer's photo among the shown listings. Never throws. */
  private async readPhoto(
    businessId: string,
    input: TurnInput,
    all: SearchListing[],
  ): Promise<
    | { kind: 'sure'; listing: SearchListing }
    | { kind: 'similar'; listings: SearchListing[] }
    | { kind: 'none' | 'failed' | 'unread' }
  > {
    if (!input.photo || !this.images?.enabled) return { kind: 'unread' };
    const photo = await input.photo();
    if (!photo) return { kind: 'unread' };
    const found = await this.images.findListing(businessId, photo);
    if (!found.ok) return { kind: found.reason === 'off' ? 'unread' : 'failed' };
    const byId = new Map(all.map((listing) => [listing.id, listing]));
    const match = found.match;
    if (match.kind === 'sure') {
      const listing = byId.get(match.item.id);
      return listing ? { kind: 'sure', listing } : { kind: 'none' };
    }
    if (match.kind === 'similar') {
      const listings = match.items.flatMap(({ item }) => byId.get(item.id) ?? []);
      return listings.length ? { kind: 'similar', listings } : { kind: 'none' };
    }
    return { kind: 'none' };
  }

  /** Codes in the message that are this business's listings, and one that is not. */
  private codesIn(parsed: Parsed, all: SearchListing[]) {
    const byKey = new Map(all.map((listing) => [codeKeyOf(listing.code), listing]));
    const prefixes = new Set(all.map((listing) => codeKeyOf(listing.code).replace(/\d+$/, '')));
    const found: SearchListing[] = [];
    let unknown: string | null = null;
    for (const code of parsed.codes) {
      const key = codeKeyOf(code);
      const listing = byKey.get(key);
      if (listing && !found.includes(listing)) found.push(listing);
      else if (!listing && prefixes.has(key.replace(/\d+$/, ''))) unknown ??= code;
    }
    return { found, unknown };
  }

  private async fromBusinessInfo(
    input: TurnInput,
    history: StoredTurn[],
    lang: Lang,
    looking: boolean,
  ): Promise<Answer> {
    const business = input.hotel;
    const t = say(lang);
    const question =
      /\?|\b(what|how|when|where|why|which|do you|can i|is there|kya|kab|kahan|kaise|enna|eppadi|enga|evlo|eppo)\b/i.test(
        input.text,
      );
    // Nothing to answer and nothing asked: invite them to say what they want.
    const unanswered = (degraded: string[] = []): Answer =>
      question
        ? {
            reply: t.willCheck(business.name),
            intent: 'other',
            ownerAttention: input.text.trim(),
            degraded,
          }
        : { reply: looking ? t.anythingElse : t.start, intent: 'other', degraded };

    let material = '';
    let sources: TurnResult['sources'] = [];
    const degraded: string[] = [];
    try {
      const found = await this.retrieval.search(business.id, input.text.trim(), { limit: 6 });
      sources = found.chunks.map((chunk) => ({ title: chunk.sourceTitle, type: chunk.sourceType }));
      material = [
        ...found.overrides.map((notice) => `NOTICE: ${notice.title}\n${notice.body}`),
        ...found.chunks.map((chunk) => `${chunk.sourceTitle}\n${chunk.content}`),
      ].join('\n\n');
    } catch (error) {
      this.logger.warn(
        `Business info search failed for ${business.slug}: ${(error as Error).message}`,
      );
      degraded.push('retrieval_unavailable');
    }
    if (!material.trim()) return unanswered(degraded);

    const willCheckRest = t.willCheckRest(business.name);
    const started = performance.now();
    try {
      const { value, completion } = await observe(
        'answer-business-info',
        'agent',
        { input: input.text },
        async (span) => {
          const result = await completeStructured({
            model: this.models,
            ...buildShopPrompt({
              shopName: business.name,
              businessKind: 'a real-estate business (property for sale and rent)',
              extraRules: [
                'Never name a property, a price, a rent or whether something is available: code shows listings. Never give an owner’s name or phone number.',
              ],
              lang,
              material,
              message: input.text,
              history: modelHistory(history),
              maxReplyChars: input.maxReplyChars && input.maxReplyChars - willCheckRest.length - 1,
            }),
            schema: shopAnswerSchema,
            maxTokens: 400,
          });
          span.update({ output: result.value });
          return result;
        },
      );
      const used = {
        provider: completion.provider,
        model: completion.model,
        modelMs: Math.round(performance.now() - started),
      };
      if (value.answered === 'none' || !value.reply) return { ...unanswered(degraded), ...used };
      if (!numbersAreKnown(value.reply, material)) {
        this.logger.warn(
          `Reply for ${business.slug} had a number the business never wrote; not sent`,
        );
        return { ...unanswered([...degraded, 'unknown_number']), ...used };
      }
      const half = value.answered === 'some';
      return {
        reply: half ? `${value.reply} ${willCheckRest}` : value.reply,
        intent: 'policy',
        ownerAttention: half ? input.text.trim() : null,
        sources,
        degraded,
        judgeContext: material,
        ...used,
      };
    } catch (error) {
      this.logger.warn(
        `Business info answer failed for ${business.slug}: ${(error as Error).message}`,
      );
      return unanswered([...degraded, 'model_unavailable']);
    }
  }

  /** The conversation's lead; web chat has none until the first message, so it is made here. */
  private async leadOf(business: Hotel, conversation: Conversation): Promise<Lead | null> {
    try {
      if (conversation.leadId) {
        const lead = await this.leads.findById(conversation.leadId);
        if (lead) return lead;
      }
      const existing = await this.leads.findByConversation(conversation.id);
      const lead =
        existing ??
        (await this.leads.create({
          hotelId: business.id,
          conversationId: conversation.id,
          phone: null,
          name: conversation.contact?.name ?? null,
          username: conversation.contact?.username ?? null,
          source: conversation.channel,
          status: 'new',
        }));
      if (conversation.leadId !== lead.id) {
        await this.conversations.update(conversation.id, { leadId: lead.id });
      }
      return lead;
    } catch (error) {
      this.logger.warn(`No lead for chat ${conversation.id}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Writes what the chat learnt onto the lead, and emails the team when the
   * lead first qualifies (a phone and an interest) and on each callback.
   */
  private async syncLead(
    business: Hotel,
    conversation: Conversation,
    lead: Lead,
    answer: Answer,
  ): Promise<void> {
    const state = answer.state?.requirement !== undefined ? answer.state.requirement : null;
    const want = state ? fromLeadRequirement(state) : fromLeadRequirement(lead.requirement);
    const codes = [...new Set([...lead.listingCodes, ...(answer.codes ?? [])])];
    const phone = answer.phone ?? lead.phone ?? null;
    const now = new Date();
    const qualifies = Boolean(phone) && hasInterest(want, codes);
    const firstQualified = qualifies && !lead.qualifiedAt;
    const callbackCount = answer.callback ? (lead.callback?.count ?? 0) + 1 : null;

    const data: Prisma.LeadUpdateInput = {
      lastActivityAt: now,
      intent: answer.intent,
      ...(state ? { requirement: { set: state } } : {}),
      ...(answer.codes?.length ? { listingCodes: { set: codes } } : {}),
      ...(answer.phone && answer.phone !== lead.phone ? { phone: answer.phone } : {}),
      ...(firstQualified ? { qualifiedAt: now } : {}),
      ...(callbackCount
        ? {
            callback: {
              set: {
                requested: true,
                at: now,
                count: callbackCount,
                note: answer.callback ?? null,
              },
            },
          }
        : {}),
    };
    await this.leads.update(lead.id, data);

    if (!this.mail || (!firstQualified && !callbackCount)) return;
    const listings = codes.length ? await this.listingLines(business, codes) : [];
    const customer =
      lead.name ??
      conversation.contact?.name ??
      (conversation.contact?.username ? `@${conversation.contact.username}` : null) ??
      (phone ? displayPhone(phone) : 'A customer');
    const base = {
      customer,
      phone: phone ? displayPhone(phone) : null,
      channel: CHANNEL_NAME[conversation.channel] ?? conversation.channel,
      requirement: requirementLines(want),
      listings,
    };
    if (callbackCount) {
      await this.mail.notifyRealtyLead({
        hotel: business,
        key: `realty-callback:${lead.id}:${callbackCount}`,
        data: { ...base, kind: 'callback', note: answer.callback ?? null },
        conversationId: conversation.id,
      });
    } else {
      await this.mail.notifyRealtyLead({
        hotel: business,
        key: `realty-lead:${lead.id}`,
        data: { ...base, kind: 'lead', note: null },
        conversationId: conversation.id,
      });
    }
  }

  private async listingLines(business: Hotel, codes: string[]): Promise<string[]> {
    const all = await this.listings.list(business);
    return codes.flatMap((code) => {
      const listing = all.find((item) => codeKeyOf(item.code) === codeKeyOf(code));
      if (!listing) return [];
      const view = { ...publicListing(listing), photos: listing.photos };
      return [`${listing.code} · ${listing.title} · ${cardSubtitle(view)}`];
    });
  }
}

type StoredTurn = Conversation['messages'][number];

/** The message with place names taken out, so they do not decide the language. */
function withoutPlaces(text: string, places: string[]): string {
  let said = text;
  for (const place of [...places].sort((a, b) => b.length - a.length)) {
    const words = place
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!words[0]) continue;
    said = said.replace(new RegExp(`\\b${words.join('\\s*')}\\b`, 'gi'), ' ');
  }
  return said;
}

/** The question about to be asked, remembered so a bare "yes" is understood. */
function asking(question: Question | null): Partial<RealtyChatState> {
  return question ? { asked: question, askedAt: new Date() } : { asked: null, askedAt: null };
}

/** What still holds from this chat session. */
function currentState(conversation: Conversation): RealtyChatState {
  const state = conversation.realty;
  if (!state) return EMPTY_STATE;
  const since = Math.max(Date.now() - CONTEXT_MS, conversation.sessionStartedAt?.getTime() ?? 0);
  if ((state.updatedAt?.getTime() ?? 0) < since) return EMPTY_STATE;
  return state;
}

function recentlyAsked(state: RealtyChatState): boolean {
  return Boolean(state.asked && state.askedAt && Date.now() - state.askedAt.getTime() < CONTEXT_MS);
}

function landmarksOf(business: Hotel): Landmark[] {
  return (business.realtySettings?.landmarks ?? []).map((landmark) => ({
    name: landmark.name,
    aliases: landmark.aliases,
    pin: { lat: landmark.pin.lat, lng: landmark.pin.lng },
  }));
}

/** Where distance is measured from: a new pin, a landmark named, or the earlier pin. */
function originOf(
  want: Requirement,
  parsed: Parsed,
  pin: Origin | null,
  state: RealtyChatState,
  landmarks: Landmark[],
): Origin | null {
  if (pin) return pin;
  if (parsed.landmark) return { ...parsed.landmark.pin, label: parsed.landmark.name };
  if (!want.near) return null;
  const landmark = landmarks.find((item) => item.name === want.near);
  if (landmark) return { ...landmark.pin, label: landmark.name };
  return state.origin && state.origin.label === want.near ? state.origin : null;
}

function sessionMessages(conversation: Conversation, inboundMessageId: string): StoredTurn[] {
  const since = conversation.sessionStartedAt?.getTime() ?? 0;
  return (conversation.messages ?? []).filter(
    (turn) => turn.id !== inboundMessageId && (turn.createdAt?.getTime?.() ?? Infinity) >= since,
  );
}

function modelHistory(history: StoredTurn[]): ChatMessage[] {
  return history
    .filter((turn) => turn.text?.trim())
    .slice(-HISTORY_TURNS)
    .map((turn) => ({
      role: turn.role === 'guest' ? ('user' as const) : ('assistant' as const),
      content: (turn.text ?? '').slice(0, 500),
    }));
}
