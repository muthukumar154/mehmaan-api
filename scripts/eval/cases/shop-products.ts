import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ConfigService } from '../../../src/config/config.service';
import type { Conversation, Hotel } from '../../../src/generated/prisma-mongo';
import { HOTEL_DEFAULTS } from '../../../src/hotels/hotel-defaults';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { ModelService } from '../../../src/llm/model.service';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ContentRepository } from '../../../src/prisma/mongo/repositories/content.repository';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { ProductRepository } from '../../../src/prisma/mongo/repositories/product.repository';
import { InstagramPostRepository } from '../../../src/prisma/mongo/repositories/instagram-post.repository';
import { ProductsService, type ProductInput } from '../../../src/retail/products/products.service';
import { RetailTurnService } from '../../../src/retail/retail-turn.service';
import { assert, assertEqual } from '../assert';

/**
 * A shop on real databases: what the unit tests' in-memory repositories cannot
 * show. Codes stay unique when products are added at once, the assistant's
 * memory survives between messages, and product photos are not cleaned up.
 */

const newId = () => randomUUID().replace(/-/g, '');

const input = (overrides: Partial<ProductInput> = {}): ProductInput => ({
  type: 'kurti',
  name: 'Blue Anarkali',
  description: null,
  price: 145_000,
  offerPrice: 129_900,
  photoFileIds: [],
  photoColours: [],
  attributes: {},
  sizeChart: [],
  active: true,
  variants: [
    { colour: '', size: 'M' },
    { colour: '', size: 'XL', count: 2 },
  ],
  ...overrides,
});

export const shopProductsCase = {
  name: 'shop-products',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim() || !process.env.KB_DATABASE_URL?.trim()) {
      console.log('  skipped: MONGODB_URL or KB_DATABASE_URL is not set');
      return;
    }
    const config = new ConfigService();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const files = new ContentRepository();
    const knowledge = new KnowledgeRepository();
    const embeddings = new EmbeddingsService(config);
    const products = new ProductsService(new ProductRepository(), files, config);
    const turns = new RetailTurnService(
      conversations,
      messages,
      products,
      new RetrievalService(knowledge, embeddings),
      new ModelService(config),
      new InstagramPostRepository(),
    );

    const shop = {
      ...HOTEL_DEFAULTS,
      id: `shop-eval-${newId()}`,
      slug: 'shop-eval',
      name: 'Meena Fashions',
      industry: 'retail',
    } as unknown as Hotel;
    const other = { id: `shop-eval-${newId()}` };
    const photo = await files.createFile({
      hotelId: shop.id,
      kind: 'image',
      mimeType: 'image/jpeg',
      size: 1,
      originalName: 'a.jpg',
      storageKey: 'eval/a.jpg',
    });

    try {
      const first = await products.create(shop, input({ photoFileIds: [photo.id] }));
      const added = await Promise.all(
        ['Two', 'Three', 'Four'].map((name) => products.create(shop, input({ name }))),
      );
      const codes = [first, ...added]
        .map((product) => product.code)
        .sort()
        .join(' ');
      assertEqual(
        codes,
        'KUR-101 KUR-102 KUR-103 KUR-104',
        'adding at once gives every product its own code',
      );
      assertEqual((await products.visible(other.id)).length, 0, 'another shop sees none of them');

      const unused = await files.listUnusedFiles(new Date(Date.now() + 60_000));
      assert(
        !unused.some((file) => file.id === photo.id),
        'the cleanup job keeps the photo of a product',
      );

      await new IngestionService(knowledge, embeddings).ingest({
        hotelId: shop.id,
        externalKey: 'cod',
        title: 'Cash on delivery',
        type: 'policies',
        body: 'Cash on delivery (COD) is available for orders up to ₹3,000.',
      } as never);

      const conversation = await conversations.ensure({
        hotelId: shop.id,
        channel: 'whatsapp',
        channelUserId: '919800000001',
        contact: { phone: '919800000001', name: 'Asha', locale: 'en' },
      });
      const current = async () => (await conversations.findById(conversation.id)) as Conversation;
      const send = async (text: string) => {
        const inbound = {
          id: newId(),
          direction: 'inbound' as const,
          role: 'guest' as const,
          type: 'text',
          text,
          payload: null,
          createdAt: new Date(),
        };
        await messages.create({ ...inbound, hotelId: shop.id, conversationId: conversation.id });
        await conversations.appendTurn(conversation.id, inbound as never);
        const result = await turns.run({
          hotel: shop,
          conversation: await current(),
          text,
          inboundMessageId: inbound.id,
        });
        return { ...result, reply: result.reply ?? '' };
      };

      const card = await send('KUR-101');
      assert(card.reply.includes('₹1,299'), 'a code is answered with the saved price');
      assertEqual(card.content?.kind, 'product', 'and with the photo card');
      assertEqual((await current()).retail?.productId, first.id, 'the product is remembered');

      const xl = first.variants.find((variant) => variant.size === 'XL');
      const stock = await send('XL iruka?');
      assert(stock.reply.includes('2 dhaan'), 'a follow-up uses the remembered product');
      await products.setStock(shop, first.id, [{ variantId: xl?.id ?? '', inStock: false }]);
      const gone = await send('XL iruka?');
      assert(!gone.reply.includes('Iruku, XL'), 'a stock change counts from the next message');

      const cod = await send('Is COD available?');
      assert(cod.reply.includes('₹3,000'), "shop questions use the shop's own text");
      assertEqual((await current()).ownerAttention, null, 'an answered question needs no owner');

      const trust = await send('Do you stitch falls?');
      assert(!trust.needsHuman, 'an unknown answer does not silence the assistant');
      assertEqual(
        (await current()).ownerAttention?.question,
        'Do you stitch falls?',
        'it is left for the owner',
      );

      await conversations.ensure({
        hotelId: shop.id,
        channel: 'whatsapp',
        channelUserId: '919800000002',
        contact: { phone: '919800000002', name: 'Ravi', locale: 'en' },
      });
      const waiting = await conversations.listForHotel(shop.id, { status: 'waiting_human' });
      assertEqual(
        waiting.conversations.map((item) => item.id).join(),
        conversation.id,
        '"Needs you" lists that chat and not the others',
      );
      const counts = await conversations.overviewCounts(shop.id, new Date(0));
      assertEqual(counts.waitingHuman, 1, 'the sidebar counts the same chats');

      await send('Talk to shop');
      assertEqual((await current()).botPaused, true, 'a handover silences the assistant');
      await conversations.resumeBot(conversation.id);
      const resumed = await current();
      assert(
        !resumed.botPaused &&
          resumed.status === 'active' &&
          !resumed.handoff?.reason &&
          !resumed.ownerAttention,
        'turning it back on clears the handover and the question',
      );
      assertEqual(resumed.retail?.productId, first.id, 'and keeps the product');
    } finally {
      const where = { hotelId: { in: [shop.id, other.id] } };
      await mongoClient.productVariant.deleteMany({ where });
      await mongoClient.product.deleteMany({ where });
      await mongoClient.message.deleteMany({ where });
      await mongoClient.conversation.deleteMany({ where });
      await mongoClient.storedFile.deleteMany({ where });
      await knowledge.deleteHotelData(shop.id);
    }
  },
};
