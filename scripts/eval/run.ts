import { evalMongoTarget } from './env';
import { bookingCase } from './cases/booking';
import { chunkingCase } from './cases/chunking';
import { cryptoCase } from './cases/crypto';
import { fusionCase } from './cases/fusion';
import { kbRetrievalCase } from './cases/kb-retrieval';
import { kbSqlCase } from './cases/kb-sql';
import { operationsCase } from './cases/operations';
import { policyCase } from './cases/policy';
import { promptCase } from './cases/prompt';
import { replyFlowCase } from './cases/reply-flow';
import { smokeCase } from './cases/smoke';
import { staffInboxCase } from './cases/staff-inbox';
import { structuredCase } from './cases/structured';
import { whatsappCorrectnessCase } from './cases/whatsapp-correctness';
import { whatsappFlowCase } from './cases/whatsapp-flow';
import { whatsappInteractiveCase } from './cases/whatsapp-interactive';
import { whatsappWebhookCase } from './cases/whatsapp-webhook';
import { instagramFlowCase } from './cases/instagram-flow';
import { instagramWebhookCase } from './cases/instagram-webhook';
import { workspaceCase } from './cases/workspace';

interface EvalCase {
  name: string;
  run: () => void | Promise<void>;
}

const CASES: EvalCase[] = [
  smokeCase,
  kbSqlCase,
  cryptoCase,
  policyCase,
  chunkingCase,
  fusionCase,
  kbRetrievalCase,
  operationsCase,
  promptCase,
  structuredCase,
  replyFlowCase,
  bookingCase,
  staffInboxCase,
  whatsappWebhookCase,
  whatsappFlowCase,
  whatsappInteractiveCase,
  whatsappCorrectnessCase,
  instagramWebhookCase,
  instagramFlowCase,
  workspaceCase,
];

async function main(): Promise<void> {
  console.log(`eval database: ${evalMongoTarget()}\n`);
  const filter = process.argv[2];
  const selected =
    !filter || filter === '--all'
      ? CASES
      : CASES.filter(
          (testCase) => testCase.name === filter || testCase.name.startsWith(`${filter}:`),
        );

  if (!selected.length) {
    console.error(`No eval matched "${filter}". Available: ${CASES.map((c) => c.name).join(', ')}`);
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  for (const testCase of selected) {
    try {
      await testCase.run();
      console.log(`✓ ${testCase.name}`);
    } catch (error) {
      failures += 1;
      console.error(`✗ ${testCase.name}`);
      console.error(`  ${(error as Error).message}`);
    }
  }

  console.log(`\n${selected.length - failures}/${selected.length} passed`);
  if (failures > 0) process.exitCode = 1;
}

void main();
