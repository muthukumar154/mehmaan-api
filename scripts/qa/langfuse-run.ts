import { createHash } from 'node:crypto';
import type { LangfuseClient } from '@langfuse/client';
import { continueTrace } from '../../src/observability/tracing';
import type { QaCase } from './cases';
import {
  replayCase,
  variantName,
  type ReplayDeps,
  type ReplayResult,
  type Variant,
} from './replay-core';

/**
 * Replays cases as Langfuse experiments: the (redacted) cases become a dataset
 * and each variant one run over it, so runs compare side by side in Langfuse.
 *
 * Only used with `pnpm qa:replay --langfuse`. The same results are returned for
 * the local report.
 */
export async function replayToLangfuse(
  client: Pick<LangfuseClient, 'api' | 'dataset'>,
  datasetName: string,
  cases: QaCase[],
  variants: Variant[],
  deps: ReplayDeps,
  options: { judge: boolean; onProgress?: (done: number, total: number) => void },
): Promise<{ results: ReplayResult[]; urls: string[] }> {
  await client.api.datasets.create({
    name: datasetName,
    description: 'Redacted real guest chats, uploaded by pnpm qa:replay --langfuse.',
  });
  const ids = new Map(cases.map((item) => [datasetItemId(datasetName, item.id), item]));
  for (const [id, item] of ids) {
    await client.dataset.createItem({
      id,
      datasetName,
      input: { message: item.message, history: item.history },
      // What staff answered is the reference; without it there is none.
      ...(item.staffReply ? { expectedOutput: item.staffReply } : {}),
      metadata: {
        caseId: item.id,
        channel: item.channel,
        tags: item.tags,
        earlierBotReply: item.botReply,
      },
    });
  }

  const dataset = await client.dataset.get(datasetName);
  // Earlier uploads may have left more cases in the dataset than this run has.
  dataset.items = dataset.items.filter((item) => ids.has(item.id));

  const results: ReplayResult[] = [];
  const urls: string[] = [];
  const total = ids.size * variants.length;
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  for (const variant of variants) {
    const name = variantName(variant);
    const run = await dataset.runExperiment({
      name,
      runName: `${name} · ${stamp}`,
      metadata: { mode: variant.mode, followUp: variant.followUp, judged: options.judge },
      // One at a time, like the local replay, so latencies stay comparable.
      maxConcurrency: 1,
      task: async (item) => {
        const source = ids.get((item as { id: string }).id);
        if (!source) throw new Error('Unknown dataset item.');
        const result = await continueTrace(() =>
          replayCase(source, variant, deps, { judge: options.judge }),
        );
        results.push(result);
        options.onProgress?.(results.length, total);
        return result;
      },
      evaluators: [({ output }) => Promise.resolve(replayScores(output as ReplayResult))],
    });
    const url = run.experimentUrl ?? run.datasetRunUrl;
    if (url) urls.push(url);
  }
  return { results, urls };
}

/** Item ids are unique per project, and one case can be in several datasets. */
export function datasetItemId(datasetName: string, caseId: string): string {
  return createHash('sha256').update(`${datasetName}\n${caseId}`).digest('hex').slice(0, 32);
}

/** The same score names as live turns, so both can be charted together. */
export function replayScores(
  result: ReplayResult,
): Array<{ name: string; value: number; dataType: 'NUMERIC' | 'BOOLEAN'; comment?: string }> {
  const bool = (name: string, value: boolean, comment?: string) => ({
    name,
    value: Number(value),
    dataType: 'BOOLEAN' as const,
    ...(comment ? { comment } : {}),
  });
  const number = (name: string, value: number, comment?: string) => ({
    name,
    value,
    dataType: 'NUMERIC' as const,
    ...(comment ? { comment } : {}),
  });
  if (result.error) return [bool('replay_error', true, result.error)];
  const note = result.judge?.note ?? undefined;
  return [
    bool('replay_error', false),
    bool('handoff', result.needsHuman),
    number('unsupported_claims', result.unsupported),
    ...(result.factCheck ? [bool('price_violation', result.factCheck !== 'none')] : []),
    ...(result.judge
      ? [
          number('judge_helpful', result.judge.helpful, note),
          bool('judge_grounded', result.judge.grounded === 1, note),
          ...(result.judge.correct === null
            ? []
            : [bool('judge_correct', result.judge.correct === 1, note)]),
        ]
      : []),
  ];
}
