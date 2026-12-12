import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '../../../src/config/config.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import {
  followUpReason,
  followUpRetrievalEnabled,
  retrievalQuery,
  type HistoryTurn,
} from '../../../src/knowledge/follow-up';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { ModelService } from '../../../src/llm/model.service';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import type { BookingService } from '../../../src/booking/booking.service';
import { assert, assertEqual } from '../assert';

/**
 * Follow-up aware retrieval: which messages borrow the earlier topic, what the
 * search query becomes, and that a follow-up finds the right document in a
 * real knowledge base. No model calls.
 */

const NOW = new Date('2026-12-06T10:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const HISTORY: HistoryTurn[] = [
  { role: 'guest', text: 'What time is breakfast?', createdAt: minutesAgo(3) },
  {
    role: 'agent',
    text: 'Breakfast is served from 7:00 to 10:30 am in the courtyard. Anything else?',
    createdAt: minutesAgo(3),
  },
];

export const followUpCase = {
  name: 'follow-up',
  async run(): Promise<void> {
    // ── Which messages are follow-ups ────────────────────────────────────
    const followUps: Array<[string, string]> = [
      ['how much?', 'short'],
      ['How much is it?', 'short'],
      ['kitna hai', 'short'],
      ['kitna hai?', 'short'],
      ['timings?', 'short'],
      ['is it free?', 'short'],
      ['and the timings?', 'continuation'],
      ['what about parking', 'continuation'],
      ['aur dinner?', 'continuation'],
      ['Is it included in the room rate?', 'reference'],
    ];
    for (const [message, reason] of followUps) {
      assertEqual(followUpReason(message), reason as never, `follow-up: "${message}"`);
    }
    const standalone = [
      'What time is breakfast?',
      'Do you have a pool for kids?',
      'Is parking available at the hotel?',
      'I want to book a deluxe room for 2 adults from 12 to 14 January',
      'Hi',
      'Thank you!',
      'ok',
      'breakfast?',
    ];
    for (const message of standalone) {
      assertEqual(followUpReason(message), null, `standalone: "${message}"`);
    }

    // ── What the query becomes ───────────────────────────────────────────
    const plan = retrievalQuery('kitna hai?', HISTORY, NOW);
    assertEqual(plan.followUp, true, 'Hinglish follow-up detected');
    assert(plan.query.startsWith('kitna hai?'), 'query keeps the message first');
    assert(plan.query.includes('What time is breakfast?'), 'query borrows the previous question');
    assert(
      plan.query.includes('Breakfast is served from 7:00 to 10:30 am in the courtyard.'),
      'and the agent reply topic',
    );
    assert(!plan.query.includes('Anything else'), 'only the first sentence of the agent reply');
    assert(plan.query.length <= 400, 'query is capped');

    const plain = retrievalQuery('Is parking available at the hotel?', HISTORY, NOW);
    assertEqual(
      plain.query,
      'Is parking available at the hotel?',
      'standalone message searched as is',
    );
    assertEqual(plain.followUp, false, 'standalone is not a follow-up');

    assertEqual(
      retrievalQuery('how much?', [], NOW).followUp,
      false,
      'first message is never a follow-up',
    );
    const stale = HISTORY.map((turn) => ({ ...turn, createdAt: minutesAgo(180) }));
    assertEqual(
      retrievalQuery('how much?', stale, NOW).followUp,
      false,
      'a 3-hour-old topic is not borrowed',
    );

    assertEqual(followUpRetrievalEnabled({}), true, 'on by default');
    assertEqual(followUpRetrievalEnabled({ FOLLOW_UP_RETRIEVAL: 'false' }), false, 'kill switch');

    // ── Real knowledge base: the follow-up finds the breakfast document ──
    if (!process.env.KB_DATABASE_URL?.trim()) {
      console.log('  end-to-end skipped: KB_DATABASE_URL is not set');
      return;
    }
    process.env.EMBEDDING_PROVIDER = 'fake';
    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
    const knowledge = new KnowledgeRepository();
    const ingestion = new IngestionService(knowledge, embeddings);
    const turns = new ConversationTurnService(
      new ConversationRepository(),
      new MessageRepository(),
      new RetrievalService(knowledge, embeddings),
      new ModelService(config),
      {} as BookingService,
    );
    const hotel = { id: `followup-${randomUUID().replace(/-/g, '')}`, slug: 'follow-up-eval' };
    try {
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'dining',
        externalKey: 'breakfast',
        title: 'Breakfast Menu',
        body: '# Breakfast\n\nBreakfast is served from 7:00 to 10:30 am in the courtyard. The buffet costs ₹450 per person.',
      });
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'amenities',
        externalKey: 'parking',
        title: 'Parking',
        body: '# Parking\n\nFree covered parking for 20 cars, valet on request.',
      });
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'amenities',
        externalKey: 'spa',
        title: 'Spa',
        body: '# Spa\n\nThe spa offers Ayurvedic massages from 11 am to 8 pm.',
      });

      const followed = await turns.retrieveContext(hotel, 'how much is it?', HISTORY, {
        followUp: true,
        now: NOW,
      });
      assertEqual(followed.retrieval.followUp, true, 'follow-up used');
      assertEqual(
        followed.chunks[0]?.title,
        'Breakfast Menu',
        `follow-up finds breakfast first: ${followed.chunks.map((c) => c.title).join(', ')}`,
      );
      assert(followed.contextText.includes('₹450'), 'the price reaches the prompt');

      const raw = await turns.retrieveContext(hotel, 'how much is it?', HISTORY, {
        followUp: false,
        now: NOW,
      });
      assertEqual(raw.retrieval.followUp, false, 'switch off searches the raw message');
      assertEqual(raw.retrieval.query, 'how much is it?', 'raw query unchanged');
    } finally {
      await knowledge.deleteHotelData(hotel.id);
    }
  },
};
