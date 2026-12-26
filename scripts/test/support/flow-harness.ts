/**
 * The real inbound and turn services over in-memory fakes: no database, no
 * model, no Meta. Every side effect is recorded, so a test can state both what
 * a business does with a message and what it must never touch.
 */
import type { Conversation, Hotel } from '../../../src/generated/prisma-mongo';
import type { ImageSearchService } from '../../../src/retail/image-search';
import type { ReplyDecision } from '../../../src/agent/reply.schema';
import type { InboundTurn } from '../../../src/channels/channel.types';
import type { OrdersService } from '../../../src/retail/orders/orders.service';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import { HOTEL_DEFAULTS } from '../../../src/hotels/hotel-defaults';
import type { ProductsService } from '../../../src/retail/products/products.service';
import { RetailTurnService } from '../../../src/retail/retail-turn.service';
import { fakeCatalogue } from './fake-catalogue';

type Row = Record<string, unknown>;

export function business(overrides: Row = {}): Hotel {
  return {
    id: 'b1',
    organizationId: 'o1',
    slug: 'pilot',
    name: 'Pilot',
    timezone: 'Asia/Kolkata',
    status: 'active',
    ...HOTEL_DEFAULTS,
    persona: { ...HOTEL_DEFAULTS.persona, welcomeEnabled: true, welcomeMedia: null },
    agent: null,
    bookingPolicy: null,
    kbVersion: 0,
    ...overrides,
  } as unknown as Hotel;
}

export function decision(overrides: Partial<ReplyDecision> = {}): ReplyDecision {
  return {
    reply: 'Breakfast is served from 7 to 10.',
    intent: 'other',
    confidence: 0.9,
    needsHuman: false,
    options: [],
    ...overrides,
  };
}

export interface ShopFakes {
  /** Stands in for the reply judge; gets what it would grade. */
  judge?: { grade: (reply: { message: string; reply: string; context: string }) => Promise<void> };
  products?: ProductsService;
  /** The shop's knowledge base: its whole text, or null when empty. */
  info?: string | null;
  /** What the model returns for a question about the shop. */
  shopModel?: () => unknown;
  /** Instagram post id → product id, for posts the shop linked. */
  posts?: Record<string, string>;
  /** Takes orders in the chat; without it, wanting to order goes to the owner. */
  orders?: OrdersService;
  /** Finds a customer's photo; without it, photos are not read. */
  images?: Pick<ImageSearchService, 'enabled' | 'find'>;
}

