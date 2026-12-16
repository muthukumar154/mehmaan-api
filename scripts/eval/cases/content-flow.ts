import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../../src/auth/request-context';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import type { OutboundInteractive } from '../../../src/channels/channel.types';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { sendJobSchema } from '../../../src/channels/jobs';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { ChannelSendService } from '../../../src/channels/send.service';
import { ConfigService } from '../../../src/config/config.service';
import { ContentService } from '../../../src/content/content.service';
import { ContentFileCleanupService } from '../../../src/content/file-cleanup.service';
import { LocalDiskStorage } from '../../../src/content/storage/local-disk.storage';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import type { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { InstagramChannelAdapter } from '../../../src/instagram/adapter';
import {
  INSTAGRAM_SEND_JOB,
  instagramToInboundTurn,
  type InstagramInboundJobPayload,
} from '../../../src/instagram/jobs';
import {
  InstagramApiError,
  type InstagramCall,
  type InstagramProfile,
  type InstagramRichMessage,
  type InstagramTransport,
} from '../../../src/instagram/transport';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type {
  CompletionRequest,
  CompletionResult,
  ModelService,
} from '../../../src/llm/model.service';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ContentRepository } from '../../../src/prisma/mongo/repositories/content.repository';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import {
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import type { BookingService } from '../../../src/booking/booking.service';
import { assert, assertEqual } from '../assert';

/**
 * Structured content end to end: catalogue CRUD with its knowledge mirror,
 * files on disk, a guest browsing on Instagram (cards, a tap, the item photo
 * and menu link) with no model call, the text fallback when cards are
 * rejected, and the unused-file sweep.
 */

type Sent = {
  kind: string;
  body?: string;
  mid: string;
  rich?: InstagramRichMessage;
  interactive?: OutboundInteractive;
};

class FakeTransport implements InstagramTransport {
  readonly sent: Sent[] = [];
  rejectRich = false;

  private push(entry: Omit<Sent, 'mid'>): string {
    const mid = `mid.cf.${this.sent.length + 1}`;
    this.sent.push({ ...entry, mid });
    return mid;
  }

  sendText(_call: InstagramCall, body: string): Promise<string | null> {
    return Promise.resolve(this.push({ kind: 'text', body }));
  }

  sendInteractive(_call: InstagramCall, message: OutboundInteractive): Promise<string | null> {
    return Promise.resolve(
      this.push({ kind: message.kind, body: message.body, interactive: message }),
    );
  }

  sendRich(_call: InstagramCall, message: InstagramRichMessage): Promise<string | null> {
    if (this.rejectRich) {
      this.rejectRich = false;
      return Promise.reject(new InstagramApiError('Invalid parameter', 400, 100));
    }
    return Promise.resolve(this.push({ kind: message.kind, rich: message }));
  }

  senderAction(): Promise<void> {
    return Promise.resolve();
  }

  profile(): Promise<InstagramProfile | null> {
    return Promise.resolve(null);
  }
}

class CountingModel {
  readonly requests: CompletionRequest[] = [];
  complete(request: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(request);
    return Promise.resolve({
      text: JSON.stringify({
        reply: 'Parking is free for guests.',
        intent: 'amenities',
        confidence: 0.9,
        needsHuman: false,
        handoffReason: null,
        askedQuestion: null,
        booking: null,
        options: [],
      }),
      provider: 'fake',
      model: 'scripted-content',
      latencyMs: 1,
      fallbacks: 0,
    });
  }
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PDF = Buffer.from('%PDF-1.7\nmenu\n');

export const contentFlowCase = {
  name: 'content-flow',
  async run() {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }
    process.env.EMBEDDING_PROVIDER = 'fake';
    process.env.APP_BASE_URL = 'https://media.eval.example';
    const uploadDir = await mkdtemp(join(tmpdir(), 'mehmaan-content-'));
    process.env.UPLOAD_DIR = uploadDir;

    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
    const knowledge = new KnowledgeRepository();
    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const jobs = new OutboxJobRepository();
    const repo = new ContentRepository();
    const storage = new LocalDiskStorage(config);
    const content = new ContentService(
      repo,
      hotels,
      new IngestionService(knowledge, embeddings),
      config,
    );
    const model = new CountingModel();

    const turns = new ConversationTurnService(
      conversations,
      messages,
      new RetrievalService(knowledge, embeddings),
      model as unknown as ModelService,
      { capture: () => Promise.resolve(null) } as unknown as BookingService,
      undefined,
      content,
    );
    const transport = new FakeTransport();
    const adapters = new ChannelAdapterRegistry();
    adapters.register(
      new InstagramChannelAdapter(transport, {
        instagram: () => Promise.resolve({ token: 't', expiresAt: null, neverExpires: true }),
      } as unknown as HotelSecretService),
    );
    const sendService = new ChannelSendService(messages, conversations, hotels, adapters);
    const inbound = new ChannelInboundService(
      hotels,
      conversations,
      messages,
      new LeadRepository(),
      new KnowledgeGapRepository(),
      new WebhookEventRepository(),
      new ChannelOutboundService(messages, conversations, jobs),
      turns,
      adapters,
    );

    const stamp = Date.now();
    const slug = `content-${stamp}`;
    const accountId = `1786${stamp}`;
    const guest = `557${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Content Eval',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Content Eval Hotel',
      timezone: 'Asia/Kolkata',
      persona: {
        agentName: 'Asha',
        tone: 'warm',
        greeting: null,
        signOff: null,
        welcomeImageUrl: null,
        defaultLocale: 'en',
        locales: ['en'],
        useEmoji: false,
      },
      provider: { type: 'none', defaultRoomId: null, showPrices: false },
      contact: { phone: null, whatsapp: null, email: null, website: null },
      channel: {
        whatsappEnabled: false,
        whatsappDisplayName: null,
        whatsappPhoneNumberId: null,
        instagramEnabled: true,
        instagramAccountId: accountId,
        instagramUsername: 'content.hotel',
      },
    });
    const otherHotelId = randomUUID().replace(/-/g, '');

    const upload = async (hotelId: string, kind: 'image' | 'pdf', bytes: Buffer, name: string) => {
      const file = await repo.createFile({
        hotelId,
        kind,
        mimeType: kind === 'pdf' ? 'application/pdf' : 'image/jpeg',
        size: bytes.length,
        originalName: name,
        storageKey: '',
      });
      const key = `${hotelId}/${file.id}.${kind === 'pdf' ? 'pdf' : 'jpg'}`;
      await storage.put(key, bytes);
      await repo.setStorageKey(file.id, key);
      return file;
    };

    let seq = 0;
    const dm = (text: string, choiceId: string | null = null): InstagramInboundJobPayload => ({
      hotelId: hotel.id,
      accountId,
      userId: guest,
      mid: `mid.in.${stamp}.${(seq += 1)}`,
      receivedAt: new Date().toISOString(),
      kind: 'text',
      text,
      mediaType: null,
      rawType: choiceId ? 'postback' : 'text',
      choiceId,
    });
    const say = async (text: string, choiceId: string | null = null) => {
      const before = transport.sent.length;
      await inbound.handle(instagramToInboundTurn(dm(text, choiceId)));
      const due = (await jobs.listDue(100)).filter(
        (job) =>
          job.type === INSTAGRAM_SEND_JOB &&
          (job.payload as { hotelId?: string }).hotelId === hotel.id,
      );
      for (const job of due) {
        await sendService.handle(sendJobSchema.parse(job.payload));
        await jobs.complete(job.id);
      }
      return transport.sent.slice(before);
    };

    try {
      // ── Catalogue CRUD
      const dining = await content.createCategory(hotel.id, { name: 'Restaurants' });
      assertEqual(dining.slug, 'restaurants', 'slug from the name');
      let duplicate = false;
      await content
        .createCategory(hotel.id, { name: 'restaurants' })
        .catch(() => (duplicate = true));
      assert(duplicate, 'duplicate category name refused');

      const neemPhoto = await upload(hotel.id, 'image', JPEG, 'neem.jpg');
      const neemMenu = await upload(hotel.id, 'pdf', PDF, 'neem-menu.pdf');
      const tulsiPhoto = await upload(hotel.id, 'image', JPEG, 'tulsi.jpg');
      const foreign = await upload(otherHotelId, 'image', JPEG, 'other.jpg');
      const orphan = await upload(hotel.id, 'image', JPEG, 'orphan.jpg');

      let refused = false;
      await content
        .createItem(hotel, dining.id, {
          title: 'Stolen',
          shortDescription: 'x',
          assets: [{ fileId: foreign.id, kind: 'image' }],
        })
        .catch(() => (refused = true));
      assert(refused, "another hotel's file cannot be attached");

      const neem = await content.createItem(hotel, dining.id, {
        title: 'Neem Restaurant',
        shortDescription: 'All-day dining, Indian and continental',
        details: 'Neem is open 7 am to 11 pm. Pure vegetarian kitchen.',
        assets: [
          { fileId: neemPhoto.id, kind: 'image' },
          { fileId: neemMenu.id, kind: 'pdf', caption: 'Neem menu' },
        ],
      });
      const tulsi = await content.createItem(hotel, dining.id, {
        title: 'Tulsi Restaurant',
        shortDescription: 'Rooftop grill and bar',
        details: 'Dinner from 7 pm.',
        assets: [{ fileId: tulsiPhoto.id, kind: 'image' }],
      });
      assertEqual(
        (await repo.findFile(neemPhoto.id))?.status,
        'linked',
        'attached file marked linked',
      );

      const mirrored = await knowledge.latestSource(hotel.id, `content.${neem.id}`);
      assert(mirrored?.active, 'item mirrored into the knowledge base');
      assertEqual(mirrored?.type, 'dining', 'mirror typed from the category');

      const view = await content.view(hotel.id);
      assertEqual(view.categories[0].items.length, 2, 'view lists items');
      assert(
        view.categories[0].items[0].assets[0].url?.startsWith('https://media.eval.example/media/'),
        'asset URL is public',
      );

      const stream = await storage.stream(`${hotel.id}/${neemMenu.id}.pdf`);
      assert(stream, 'stored file can be read back');
      stream?.destroy();

      const preview = await content.preview(hotel, 'show me your restaurants');
      assertEqual(preview.matched, true, 'preview matches');

      // ── Guest on Instagram: browse → cards, no model call
      const browse = await say('Show me your restaurants');
      assertEqual(model.requests.length, 0, 'catalogue answer used no model');
      assertEqual(browse.map((s) => s.kind).join(','), 'text,cards', 'intro text then cards');
      assertEqual(
        browse[1].rich?.kind === 'cards' ? browse[1].rich.cards.length : 0,
        2,
        'one card per item',
      );
      const conversation = await conversations.findByChannelIdentity(hotel.id, 'instagram', guest);
      assert(conversation, 'conversation exists');
      const stored = (await messages.listByConversation(conversation.id)).find(
        (m) => m.role === 'agent',
      );
      const payload = stored?.payload as {
        content?: { kind?: string };
        interactive?: { kind?: string };
        route?: { source?: string };
        modelCalls?: number;
      };
      assertEqual(payload.content?.kind, 'category', 'content stored on the message');
      assertEqual(payload.interactive?.kind, 'cards', 'card taps stored');
      assertEqual(payload.route?.source, 'content', 'route marked content');
      assertEqual(payload.modelCalls, 0, 'zero model calls recorded');

      // ── Tap the first card → the item, photo then text then menu link
      const tap = await say('Explore', 'c1');
      assertEqual(model.requests.length, 0, 'tap answered from the catalogue too');
      assertEqual(tap.map((s) => s.kind).join(','), 'image,text,cta_url', 'photo, text, menu link');
      assert(tap[1].body?.startsWith('Neem Restaurant'), 'item text sent');
      assert(
        tap[2].interactive?.kind === 'cta_url' &&
          tap[2].interactive.cta.url.endsWith('/neem-menu.pdf'),
        'menu link points at the PDF',
      );

      // ── Not a catalogue question → the agents
      const agent = await say('Is parking free?');
      assertEqual(model.requests.length, 1, 'other questions reach the model');
      assertEqual(agent.at(-1)?.body, 'Parking is free for guests.', 'agent reply sent');

      // ── Cards rejected → the same answer as quick replies
      transport.rejectRich = true;
      const fallback = await say('restaurants');
      assertEqual(
        fallback.map((s) => s.kind).join(','),
        'text,buttons',
        'rejected cards fall back to choices',
      );
      assert(fallback[1].body?.includes('• Neem Restaurant'), 'fallback carries the full list');

      // ── Disable and delete keep the knowledge mirror in step
      await content.updateItem(hotel, tulsi.id, { enabled: false });
      assertEqual(
        (await knowledge.latestSource(hotel.id, `content.${tulsi.id}`))?.active ?? false,
        false,
        'disabled item leaves the knowledge base',
      );
      const single = await content.preview(hotel, 'restaurants');
      assert(
        single.matched && single.content.cards.length === 1,
        'disabled item no longer offered',
      );

      // ── Unused files are swept, linked ones kept
      const swept = await new ContentFileCleanupService(repo, storage).sweep(
        new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000),
      );
      assert(swept.removed >= 1, 'unused upload removed');
      assertEqual(await repo.findFile(orphan.id), null, 'orphan upload gone');
      assert(await repo.findFile(neemPhoto.id), 'linked photo kept');

      const deleted = await content.deleteCategory(hotel, dining.id);
      assertEqual(deleted.items, 2, 'category delete removes its items');
      assertEqual(
        (await knowledge.latestSource(hotel.id, `content.${neem.id}`))?.active ?? false,
        false,
        'deleted items leave the knowledge base',
      );
    } finally {
      await mongoClient.contentItem.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.contentCategory.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.storedFile.deleteMany({
        where: { hotelId: { in: [hotel.id, otherHotelId] } },
      });
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.lead.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.knowledgeGap.deleteMany({ where: { hotelId: hotel.id } });
      const leftover = await mongoClient.outboxJob.findMany({
        where: { type: INSTAGRAM_SEND_JOB, status: 'pending' },
      });
      const ids = leftover
        .filter((job) => (job.payload as { hotelId?: string }).hotelId === hotel.id)
        .map((job) => job.id);
      if (ids.length) await mongoClient.outboxJob.deleteMany({ where: { id: { in: ids } } });
      await knowledge.deleteHotelData(hotel.id).catch(() => undefined);
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
      await rm(uploadDir, { recursive: true, force: true });
      delete process.env.UPLOAD_DIR;
      delete process.env.APP_BASE_URL;
    }
  },
};
