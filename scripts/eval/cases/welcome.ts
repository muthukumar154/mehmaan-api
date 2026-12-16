import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import type { OutboundInteractive } from '../../../src/channels/channel.types';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { sendJobSchema } from '../../../src/channels/jobs';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { planRich } from '../../../src/channels/rich';
import { ChannelSendService } from '../../../src/channels/send.service';
import {
  BOOK_A_ROOM,
  documentLabel,
  welcomeMessage,
  welcomeOptions,
} from '../../../src/channels/welcome';
import { ContentService } from '../../../src/content/content.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { ContentRepository } from '../../../src/prisma/mongo/repositories/content.repository';
import { ConfigService } from '../../../src/config/config.service';
import { checkUpload } from '../../../src/content/files';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import type { Hotel } from '../../../src/generated/prisma-mongo';
import type { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { INSTAGRAM_RICH_LIMITS, InstagramChannelAdapter } from '../../../src/instagram/adapter';
import {
  INSTAGRAM_SEND_JOB,
  instagramToInboundTurn,
  type InstagramInboundJobPayload,
} from '../../../src/instagram/jobs';
import {
  instagramRichPayload,
  type InstagramCall,
  type InstagramProfile,
  type InstagramRichMessage,
  type InstagramTransport,
} from '../../../src/instagram/transport';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type { CompletionResult, ModelService } from '../../../src/llm/model.service';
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
import { WHATSAPP_RICH_LIMITS } from '../../../src/whatsapp/adapter';
import { buildInteractivePayload, buildRichPayload } from '../../../src/whatsapp/transport';
import { assert, assertEqual } from '../assert';

/**
 * The welcome message: video uploads, what the welcome is built from, how
 * each channel sends its media, and a new Instagram guest end to end (the
 * welcome first, "hi" answered by the welcome alone, never sent twice).
 */

type Sent = {
  kind: string;
  body?: string;
  rich?: InstagramRichMessage;
  interactive?: OutboundInteractive;
};

class FakeTransport implements InstagramTransport {
  readonly sent: Sent[] = [];
  private push(entry: Sent): string {
    this.sent.push(entry);
    return `mid.wel.${this.sent.length}`;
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
  calls = 0;
  complete(): Promise<CompletionResult> {
    this.calls += 1;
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
      model: 'scripted-welcome',
      latencyMs: 1,
      fallbacks: 0,
    });
  }
}

const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(16),
]);
const MOV = Buffer.concat([
  Buffer.from([0, 0, 0, 0x14]),
  Buffer.from('ftypqt  '),
  Buffer.alloc(16),
]);

function persona(extra: Partial<Hotel['persona']> = {}): Hotel['persona'] {
  return {
    agentName: 'Asha',
    tone: 'warm',
    greeting: null,
    signOff: null,
    welcomeImageUrl: null,
    welcomeEnabled: null,
    welcomeMedia: null,
    defaultLocale: 'en',
    locales: ['en'],
    useEmoji: false,
    ...extra,
  };
}