export function createFlow(
  hotel: Hotel,
  modelReply: ReplyDecision = decision(),
  shopFakes: ShopFakes = {},
) {
  /** Hotel-only and paid steps, by name, in the order they ran. */
  const calls: string[] = [];
  const prompts: string[] = [];
  const stored: Row[] = [];
  const queued: Row[] = [];
  const enqueued: Row[] = [];
  const handoffs: string[] = [];
  /** Questions left for a shop's owner. */
  const attention: string[] = [];
  const captured: Row[] = [];

  const conversation = {
    id: 'c1',
    hotelId: hotel.id,
    channel: 'whatsapp',
    channelUserId: '919800000000',
    status: 'open',
    botPaused: false,
    contact: { name: 'Asha', username: null, phone: null, locale: null },
    context: null,
    leadId: 'l1',
    messages: [] as Row[],
  };
  const current = () => ({ ...conversation }) as unknown as Conversation;

  const conversations = {
    ensure: () => Promise.resolve(current()),
    findById: () => Promise.resolve(current()),
    findByChannelIdentity: () => Promise.resolve(current()),
    startSessionIfResolved: () => Promise.resolve(),
    update: (_id: string, data: Row) => {
      Object.assign(conversation, data);
      return Promise.resolve(current());
    },
    appendTurn: (_id: string, turn: Row) => {
      conversation.messages = [...conversation.messages, turn];
      return Promise.resolve();
    },
    setHandoff: (_id: string, handoff: { reason: string }) => {
      handoffs.push(handoff.reason);
      return Promise.resolve();
    },
    setRetailState: (_id: string, retail: unknown) => {
      Object.assign(conversation, { retail });
      return Promise.resolve();
    },
    setOwnerAttention: (_id: string, question: string) => {
      attention.push(question);
      return Promise.resolve();
    },
    setBotPaused: (_id: string, paused: boolean) => {
      conversation.botPaused = paused;
      return Promise.resolve();
    },
  };
  const messages = {
    create: (row: Row) => {
      stored.push(row);
      return Promise.resolve(row);
    },
    findByProviderMessageId: (id: string) =>
      Promise.resolve(stored.find((row) => row.providerMessageId === id) ?? null),
    listByConversation: () => Promise.resolve([...stored, ...queued].reverse()),
    latestInboundProviderId: () => Promise.resolve(null),
  };
  const spy =
    <T>(name: string, result: T) =>
    () => {
      calls.push(name);
      return Promise.resolve(result);
    };

  const turns = new ConversationTurnService(
    conversations as never,
    messages as never,
    { search: spy('knowledge', { chunks: [], overrides: [], degraded: [] }) } as never,
    {
      complete: (request: { system: string }) => {
        calls.push('model');
        prompts.push(request.system);
        return Promise.resolve({
          text: JSON.stringify(modelReply),
          provider: 'fake',
          model: 'fake',
          latencyMs: 0,
          fallbacks: 0,
        });
      },
    } as never,
    {
      capture: (input: Row) => {
        calls.push('booking-capture');
        captured.push(input);
        return Promise.resolve(null);
      },
      cancel: spy('booking-cancel', null),
      recordQuote: spy('booking-quote', null),
    } as never,
    undefined,
    { answer: spy('catalogue', null) } as never,
    { answer: spy('booking-step', null) } as never,
    { create: spy('booking-link', 'https://example.test/book/t') } as never,
    undefined,
    shopFakes.judge as never,
    new RetailTurnService(
      conversations as never,
      messages as never,
      shopFakes.products ?? fakeCatalogue().service,
      {
        search: () => {
          calls.push('shop-info');
          const chunks = shopFakes.info
            ? [{ sourceTitle: 'Shop info', sourceType: 'policies', content: shopFakes.info }]
            : [];
          return Promise.resolve({ chunks, overrides: [], degraded: [] });
        },
      } as never,
      {
        complete: (request: { system: string }) => {
          calls.push('shop-model');
          prompts.push(request.system);
          const value = shopFakes.shopModel?.() ?? { answered: 'none', reply: '' };
          return Promise.resolve({
            text: JSON.stringify(value),
            provider: 'fake',
            model: 'fake',
            latencyMs: 0,
            fallbacks: 0,
          });
        },
      } as never,
      {
        find: (_shopId: string, mediaId: string) => {
          const productId = shopFakes.posts?.[mediaId];
          return Promise.resolve(productId ? { mediaId, productId } : null);
        },
      } as never,
      undefined,
      shopFakes.orders,
      shopFakes.images as never,
    ),
  );

  const inbound = new ChannelInboundService(
    { findById: () => Promise.resolve(hotel) } as never,
    conversations as never,
    messages as never,
    { touch: () => Promise.resolve() } as never,
    { record: spy('knowledge-gap', null) } as never,
    { markProcessedByEventId: () => Promise.resolve() } as never,
    {
      queue: (row: Row) => {
        queued.push({ role: 'agent', ...row });
        return Promise.resolve({ messageId: `q${queued.length}`, created: true });
      },
      enqueue: (row: Row) => {
        enqueued.push(row);
        return Promise.resolve();
      },
    } as never,
    turns,
    {
      get: () => ({
        channel: 'whatsapp',
        maxReplyChars: null,
        interactive: {},
        sendInteractive: () => Promise.resolve(null),
        target: () => Promise.resolve({}),
        showTyping: () => Promise.resolve(),
        // A test photo is its media id: the fake photo search reads that.
        downloadMedia: (_target: unknown, media: { mediaId: string | null }) =>
          Promise.resolve(
            media.mediaId ? { bytes: Buffer.from(media.mediaId), mimeType: 'image/jpeg' } : null,
          ),
      }),
    } as never,
    undefined,
    undefined,
    { welcomeCategories: () => Promise.resolve(['Dining']) } as never,
    { create: spy('booking-link', 'https://example.test/book/t') } as never,
    { record: spy('booking-form', undefined) } as never,
  );

  let sequence = 0;
  const send = (text: string | null, extra: Partial<InboundTurn> = {}) =>
    inbound.handle({
      channel: 'whatsapp',
      hotelId: hotel.id,
      accountId: 'a1',
      userId: '919800000000',
      providerMessageId: `m${++sequence}`,
      receivedAt: new Date().toISOString(),
      kind: 'text',
      text,
      mediaType: null,
      mediaId: null,
      contactName: 'Asha',
      username: null,
      phone: null,
      rawType: 'text',
      choiceId: null,
      replyToProviderMessageId: null,
      ...extra,
    });

  /** A guest who has already been welcomed. */
  const returning = () => {
    conversation.messages = [{ id: 'old', direction: 'inbound', role: 'guest', text: 'earlier' }];
  };

  return {
    inbound,
    turns,
    send,
    returning,
    conversation,
    calls,
    prompts,
    stored,
    queued,
    enqueued,
    handoffs,
    attention,
    captured,
    replies: () => stored.filter((row) => row.direction === 'outbound'),
  };
}

export function optionTitles(message: Row): string[] {
  const payload = message.payload as { options?: Array<{ title: string }> } | undefined;
  return (payload?.options ?? []).map((option) => option.title);
}
