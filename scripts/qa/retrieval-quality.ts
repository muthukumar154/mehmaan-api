import 'reflect-metadata';
import { ConfigService } from '../../src/config/config.service';
import { KnowledgeRepository } from '../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../src/llm/embeddings.service';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';

/**
 * Retrieval quality check against the seeded pilot corpus.
 *
 * Not part of `pnpm eval:all`: with real embeddings it spends API credits and
 * scores depend on the model, whereas the eval suite must stay deterministic and
 * free. Run it after ingesting the pilot KB to compare embedding providers or
 * tune fusion/coverage weights.
 *
 *   pnpm qa:retrieval
 *   EMBEDDING_PROVIDER=fake pnpm qa:retrieval   # lexical baseline
 */

interface QualityCase {
  question: string;
  /** Any of these source titles is an acceptable answer, best first. */
  accept: string[];
}

const CASES: QualityCase[] = [
  {
    question: 'What time is breakfast?',
    accept: ['Neem Restaurant and Bar', 'Frequently Asked Questions'],
  },
  {
    question: 'Is breakfast included in the room rate?',
    accept: ['Neem Restaurant and Bar', 'Frequently Asked Questions'],
  },
  {
    question: 'How much is airport pickup?',
    accept: ['Location, Airport Transfers and Directions', 'Frequently Asked Questions'],
  },
  {
    question: 'Can I bring my dog?',
    accept: ['Pets and Smoking Policy', 'Frequently Asked Questions'],
  },
  {
    question: 'Do you have a pool?',
    accept: ['Pool, Gym and Other Amenities', 'Frequently Asked Questions'],
  },
  { question: 'What is the cancellation policy?', accept: ['Cancellation and Payment Policy'] },
  {
    question: 'Can I check in early?',
    accept: [
      'Check-in, Check-out and ID',
      'Front desk note: early check-in during peak season',
      'Frequently Asked Questions',
    ],
  },
  {
    question: 'Is parking free?',
    accept: ['Pool, Gym and Other Amenities', 'Frequently Asked Questions'],
  },
  { question: 'How far is the airport?', accept: ['Location, Airport Transfers and Directions'] },
  { question: 'resturant timings', accept: ['Neem Restaurant and Bar'] },
  { question: 'What rooms suit a family of four?', accept: ['Room Types and Inclusions'] },
  { question: 'Can I pay by UPI?', accept: ['Frequently Asked Questions'] },
];

async function main(): Promise<void> {
  const slug = process.env.SEED_HOTEL_SLUG?.trim() || 'pilot-hotel';
  const hotel = await new HotelRepository().findBySlug(slug);
  if (!hotel) throw new Error(`Hotel "${slug}" not found. Run pnpm seed:pilot first.`);

  const config = new ConfigService();
  const embeddings = new EmbeddingsService(config);
  const retrieval = new RetrievalService(new KnowledgeRepository(), embeddings);

  console.log(`hotel: ${hotel.slug}`);
  console.log(`embeddings: ${embeddings.provider} (${embeddings.model})\n`);

  let top1 = 0;
  let top3 = 0;
  let reciprocalRank = 0;
  const latencies: number[] = [];

  for (const testCase of CASES) {
    const result = await retrieval.search(hotel.id, testCase.question, { limit: 5 });
    latencies.push(result.timings.totalMs);

    const rank =
      result.chunks.findIndex((chunk) => testCase.accept.includes(chunk.sourceTitle)) + 1;
    const hit = rank > 0;
    if (hit) {
      reciprocalRank += 1 / rank;
      if (rank === 1) top1 += 1;
      if (rank <= 3) top3 += 1;
    }

    const top = result.chunks[0]?.sourceTitle ?? '(none)';
    const mark = rank === 1 ? '✓' : hit ? `~${rank}` : '✗';
    console.log(
      `${mark} ${testCase.question}\n    top: ${top}${hit && rank > 1 ? `\n    expected: ${testCase.accept.join(' | ')}` : ''}`,
    );
  }

  const total = CASES.length;
  const sorted = [...latencies].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;

  console.log(
    `\ntop-1 ${top1}/${total} (${Math.round((top1 / total) * 100)}%)  ` +
      `top-3 ${top3}/${total} (${Math.round((top3 / total) * 100)}%)  ` +
      `MRR ${(reciprocalRank / total).toFixed(3)}  median ${median}ms`,
  );

  if (embeddings.provider === 'fake') {
    console.log(
      'note: deterministic lexical baseline; add OPENAI_API_KEY and re-ingest for the real score',
    );
  }
}

main().catch((error: unknown) => {
  console.error('retrieval QA failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
