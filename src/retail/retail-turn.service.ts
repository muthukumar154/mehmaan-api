import { Injectable, Logger, Optional } from '@nestjs/common';
import type { ImagePhoto } from '../llm/image-embeddings.service';
import { ImageSearchService, PHOTO_THRESHOLDS, type PhotoMatch } from './image-search';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ReplyDecision } from '../agent/reply.schema';
import type { ContentPayload } from '../channels/rich';
import type { TurnInput, TurnResult } from '../conversation/turn.service';
import type { Conversation, Hotel, RetailState } from '../generated/prisma-mongo';
import { RetrievalService } from '../knowledge/retrieval.service';
import { ModelService, type ChatMessage } from '../llm/model.service';
import { completeStructured } from '../llm/structured';
import { observe } from '../observability/tracing';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../prisma/mongo/repositories/message.repository';
import { InstagramPostRepository } from '../prisma/mongo/repositories/instagram-post.repository';
import { browse, unknownCode, type Found, type Missing } from './browse';
import { orderTurn, itemLines, subtotal, type OrderReply } from './orders/order-flow';
import { orderText } from './orders/order-replies';
import { orderPolicyOf, OrdersService } from './orders/orders.service';
import { ProductSearchService } from './product-search';
import { isLang, languageOf, replyLanguage, type Lang } from './language';
import { matchProducts } from './product-match';
import { productChoiceId } from './product-choice';
import { isAvailable } from './products/product-types';
import {
  ProductsService,
  readAttributes,
  type CatalogueProduct,
} from './products/products.service';
import {
  cardSubtitle,
  cardText,
  fixedPrice,
  isSoldOut,
  priceLine,
  say,
  sizeAdvice,
  sizesLine,
  stockLine,
  rupees,
  title,
  wanted,
} from './replies';
import { buildShopPrompt, numbersAreKnown, shopAnswerSchema } from './shop-answer';
import { understand, type HandoffReason, type Understood } from './understand';

/** How long "XL iruka?" still refers to the product discussed before it. */
const CONTEXT_MS = 24 * 60 * 60 * 1_000;
const MAX_SIMILAR = 3;
const MAX_FOUND = 5;
const HISTORY_TURNS = 6;

/** Why a chat went to the owner, beyond what the customer's words say. */
type OwnerReason = HandoffReason | 'product_unclear' | 'bargaining';

/** Stored as the handoff reason, so the inbox shows why the owner is needed. */
export const retailHandoffReason = (reason: OwnerReason) => `retail_${reason}`;

interface Memory {
  product: CatalogueProduct | null;
  askedProduct: boolean;
  fixedPriceSaid: boolean;
  /** What the last list was found with. */
  search: string | null;
}

interface Answer {
  reply: string;
  intent: ReplyDecision['intent'];
  /** Set to hand the chat over: the assistant goes silent. */
  handoff?: OwnerReason;
  /** The shop must answer this, but the assistant stays on. */
  ownerAttention?: boolean;
  /** What the owner is told, when not the customer's own words. */
  attentionNote?: string;
  content?: ContentPayload | null;
  options?: ReplyDecision['options'];
  memory?: Partial<RetailState>;
  sources?: TurnResult['sources'];
  degraded?: string[];
  provider?: string;
  model?: string;
  modelMs?: number;
  /** The shop material a model reply was written from, for the reply judge. */
  judgeContext?: string;
}

/** What a photo search came to, for the turn's Langfuse score. */
export type PhotoOutcome = PhotoMatch['kind'] | 'failed';

/** Nothing fits a rule that is never relaxed: say so, with one true fact. */
function nothingLine(missing: Missing, lang: Lang): string {
  const t = say(lang);
  switch (missing.rule) {
    case 'type':
      return missing.soldOut ? t.kindSoldOut(missing.what) : t.noKind(missing.what);
    case 'wearer':
      return t.noneFor(missing.what, missing.wearer.toLowerCase());
    case 'size': {
      const first = missing.soldOut
        ? t.soldOutIn(title(missing.soldOut), wanted(missing))
        : t.noneInSize(missing.what, missing.size);
      return missing.sizes.length ? `${first} ${t.sizesInStock(missing.sizes.join(', '))}` : first;
    }
    case 'budget':
      return `${t.noneUnder(missing.what, rupees(missing.budget * 100))} ${t.startsAt(missing.what, rupees(missing.from))}`;
  }
}

