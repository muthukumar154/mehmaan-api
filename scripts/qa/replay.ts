import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OrchestratorService } from '../../src/agent/orchestrator/orchestrator.service';
import { ConfigService } from '../../src/config/config.service';
import { ConversationTurnService } from '../../src/conversation/turn.service';
import { KnowledgeRepository } from '../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../src/llm/embeddings.service';
import { ModelService } from '../../src/llm/model.service';
import type { BookingService } from '../../src/booking/booking.service';
import { ConversationRepository } from '../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../../src/prisma/mongo/repositories/message.repository';
import { startTracing, stopTracing } from '../../src/observability/tracing';
import type { QaCase } from './cases';
import { flag, listArg, numberArg, arg } from './cli';
import { replayToLangfuse } from './langfuse-run';
import {
  estimateCalls,
  renderMarkdown,
  replayAll,
  summarize,
  type ReplayMode,
  type ReplayResult,
  type Variant,
} from './replay-core';

/**
 * Replays exported cases against the hotel's real knowledge base and model.
 *
 *   pnpm qa:replay --file scripts/qa/cases/<file>.jsonl
 *     [--modes legacy,orchestrator] [--follow-up on,off] [--limit 50] [--judge] [--langfuse] [--yes]
 *
 * Makes real model calls (it prints the estimate first and needs --yes above
 * 200). Stores nothing, sends nothing, calls no booking system. Writes the
 * report to scripts/qa/reports/ (git-ignored).
 *
 * --langfuse also uploads the redacted cases and the results to Langfuse, as a
 * dataset and one run per variant. Without it nothing leaves this machine
 * except the model calls.
 */

const COST_CONFIRM_ABOVE = 200;

async function main(): Promise<void> {
  const file = arg('file');
  if (!file) throw new Error('Pass --file <cases.jsonl>.');
  const limit = numberArg('limit', 50);
  const judge = flag('judge');
  const modes = listArg('modes', ['legacy', 'orchestrator']).filter(
    (mode): mode is ReplayMode => mode === 'legacy' || mode === 'orchestrator',
  );
  const followUps = listArg('follow-up', ['on']).map((value) => value === 'on');
  if (!modes.length) throw new Error('--modes must list legacy and/or orchestrator.');
  const variants: Variant[] = modes.flatMap((mode) =>
    followUps.map((followUp) => ({ mode, followUp })),
  );

  const cases = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as QaCase)
    .slice(0, limit);
  if (!cases.length) throw new Error('The file has no cases.');
  const slugs = [...new Set(cases.map((item) => item.hotelSlug))];
  if (slugs.length !== 1) throw new Error(`One hotel per file; found ${slugs.join(', ')}.`);

  const hotel = await new HotelRepository().findBySlug(slugs[0]);
  if (!hotel) throw new Error(`No hotel with slug "${slugs[0]}".`);

  const estimate = estimateCalls(cases.length, variants, hotel, judge);
  console.log(
    `${cases.length} cases × ${variants.length} variant(s)${judge ? ' + grading' : ''}: up to ${estimate} model calls.`,
  );
  if (estimate > COST_CONFIRM_ABOVE && !flag('yes')) {
    console.log(`Over ${COST_CONFIRM_ABOVE} calls: rerun with --yes to proceed, or lower --limit.`);
    return;
  }

  const config = new ConfigService();
  const { langfusePublicKey: publicKey, langfuseSecretKey: secretKey } = config;
  const upload = flag('langfuse');
  if (upload && (!publicKey || !secretKey)) {
    throw new Error('--langfuse needs LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.');
  }
  const embeddings = new EmbeddingsService(config);
  const models = new ModelService(config);
  const turns = new ConversationTurnService(
    new ConversationRepository(),
    new MessageRepository(),
    new RetrievalService(new KnowledgeRepository(), embeddings),
    models,
    {} as BookingService,
  );
  // No booking service and no quote service: replays never touch enquiries
  // or a booking system.
  const orchestrator = new OrchestratorService(models);

  const deps = { turns, orchestrator, model: models, hotel };
  const options = {
    judge,
    onProgress: (done: number, total: number) => void process.stdout.write(`\r  ${done}/${total}`),
  };
  let results: ReplayResult[];
  if (upload && publicKey && secretKey) {
    // Every case is traced: an experiment is missing any case that is not.
    const client = startTracing({
      publicKey,
      secretKey,
      baseUrl: config.langfuseBaseUrl,
      environment: 'qa',
    });
    try {
      const dataset = `qa/${hotel.slug}/${basename(file, '.jsonl')}`;
      const uploaded = await replayToLangfuse(client, dataset, cases, variants, deps, options);
      results = uploaded.results;
      console.log(`\nLangfuse dataset: ${dataset}`);
      for (const url of uploaded.urls) console.log(`  ${url}`);
    } finally {
      await stopTracing(15_000);
    }
  } else {
    results = await replayAll(cases, variants, deps, options);
  }
  process.stdout.write('\n');

  const report = summarize(hotel.slug, results);
  const dir = join(__dirname, 'reports');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${basename(file, '.jsonl')}-${stamp}`;
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(join(dir, `${name}.md`), renderMarkdown(report), 'utf8');

  for (const v of report.variants) {
    console.log(
      `${v.variant}: answered ${v.answeredPct.toFixed(0)}%` +
        (v.helpfulAvg !== null ? `, helpful ${v.helpfulAvg.toFixed(2)}` : '') +
        (v.correctPct !== null ? `, correct ${v.correctPct.toFixed(0)}%` : '') +
        `, ${v.callsAvg.toFixed(2)} calls, p50 ${v.latencyP50} ms, ${v.errors} errors`,
    );
  }
  console.log(`\nReport: ${join(dir, `${name}.md`)}`);
}

main().catch((error: unknown) => {
  console.error('replay failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