export const welcomeCase = {
  name: 'welcome',
  async run() {
    // ── Uploads: MP4 only where video is allowed
    const video = checkUpload(MP4, 'video/mp4', ['image', 'video', 'pdf']);
    assert(
      video.ok && video.file.kind === 'video' && video.file.extension === 'mp4',
      'MP4 accepted for the welcome',
    );
    assert(!checkUpload(MP4, 'video/mp4').ok, 'catalogue uploads still refuse video');
    assert(!checkUpload(MOV, 'video/mp4', ['image', 'video', 'pdf']).ok, 'QuickTime .mov refused');
    assertEqual(
      documentLabel('hotel-brochure_2027.pdf'),
      'Hotel brochure 2027',
      'PDF label from its name',
    );

    // ── What the welcome is built from
    const url = (fileId: string, name: string) => `https://media.example/media/${fileId}/${name}`;
    const base = { name: 'Pilot Hotel', persona: persona() } as unknown as Hotel;
    assertEqual(welcomeMessage(base, url), null, 'off unless switched on');
    const plain = welcomeMessage({ ...base, persona: persona({ welcomeEnabled: true }) }, url);
    assertEqual(
      plain?.text,
      "Hi! I'm Asha, the virtual assistant for Pilot Hotel. How can I help with your stay?",
      'default text without a greeting',
    );
    assertEqual(plain?.payload.content, undefined, 'no media, no content');
    const withVideo = welcomeMessage(
      {
        ...base,
        persona: persona({
          welcomeEnabled: true,
          greeting: 'Namaste! Welcome to Pilot Hotel.',
          welcomeMedia: { fileId: 'f1', kind: 'video', name: 'tour.mp4' },
        }),
      },
      url,
    );
    assertEqual(withVideo?.text, 'Namaste! Welcome to Pilot Hotel.', 'greeting is the text');
    const content = withVideo!.payload.content!;
    assertEqual(content.video?.url, 'https://media.example/media/f1/tour.mp4', 'video link');

    // ── Each channel: WhatsApp captions the video; Instagram sends it, then the text
    const wa = planRich(content, withVideo!.text, WHATSAPP_RICH_LIMITS);
    assertEqual(wa?.messages.length, 1, 'WhatsApp: one message');
    assertEqual(wa?.messages[0].kind, 'video', 'WhatsApp: a video');
    const waBody = buildRichPayload(
      '9199',
      wa!.messages[0] as Parameters<typeof buildRichPayload>[1],
    );
    assertEqual(waBody.type, 'video', 'Graph type video');
    assertEqual(
      (waBody.video as { caption?: string }).caption,
      'Namaste! Welcome to Pilot Hotel.',
      'caption is the welcome text',
    );
    const ig = planRich(content, withVideo!.text, INSTAGRAM_RICH_LIMITS);
    assertEqual(
      ig?.messages.map((part) => part.kind).join(','),
      'video,text',
      'Instagram: video then text',
    );
    assertEqual(
      JSON.stringify(instagramRichPayload(ig!.messages[0] as InstagramRichMessage)),
      JSON.stringify({ attachment: { type: 'video', payload: { url: content.video!.url } } }),
      'Instagram video attachment',
    );

    // ── Buttons: Book a room, then the catalogue categories
    const options = welcomeOptions([
      'Restaurants',
      'Spa & Wellness Experiences',
      'restaurants',
      ' ',
    ]);
    assertEqual(
      options.map((option) => option.title).join('|'),
      'Book a room|Restaurants|Spa & Wellness…',
      'Book a room first, long titles clipped, duplicates dropped',
    );
    assertEqual(
      options[2].value,
      'Spa & Wellness Experiences',
      'a tap sends the full category name',
    );
    assertEqual(
      welcomeOptions(Array.from({ length: 20 }, (_, i) => `Category ${i + 1}`)).length,
      10,
      'at most 9 categories (a WhatsApp list holds 10 rows)',
    );
    const headerBody = buildInteractivePayload('9199', {
      kind: 'buttons',
      body: 'Welcome!',
      options: [{ id: 'o1', title: 'Book a room', value: BOOK_A_ROOM.value }],
      header: { kind: 'image', url: 'https://media.example/media/f1/lobby.jpg' },
    });
    assertEqual(
      JSON.stringify((headerBody.interactive as { header?: unknown }).header),
      JSON.stringify({
        type: 'image',
        image: { link: 'https://media.example/media/f1/lobby.jpg' },
      }),
      'WhatsApp buttons carry the photo as header',
    );
    const pdfHeader = buildInteractivePayload('9199', {
      kind: 'buttons',
      body: 'Welcome!',
      options: [{ id: 'o1', title: 'Book a room', value: BOOK_A_ROOM.value }],
      header: { kind: 'document', url: 'https://media.example/media/f2/b.pdf', filename: 'b.pdf' },
    });
    assertEqual(
      JSON.stringify((pdfHeader.interactive as { header?: unknown }).header),
      JSON.stringify({
        type: 'document',
        document: { link: 'https://media.example/media/f2/b.pdf', filename: 'b.pdf' },
      }),
      'a PDF header keeps its file name',
    );

    // ── A new guest end to end
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  end-to-end skipped: MONGODB_URL is not set');
      return;
    }
    process.env.EMBEDDING_PROVIDER = 'fake';
    process.env.APP_BASE_URL = 'https://media.eval.example';
    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
    const hotels = new HotelRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const jobs = new OutboxJobRepository();
    const model = new CountingModel();
    const knowledge = new KnowledgeRepository();
    const catalogue = new ContentService(
      new ContentRepository(),
      hotels,
      new IngestionService(knowledge, embeddings),
      config,
    );
    const turns = new ConversationTurnService(
      conversations,
      messages,
      new RetrievalService(knowledge, embeddings),
      model as unknown as ModelService,
      { capture: () => Promise.resolve(null) } as unknown as BookingService,
      undefined,
      catalogue,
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
      undefined,
      config,
      catalogue,
    );

    const stamp = Date.now();
    const accountId = `1787${stamp}`;
    const organization = await new OrganizationRepository().create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Welcome Eval',
      slug: `welcome-${stamp}`,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug: `welcome-${stamp}`,
      name: 'Welcome Eval Hotel',
      timezone: 'Asia/Kolkata',
      persona: persona({
        welcomeEnabled: true,
        greeting: 'Welcome to our hotel! Here is a quick look.',
        welcomeMedia: { fileId: 'a'.repeat(32), kind: 'image', name: 'lobby.jpg' },
      }),
      provider: { type: 'none', defaultRoomId: null, showPrices: false },
      contact: { phone: null, whatsapp: null, email: null, website: null },
      channel: {
        whatsappEnabled: false,
        whatsappDisplayName: null,
        whatsappPhoneNumberId: null,
        instagramEnabled: true,
        instagramAccountId: accountId,
        instagramUsername: 'welcome.hotel',
      },
    });

    const dining = await catalogue.createCategory(hotel.id, { name: 'Restaurants' });
    await catalogue.createItem(hotel, dining.id, {
      title: 'Neem Restaurant',
      shortDescription: 'All-day dining, Indian and continental',
      details: 'Neem is open 7 am to 11 pm.',
    });
    // A category without items gets no button.
    await catalogue.createCategory(hotel.id, { name: 'Weddings' });

    let seq = 0;
    const say = async (guest: string, text: string, choiceId: string | null = null) => {
      const before = transport.sent.length;
      const payload: InstagramInboundJobPayload = {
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
      };
      await inbound.handle(instagramToInboundTurn(payload));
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

    // "hi" from a new guest: the welcome is the whole answer, no model call.
    const hello = await say(`558${stamp}`, 'hi');
    assertEqual(
      hello.map((part) => part.kind).join(','),
      'image,buttons',
      'hi: welcome photo, then the text with buttons',
    );
    assertEqual(hello[1].body, 'Welcome to our hotel! Here is a quick look.', 'welcome text');
    const offered = hello[1].interactive?.kind === 'buttons' ? hello[1].interactive.options : [];
    assertEqual(
      offered.map((option) => option.title).join('|'),
      'Book a room|Restaurants',
      'buttons: Book a room + categories with items',
    );
    assert(
      hello[0].rich?.kind === 'image' &&
        hello[0].rich.url.startsWith('https://media.eval.example/media/'),
      'welcome photo from the media route',
    );
    assertEqual(model.calls, 0, 'no model call for a bare hello');

    // Tapping Book a room goes to the agents (booking). Its reply offers no
    // choices, so the welcome stays the message Instagram's chips belong to.
    await say(`558${stamp}`, '', offered.find((option) => option.title === 'Book a room')!.id);
    assertEqual(model.calls, 1, 'Book a room tap answered by the agents');

    // Tapping a category opens it from the catalogue, without the model.
    const tappedCategory = await say(
      `558${stamp}`,
      '',
      offered.find((option) => option.title === 'Restaurants')!.id,
    );
    assert(JSON.stringify(tappedCategory).includes('Neem'), 'category tap shows its items');
    assertEqual(model.calls, 1, 'category tap answered from the catalogue');

    // The same guest again: no second welcome, the question is answered.
    const again = await say(`558${stamp}`, 'Is parking free?');
    assertEqual(again.map((part) => part.kind).join(','), 'text', 'returning guest: reply only');
    assertEqual(again[0].body, 'Parking is free for guests.', 'answered');

    // A returning guest who only says hi gets the welcome (and its buttons) again.
    const callsBeforeHi = model.calls;
    const hiAgain = await say(`558${stamp}`, 'hii');
    assertEqual(
      hiAgain.map((part) => part.kind).join(','),
      'image,buttons',
      'returning guest saying hi: welcome with buttons',
    );
    assertEqual(model.calls, callsBeforeHi, 'no model call for a returning hello');

    // Staff resolve the chat: the guest's next message starts a new session,
    // which opens with the welcome again before the answer.
    const returning = await conversations.findByChannelIdentity(
      hotel.id,
      'instagram',
      `558${stamp}`,
    );
    await conversations.resolve(returning!.id);
    const newSession = await say(`558${stamp}`, 'Is parking free?');
    assertEqual(
      newSession.map((part) => part.kind).join(','),
      'image,buttons,text',
      'new session after resolve: welcome with buttons, then reply',
    );
    assertEqual(
      (await conversations.findById(returning!.id))?.status,
      'active',
      'the new session is active',
    );

    // A new guest with a real question: welcome first, then the answer.
    const asked = await say(`559${stamp}`, 'Is parking free?');
    assertEqual(
      asked.map((part) => part.kind).join(','),
      'image,buttons,text',
      'new guest: welcome with buttons, then reply',
    );
    assertEqual(asked[2].body, 'Parking is free for guests.', 'reply after the welcome');

    // Switched off: no welcome.
    await hotels.update(hotel.id, { persona: { ...hotel.persona, welcomeEnabled: false } });
    const off = await say(`560${stamp}`, 'Is parking free?');
    assertEqual(off.map((part) => part.kind).join(','), 'text', 'welcome off: reply only');
  },
};