/**
 * The message is a tap on a button of the assistant's last reply (a card
 * button or a quick reply): it carries that button's words, not the
 * customer's language. Pure.
 */
export function isButtonTap(payload: unknown, text: string): boolean {
  const said = text.trim().toLowerCase();
  if (!said) return false;
  const labels: string[] = [];
  const walk = (value: unknown, depth: number) => {
    if (depth > 6 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach((item) => walk(item, depth + 1));
    const record = value as Record<string, unknown>;
    for (const key of ['title', 'value', 'payload']) {
      if (typeof record[key] === 'string') labels.push(record[key]);
    }
    for (const key of ['options', 'content', 'cards', 'buttons', 'items'])
      walk(record[key], depth + 1);
  };
  walk(payload, 0);
  return labels.some((label) => label.trim().toLowerCase() === said);
}
/**
 * One turn for a shop. The order of the checks in `decide` is the product
 * behaviour: people first, then the shop's product data, then its written
 * information. Only the last one uses a model, and it never gets to state a
 * price or stock.
 */
@Injectable()
export class RetailTurnService {
  private readonly logger = new Logger(RetailTurnService.name);

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly products: ProductsService,
    private readonly retrieval: RetrievalService,
    private readonly models: ModelService,
    private readonly posts: InstagramPostRepository,
    /** Ranks by meaning; without it, words alone rank. */
    @Optional() private readonly search?: ProductSearchService,
    /** Takes orders in the chat; without it, wanting to order goes to the owner. */
    @Optional() private readonly orders?: OrdersService,
    /** Finds a customer's photo among the products; without it, photos are not read. */
    @Optional() private readonly images?: ImageSearchService,
  ) {}

  async run(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const { hotel: shop } = input;
    // Re-read: an earlier message of this customer may have changed it.
    const conversation =
      (await this.conversations.findById(input.conversation.id)) ?? input.conversation;
    const history = sessionMessages(conversation, input.inboundMessageId);
    // While an order is taken, the assistant keeps the language of its own
    // last question: a name, phone, address or PIN says nothing about it
    // ("Anna Nagar" is a place, not Tamil), and neither does a tap.
    const step = conversation.retail?.cart?.step ?? null;
    const lastReply = history.findLast((turn) => turn.role === 'agent')?.payload;
    const tapped = isButtonTap(lastReply, input.text);
    const before =
      step || tapped ? (lastReply as { language?: string } | null)?.language : undefined;
    const keep =
      before &&
      isLang(before) &&
      (tapped || DETAIL_STEPS.has(step ?? '') || !languageOf(input.text))
        ? before
        : null;
    const lang =
      keep ??
      replyLanguage(
        input.text,
        history.filter((turn) => turn.role === 'guest').map((turn) => turn.text ?? ''),
      );
    const photo: { outcome: PhotoOutcome | null } = { outcome: null };
    const answer = await this.decide(input, conversation, history, lang, photo);
    const needsHuman = Boolean(answer.handoff);
    const handoffReason = answer.handoff ? retailHandoffReason(answer.handoff) : null;
    const options = answer.options ?? [];
    const content = answer.content ?? null;

    const id = randomUUID().replace(/-/g, '');
    const createdAt = new Date();
    const payload = {
      intent: answer.intent,
      confidence: 1,
      needsHuman,
      handoffReason,
      provider: answer.provider ?? 'none',
      model: answer.model ?? 'retail-rules',
      modelCalls: answer.provider ? 1 : 0,
      language: lang,
      options,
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
      createdAt,
    };
    await this.messages.create({
      ...turn,
      hotelId: shop.id,
      conversationId: conversation.id,
      clientMessageId: input.clientMessageId ?? null,
    });
    await this.conversations.appendTurn(conversation.id, turn);

    // "Which product?" is about the next message only; anything else moves on.
    const asked = conversation.retail?.askedProductAt;
    const memory =
      answer.memory && 'askedProductAt' in answer.memory
        ? answer.memory
        : answer.memory || asked
          ? { ...answer.memory, askedProductAt: null }
          : null;
    if (memory) {
      await this.conversations.setRetailState(conversation.id, {
        ...(conversation.retail ?? EMPTY_STATE),
        ...memory,
      });
    }
    if (answer.ownerAttention) {
      await this.conversations.setOwnerAttention(
        conversation.id,
        (answer.attentionNote ?? input.text.trim()).slice(0, 300),
      );
    }
    if (handoffReason) {
      await this.conversations.setHandoff(conversation.id, { reason: handoffReason });
      await this.conversations.setBotPaused(conversation.id, true);
    }

    return {
      reply: answer.reply,
      decision: {
        reply: answer.reply,
        intent: answer.intent,
        confidence: 1,
        needsHuman,
        handoffReason,
        options,
      },
      outboundMessageId: id,
      intent: answer.intent,
      confidence: 1,
      needsHuman,
      sources: answer.sources ?? [],
      degraded: answer.degraded ?? [],
      provider: answer.provider ?? 'none',
      model: answer.model ?? 'retail-rules',
      knowledgeGapWorthy: answer.ownerAttention === true && !answer.attentionNote,
      inquiryId: null,
      content,
      link: null,
      ownerAttention: answer.ownerAttention === true,
      retail: {
        photoMatch: photo.outcome,
        judgeContext: answer.provider && answer.reply ? (answer.judgeContext ?? null) : null,
      },
      timings: {
        retrievalMs: 0,
        modelMs: answer.modelMs ?? 0,
        totalMs: Math.round(performance.now() - started),
      },
    };
  }

  private async decide(
    input: TurnInput,
    conversation: Conversation,
    history: StoredTurn[],
    lang: Lang,
    /** Filled in when a photo is searched. */
    photo: { outcome: PhotoOutcome | null } = { outcome: null },
  ): Promise<Answer> {
    const shop = input.hotel;
    const t = say(lang);
    const catalogue = await this.products.visible(shop.id);
    const memory = remember(conversation, catalogue);

    const match = matchProducts(input.text, catalogue);
    // A shared post of the shop's names its product, as a code would.
    const link = input.sharedPostId ? await this.posts.find(shop.id, input.sharedPostId) : null;
    const shared = link ? catalogue.find((item) => item.id === link.productId) : undefined;
    // A photo is read only when the words name no product.
    const seen =
      input.photo && !match.products.length && !shared && this.images?.enabled
        ? await this.readPhoto(shop.id, input.photo, photo)
        : null;
    const named =
      match.products.length === 1
        ? match.products[0]
        : (shared ?? (seen?.kind === 'sure' ? seen.product : null));
    const unknownPost = Boolean(input.sharedPostId) && !shared;
    const wrongCode = match.products.length ? null : unknownCode(input.text, catalogue);
    // A photo, a post or another code is not the product discussed before.
    const carried =
      match.products.length || shared || input.attachment || wrongCode ? null : memory.product;
    const product = named ?? carried;
    const asked = understand(
      match.products.length ? match.rest : input.text,
      product?.variants.map((variant) => variant.size),
      catalogue.filter((item) => item.typeInfo.custom).map((item) => item.typeInfo.label),
      product?.variants.map((variant) => variant.colour),
    );

    // 1. Things only a person can settle.
    if (asked.handoff && asked.handoff !== 'wants_to_order')
      return this.handOver(shop, asked.handoff, lang);

    // An order being taken, or starting.
    if (this.orders) {
      const step = orderTurn({
        text: input.text,
        cart: conversation.retail?.cart ?? null,
        product: named ?? carried,
        named,
        catalogue,
        wantsToOrder: asked.handoff === 'wants_to_order',
        policy: orderPolicyOf(shop),
        phone: conversation.channel === 'whatsapp' ? conversation.channelUserId : null,
        shop: shop.name,
        lang,
      });
      if (step) return this.ordering(shop, conversation, step, catalogue, lang);
    }
    if (asked.handoff) return this.handOver(shop, asked.handoff, lang);

    // 2. Bargaining: the price is fixed once, then it is the owner's call.
    if (asked.bargaining) {
      if (memory.fixedPriceSaid) return this.handOver(shop, 'bargaining', lang);
      return {
        reply: fixedPrice(product, lang),
        intent: 'rates',
        memory: { fixedPriceAt: new Date(), ...(product ? aboutProduct(product) : {}) },
      };
    }

    if (asked.greeting) return { reply: t.welcome(shop.name), intent: 'smalltalk' };
    if (asked.closing && !input.attachment && !shared)
      return { reply: t.closing(), intent: 'smalltalk' };

    // A photo like several products, or like none of them.
    if (seen?.kind === 'similar') {
      const answer = await this.list(
        shop,
        say(lang).photoSimilar(),
        seen.items.map((item) => item.product),
        lang,
      );
      return { ...answer, memory: { ...NO_SEARCH, productId: null, productAt: null } };
    }
    if (seen?.kind === 'none' && !asked.policy) {
      return {
        reply: t.photoNotFound(shop.name),
        intent: 'other',
        ownerAttention: true,
        attentionNote: 'Sent a photo that looks like none of the products.',
        memory: { productId: null, productAt: null },
      };
    }

    // 3. A code the shop does not have, or products described in words.
    if (wrongCode && !asked.policy) {
      return {
        reply: t.unknownCode(wrongCode),
        intent: 'other',
        memory: { productId: null, productAt: null, askedProductAt: new Date() },
      };
    }
    if (!match.products.length && !shared && !asked.policy && !input.attachment) {
      const found = await this.browse(shop.id, input.text, catalogue, carried, memory.search);
      if (found) return this.found(shop, found, lang);
    }

    // 4. A known product.
    if (match.products.length > 1) {
      const shown = match.products.slice(0, MAX_SIMILAR);
      return {
        reply: shown
          .map((item) => (isSoldOut(item) ? t.soldOut(title(item)) : priceLine(item, lang)))
          .join('\n'),
        intent: 'rates',
        memory: { ...NO_SEARCH, productId: null, productAt: null, askedProductAt: null },
      };
    }
    if (product && !asked.policy) {
      const answer = await this.aboutProduct(shop, product, asked, {
        named: named !== null,
        catalogue,
        firstMention: memory.product?.id !== product.id,
        lang,
      });
      if (answer) return { ...answer, memory: aboutProduct(product) };
    }

    // 5. A product question, but which product? Asked once, never guessed.
    if (
      !product &&
      !asked.policy &&
      (input.attachment || isProductQuestion(asked) || memory.askedProduct)
    ) {
      if (memory.askedProduct) return this.handOver(shop, 'product_unclear', lang);
      return {
        reply: input.attachment ? t.cannotSee() : t.askProduct(),
        intent: 'other',
        memory: { askedProductAt: new Date() },
        // The owner can link the post, so the next customer gets an answer.
        ...(unknownPost
          ? {
              ownerAttention: true,
              attentionNote: link
                ? `Shared a post whose product is hidden (post ${input.sharedPostId}). Open the product and turn on “Show to customers”.`
                : `Shared a post that is not linked to a product (post ${input.sharedPostId}). Link it from Products → Import from Instagram.`,
            }
          : {}),
      };
    }

    // 6. The shop's own information.
    const info = await this.fromShopInfo(input, product, history, lang, asked.shopQuestion);
    // "SAR-112 evlo? COD irukka?": the price is product data, so it is said
    // here; the model, which never states prices, answers the rest. The same
    // for the product being discussed ("idhu evlo?" after its card or photo).
    const answer =
      product && asked.mentionsPrice && asked.policy && !isSoldOut(product)
        ? { ...info, reply: `${priceLine(product, lang)}\n${info.reply}` }
        : info;
    return named ? { ...answer, memory: aboutProduct(named) } : answer;
  }

  /** A step of the order; on Send, the order goes to the shop. */
  private async ordering(
    shop: Hotel,
    conversation: Conversation,
    step: OrderReply,
    catalogue: CatalogueProduct[],
    lang: Lang,
  ): Promise<Answer> {
    const options = (buttons: OrderReply['buttons']) =>
      buttons.map((button) => ({ title: button.title, value: button.value, description: null }));
    if (!step.send || !step.cart || !this.orders) {
      return {
        reply: step.reply,
        intent: 'booking',
        options: options(step.buttons),
        memory: { cart: step.cart, ...NO_SEARCH },
      };
    }
    const t = orderText(lang);
    const sent = await this.orders.send({
      shop,
      cart: step.cart,
      catalogue,
      conversationId: conversation.id,
      channel: conversation.channel,
      language: lang,
      key: `${conversation.id}:${new Date(step.cart.updatedAt).getTime()}`,
    });
    if (sent.ok) {
      return {
        reply: t.sent(sent.order.code, shop.name, orderPolicyOf(shop).holdHours),
        intent: 'booking',
        memory: { cart: null },
      };
    }
    // Something sold out since it was added: say what, keep the rest.
    const gone = sent.gone.map((item) =>
      t.gone(`${item.name} (${[item.colour, item.size].filter(Boolean).join(' / ')})`),
    );
    if (!sent.kept.length) {
      return { reply: [...gone, t.empty()].join('\n'), intent: 'booking', memory: { cart: null } };
    }
    const cart = { ...step.cart, items: sent.kept, step: 'more', updatedAt: new Date() };
    return {
      reply: [...gone, itemLines(sent.kept), t.subtotal(rupees(subtotal(sent.kept)))].join('\n'),
      intent: 'booking',
      options: options([
        { title: t.buttons.checkout, value: 'Checkout' },
        { title: t.buttons.addMore, value: 'Add more' },
        { title: t.buttons.cancel, value: 'Cancel order' },
      ]),
      memory: { cart },
    };
  }

  /** By words, and again with meaning when the words leave room for it. */
  private async browse(
    shopId: string,
    text: string,
    catalogue: CatalogueProduct[],
    current: CatalogueProduct | null,
    search: string | null,
  ): Promise<Found | null> {
    const found = browse(text, catalogue, current, search);
    if (!this.search || !found?.open || found.items.length < 2) return found;
    // A narrowed search is about all it was found with.
    const query = found.search.split('\n').join('. ');
    const meaning = await this.search.meaning(shopId, query, catalogue);
    return meaning ? (browse(text, catalogue, current, search, meaning) ?? found) : found;
  }

  /** Products that fit a description; a single one is shown in full. */
  private async found(shop: Hotel, found: Found, lang: Lang): Promise<Answer> {
    const t = say(lang);
    const { items, exact, soldOut, unsure, colour, size, search, missing } = found;
    if (missing) {
      return {
        reply: nothingLine(missing, lang),
        intent: 'other',
        // Narrowing on from a budget or size that had nothing is still this search.
        memory:
          missing.rule === 'budget' || missing.rule === 'size'
            ? { productId: null, productAt: null, search, searchAt: new Date() }
            : { productId: null, productAt: null },
      };
    }
    if (exact && items.length === 1) {
      const [product] = items;
      const answer = colour || size ? stockLine(product, { colour, size }, lang) : '';
      return {
        ...(await this.card(shop, product, answer, lang, colour)),
        memory: aboutProduct(product),
      };
    }
    const shown = items.slice(0, exact ? MAX_FOUND : MAX_SIMILAR);
    const opener = exact
      ? t.found(shown.length, items.length)
      : soldOut
        ? `${t.soldOutIn(title(soldOut), wanted({ colour, size }))} ${t.similar()}`
        : unsure
          ? t.unsure(wanted({ colour, size }))
          : t.noMatch();
    return {
      ...(await this.list(shop, opener, shown, lang, colour)),
      memory: {
        productId: null,
        productAt: null,
        askedProductAt: null,
        search,
        searchAt: new Date(),
      },
    };
  }

  /** Null when the question is not about price, size, colour or stock. */
  private async aboutProduct(
    shop: Hotel,
    product: CatalogueProduct,
    asked: Understood,
    context: { named: boolean; catalogue: CatalogueProduct[]; firstMention: boolean; lang: Lang },
  ): Promise<Answer | null> {
    const { lang, named, catalogue, firstMention } = context;
    const clear =
      asked.price ||
      asked.sizes ||
      asked.colours ||
      asked.photos ||
      asked.size !== null ||
      asked.colour !== null ||
      asked.measurement !== null;
    // "Is the blouse included?" also says "is … available": those extra words
    // make it a question about details, not about stock.
    if (!clear && asked.unknown.length) return null;
    if (!clear && !asked.stock && !named) return null;

    if (isSoldOut(product)) return this.soldOut(shop, product, catalogue, lang);

    const lines: string[] = [];
    if (asked.measurement) {
      const chart = await this.products.chartFor(product);
      const advice = sizeAdvice(product, chart, asked.measurement, lang);
      if (!advice) {
        return { reply: say(lang).willCheck(shop.name), intent: 'other', ownerAttention: true };
      }
      lines.push(advice);
    } else if (asked.size || asked.colour) {
      lines.push(stockLine(product, asked, lang));
    } else if (asked.sizes || asked.colours) {
      lines.push(sizesLine(product, lang));
    } else if (asked.stock && !asked.price) {
      // The card below lists the sizes; without it, this line has to.
      lines.push(
        firstMention ? say(lang).inStock() : stockLine(product, { size: null, colour: null }, lang),
      );
    }

    const onlyNamed = named && !lines.length && !asked.price;
    if (firstMention || asked.photos || onlyNamed) {
      return this.card(shop, product, lines.join('\n'), lang, asked.colour);
    }
    if (asked.price) lines.unshift(priceLine(product, lang));
    return { reply: lines.join('\n'), intent: asked.price ? 'rates' : 'other' };
  }

  /** The product with its photo, so the customer sees it is the right one. */
  private async card(
    shop: Hotel,
    product: CatalogueProduct,
    answer: string,
    lang: Lang,
    colour: string | null = null,
  ): Promise<Answer> {
    const t = say(lang);
    const photo = (await this.products.photoUrls(shop.id, [product], colour)).get(product.id);
    const imageUrl = photo?.url ?? null;
    const note = photo?.otherColour ? t.otherPhoto() : '';
    const reply = [[answer, note].filter(Boolean).join(' '), cardText(product, lang)]
      .filter(Boolean)
      .join('\n\n');
    const buttons = [
      ...(this.orders && product.variants.some(isAvailable)
        ? [
            {
              id: productChoiceId('order', product.code),
              title: orderText(lang).buttons.order,
              value: `Order ${product.code}`,
            },
          ]
        : []),
      {
        id: productChoiceId('sizes', product.code),
        title: t.sizesButton,
        value: `Sizes ${product.code}`,
      },
      {
        id: productChoiceId('shop', product.code),
        title: t.shopButton,
        value: 'Talk to shop',
      },
    ];
    return {
      reply,
      intent: 'rates',
      options: buttons.map(({ title: label, value }) => ({
        title: label,
        value,
        description: null,
      })),
      content: imageUrl
        ? {
            kind: 'product',
            categoryId: product.type,
            categoryName: product.typeInfo.label,
            itemIds: [product.id],
            intro: reply,
            cards: [
              {
                id: product.id,
                itemId: product.id,
                title: product.name,
                subtitle: cardSubtitle(product),
                imageUrl,
                value: product.code,
                buttons,
              },
            ],
            images: [],
            document: null,
          }
        : null,
    };
  }

  private async soldOut(
    shop: Hotel,
    product: CatalogueProduct,
    catalogue: CatalogueProduct[],
    lang: Lang,
  ): Promise<Answer> {
    const t = say(lang);
    const similar = catalogue
      .filter(
        (item) =>
          item.id !== product.id && item.type === product.type && item.variants.some(isAvailable),
      )
      .slice(0, MAX_SIMILAR);
    if (!similar.length) return { reply: t.soldOut(title(product)), intent: 'other' };

    return this.list(shop, `${t.soldOut(title(product))} ${t.similar()}`, similar, lang);
  }

  /** Several products to choose from: cards, or lines of text without photos. */
  private async list(
    shop: Hotel,
    opener: string,
    items: CatalogueProduct[],
    lang: Lang,
    colour: string | null = null,
  ): Promise<Answer> {
    const photos = await this.products.photoUrls(shop.id, items, colour);
    const differs = [...photos.values()].some((photo) => photo.otherColour);
    const intro = differs ? `${opener}\n${say(lang).otherPhotos()}` : opener;
    const { type, typeInfo } = items[0];
    return {
      reply: `${intro}\n${items.map((item) => `• ${item.name} · ${cardSubtitle(item, colour)}`).join('\n')}`,
      intent: 'other',
      options: items.map((item) => ({ title: item.code, value: item.code, description: null })),
      content: {
        kind: 'category',
        categoryId: type,
        categoryName: typeInfo.label,
        itemIds: items.map((item) => item.id),
        intro,
        cards: items.map((item) => ({
          id: productChoiceId('show', item.code),
          itemId: item.id,
          title: item.name,
          subtitle: cardSubtitle(item, colour),
          imageUrl: photos.get(item.id)?.url ?? null,
          value: item.code,
        })),
        images: [],
        document: null,
      },
    };
  }

  /** The photo's match, or null when it could not be read (then: "send the code"). */
  private async readPhoto(
    shopId: string,
    photo: () => Promise<ImagePhoto | null>,
    seen: { outcome: PhotoOutcome | null },
  ): Promise<PhotoMatch | null> {
    seen.outcome = 'failed';
    // Only its size and type go to Langfuse, never the photo.
    const bytes = await observe('read-photo', 'span', {}, async (span) => {
      const read = await photo().catch(() => null);
      span.update(
        read
          ? { output: { bytes: read.bytes.length, mimeType: read.mimeType } }
          : { level: 'WARNING', statusMessage: 'The photo could not be downloaded.' },
      );
      return read;
    });
    const images = this.images;
    if (!bytes || !images) return null;
    const found = await observe('find-by-photo', 'retriever', {}, async (span) => {
      const result = await images.find(shopId, bytes);
      span.update(
        result.ok
          ? {
              output: {
                match: result.match.kind,
                top: result.ranked
                  .slice(0, 3)
                  .map((item) => ({ code: item.product.code, score: round3(item.score) })),
              },
              metadata: { thresholds: PHOTO_THRESHOLDS, timings: result.timings ?? null },
            }
          : { output: { match: result.reason }, level: 'WARNING' },
      );
      return result;
    });
    if (found.ok) seen.outcome = found.match.kind;
    return found.ok ? found.match : null;
  }

  private handOver(shop: Hotel, reason: OwnerReason, lang: Lang): Answer {
    return {
      reply: say(lang).handover(shop.name),
      intent: reason === 'complaint' ? 'complaint' : 'other',
      handoff: reason,
    };
  }

  private async fromShopInfo(
    input: TurnInput,
    product: CatalogueProduct | null,
    history: StoredTurn[],
    lang: Lang,
    /** The words only ask about the shop, so the model may not hand over. */
    onlyAsks: boolean,
  ): Promise<Answer> {
    const shop = input.hotel;
    const unanswered = (degraded: string[] = []): Answer => ({
      reply: say(lang).willCheck(shop.name),
      intent: 'other',
      ownerAttention: true,
      degraded,
    });

    let material = product ? productFacts(product) : '';
    let sources: TurnResult['sources'] = [];
    const degraded: string[] = [];
    try {
      const found = await this.retrieval.search(shop.id, input.text.trim(), { limit: 6 });
      sources = found.chunks.map((chunk) => ({ title: chunk.sourceTitle, type: chunk.sourceType }));
      material = [
        material,
        ...found.overrides.map((notice) => `NOTICE: ${notice.title}\n${notice.body}`),
        ...found.chunks.map((chunk) => `${chunk.sourceTitle}\n${chunk.content}`),
      ]
        .filter(Boolean)
        .join('\n\n');
    } catch (error) {
      this.logger.warn(`Shop info search failed for ${shop.slug}: ${(error as Error).message}`);
      degraded.push('retrieval_unavailable');
    }
    if (!material.trim()) return unanswered(degraded);

    const willCheckRest = say(lang).willCheckRest(shop.name);
    const started = performance.now();
    try {
      const { value, completion } = await observe(
        'answer-shop-info',
        'agent',
        { input: input.text },
        async (span) => {
          const result = await completeStructured({
            model: this.models,
            ...buildShopPrompt({
              shopName: shop.name,
              lang,
              material,
              message: input.text,
              history: modelHistory(history),
              // Room for the sentence that may be added below.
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
      if (value.needsOwner && !onlyAsks)
        return { ...this.handOver(shop, 'customer_asked', lang), ...used };
      if (value.answered === 'none' || !value.reply) return { ...unanswered(degraded), ...used };
      if (!numbersAreKnown(value.reply, material)) {
        this.logger.warn(`Reply for ${shop.slug} had a number the shop never wrote; not sent`);
        return { ...unanswered([...degraded, 'unknown_number']), ...used };
      }
      const half = value.answered === 'some';
      return {
        reply: half ? `${value.reply} ${willCheckRest}` : value.reply,
        intent: 'policy',
        ownerAttention: half,
        sources,
        degraded,
        judgeContext: material,
        ...used,
      };
    } catch (error) {
      this.logger.warn(`Shop info answer failed for ${shop.slug}: ${(error as Error).message}`);
      return unanswered([...degraded, 'model_unavailable']);
    }
  }
}

type StoredTurn = Conversation['messages'][number];

/** Order questions whose answers are details, not words. */
const DETAIL_STEPS = new Set(['name', 'phone', 'address', 'pin']);

export const EMPTY_STATE: RetailState = {
  productId: null,
  productAt: null,
  askedProductAt: null,
  fixedPriceAt: null,
  search: null,
  searchAt: null,
  cart: null,
};

const NO_SEARCH = { search: null, searchAt: null } satisfies Partial<RetailState>;

/** A product was understood, so the next unclear question may be asked again. */
const aboutProduct = (product: CatalogueProduct): Partial<RetailState> => ({
  ...NO_SEARCH,
  productId: product.id,
  productAt: new Date(),
  askedProductAt: null,
});

/** What is still true from earlier messages of this chat session. */
function remember(conversation: Conversation, catalogue: CatalogueProduct[]): Memory {
  const state = conversation.retail;
  const since = Math.max(Date.now() - CONTEXT_MS, conversation.sessionStartedAt?.getTime() ?? 0);
  const recent = (at: Date | null | undefined) => Boolean(at && at.getTime() >= since);
  return {
    product:
      (recent(state?.productAt) && catalogue.find((item) => item.id === state?.productId)) || null,
    // Asked before the owner stepped in: the owner has answered since.
    askedProduct:
      recent(state?.askedProductAt) &&
      (state?.askedProductAt?.getTime() ?? 0) >= (conversation.handoff?.resumedAt?.getTime() ?? 0),
    fixedPriceSaid: recent(state?.fixedPriceAt),
    search: (recent(state?.searchAt) && state?.search) || null,
  };
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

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

function isProductQuestion(asked: Understood): boolean {
  if (
    asked.price ||
    asked.sizes ||
    asked.colours ||
    asked.photos ||
    asked.size ||
    asked.colour ||
    asked.measurement ||
    asked.productWord
  ) {
    return true;
  }
  return asked.stock && !asked.unknown.length;
}

/** Details the owner typed. Price and stock are left out on purpose. */
function productFacts(product: CatalogueProduct): string {
  const { label, fields } = product.typeInfo;
  const attributes = readAttributes(product.attributes);
  return [
    `PRODUCT BEING DISCUSSED: ${title(product)}`,
    `Type: ${label}`,
    ...fields.flatMap((field) =>
      attributes[field.key] ? [`${field.label}: ${attributes[field.key]}`] : [],
    ),
    product.description,
  ]
    .filter(Boolean)
    .join('\n');
}
