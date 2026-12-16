import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConversationRepository } from '../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../../src/prisma/mongo/repositories/message.repository';
import { KnowledgeGapRepository } from '../../src/prisma/mongo/repositories/ops.repository';
import { buildCase, selectCases, type QaCase } from './cases';
import { arg, numberArg } from './cli';

/**
 * Exports real agent replies for one hotel as redacted test cases.
 *
 *   pnpm qa:export-cases --hotel <slug> [--days 30] [--limit 200] [--sample 0.3]
 *
 * Read-only. Writes scripts/qa/cases/<slug>-<date>.jsonl, which is git-ignored:
 * the file holds guest messages (with phones, emails and names removed) and
 * must stay on this machine.
 */

async function main(): Promise<void> {
  const slug = arg('hotel');
  if (!slug) throw new Error('Pass --hotel <slug>.');
  const days = numberArg('days', 30);
  const limit = numberArg('limit', 200);
  const sampleRate = numberArg('sample', 0.3);

  const hotel = await new HotelRepository().findBySlug(slug);
  if (!hotel) throw new Error(`No hotel with slug "${slug}".`);

  const messages = new MessageRepository();
  const conversations = new ConversationRepository();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  // Read more replies than needed: most are untagged and only sampled.
  const replies = await messages.listAgentRepliesForHotel(hotel.id, { since, take: limit * 5 });

  const gaps = await new KnowledgeGapRepository().listForHotel(hotel.id, { take: 1_000 });
  const gapHashes = new Set(gaps.map((gap) => gap.hash));

  const threads = new Map<string, Awaited<ReturnType<MessageRepository['listByConversation']>>>();
  const built: QaCase[] = [];
  for (const reply of replies) {
    let thread = threads.get(reply.conversationId);
    if (!thread) {
      // Newest first from the repository; the builder wants oldest first.
      thread = (await messages.listByConversation(reply.conversationId, { take: 200 })).reverse();
      threads.set(reply.conversationId, thread);
    }
    const conversation = await conversations.findById(reply.conversationId);
    const item = buildCase({
      reply,
      thread,
      hotelSlug: hotel.slug,
      channel: conversation?.channel ?? 'unknown',
      names: [conversation?.contact?.name, conversation?.contact?.username],
      gapHashes,
    });
    if (item) built.push(item);
  }

  const selected = selectCases(built, { sampleRate, limit });
  const dir = join(__dirname, 'cases');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${hotel.slug}-${new Date().toISOString().slice(0, 10)}.jsonl`);
  writeFileSync(file, selected.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');

  const counts = new Map<string, number>();
  for (const item of selected)
    for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  console.log(
    `Read ${replies.length} replies from the last ${days} days; built ${built.length} cases.`,
  );
  console.log(
    `Kept ${selected.length} (${selected.filter((item) => item.tags.length).length} tagged).`,
  );
  for (const [tag, count] of [...counts].sort((a, b) => b[1] - a[1]))
    console.log(`  ${tag}: ${count}`);
  console.log(`\nWrote ${file}`);
}

main().catch((error: unknown) => {
  console.error('export failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
