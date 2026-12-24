import * as dotenv from 'dotenv';

dotenv.config({ quiet: true });

import { FAILING, fetchObservations, readTraces, summarise, type TraceReport } from './traces-core';

/**
 * The agent's turns from Langfuse that are worth a look, each with what is
 * needed to fix it. Read-only.
 *
 *   pnpm traces:check                     the last 24 hours
 *   pnpm traces:check --since 2h          a shorter window (m, h, d)
 *   pnpm traces:check --hotel rebel       one shop or hotel
 *   pnpm traces:check --env production    one environment (default: all)
 *   pnpm traces:check --slow 8            seconds before a turn counts as slow (default 10)
 *   pnpm traces:check --all               every turn, not only those with problems
 *   pnpm traces:check --json              machine-readable
 *
 * Exits 1 when a turn failed (an error, or no reply), so CI can run it.
 */

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function since(value: string | undefined): number {
  const match = /^(\d+(?:\.\d+)?)([mhd])$/.exec(value ?? '24h');
  if (!match) throw new Error(`--since takes 30m, 2h or 7d, not "${value}".`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 'm' | 'h' | 'd'];
  return Number(match[1]) * unit;
}

const seconds = (ms: number | null) => (ms === null ? '?' : `${(ms / 1000).toFixed(1)} s`);
const local = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });

function print(report: TraceReport): void {
  const where = [report.hotel, report.channel, report.environment].filter(Boolean).join(' · ');
  console.log(`\n● ${local(report.at)}  ${report.name}  ${seconds(report.ms)}  ${where}`);
  for (const problem of report.problems) {
    const step = problem.step
      ? `  [${problem.step.name}${problem.step.ms !== null ? `, ${seconds(problem.step.ms)}` : ''}]`
      : '';
    console.log(`  ${problem.kind.toUpperCase()}: ${problem.what}${step}`);
  }
  if (report.input) console.log(`  customer: ${report.input}`);
  if (report.output) console.log(`  reply:    ${report.output}`);
  if (report.photo) console.log(`  photo:    ${report.photo}`);
  if (report.slowest.length) {
    console.log(
      `  slowest:  ${report.slowest.map((s) => `${s.name} ${seconds(s.ms)}`).join(', ')}`,
    );
  }
  if (report.conversationId) console.log(`  conversation: ${report.conversationId}`);
  console.log(`  trace: ${report.url ?? report.traceId}`);
}

async function main(): Promise<void> {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  const baseUrl = process.env.LANGFUSE_BASE_URL ?? 'https://cloud.langfuse.com';
  if (!publicKey || !secretKey) throw new Error('Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.');

  const to = new Date();
  const from = new Date(to.getTime() - since(arg('since')));
  const rows = await fetchObservations({
    baseUrl,
    publicKey,
    secretKey,
    from,
    to,
    environment: arg('env'),
  });
  const hotel = arg('hotel');
  const reports = readTraces(rows, {
    baseUrl,
    slowMs: Number(arg('slow') ?? 10) * 1000,
  }).filter((report) => !hotel || report.hotel === hotel);
  const shown = process.argv.includes('--all')
    ? reports
    : reports.filter((report) => report.problems.length);
  const failed = reports.filter((report) => report.problems.some((p) => FAILING.has(p.kind)));

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ from, to, summary: summarise(reports), traces: shown }, null, 2));
  } else {
    console.log(`Langfuse traces ${local(from.toISOString())} → ${local(to.toISOString())}`);
    for (const shop of summarise(reports)) {
      console.log(
        `  ${shop.hotel}: ${shop.turns} turns, ${shop.withProblems} with problems, ` +
          `p50 ${seconds(shop.p50Ms)}, p95 ${seconds(shop.p95Ms)}, $${shop.cost.toFixed(4)}`,
      );
    }
    if (!reports.length) console.log('  no traces in this window');
    for (const report of shown) print(report);
    console.log(`\n${shown.length} shown, ${failed.length} failed.`);
  }
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 2;
});
