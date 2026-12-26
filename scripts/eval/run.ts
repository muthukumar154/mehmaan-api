import { evalMongoTarget } from './env';
import { bookingCase } from './cases/booking';
import { chunkingCase } from './cases/chunking';
import { cryptoCase } from './cases/crypto';
import { fusionCase } from './cases/fusion';
import { kbRetrievalCase } from './cases/kb-retrieval';
import { kbDocumentsCase } from './cases/kb-documents';
import { kbAnswerCacheCase } from './cases/kb-answer-cache';
import { kbNoticesCase } from './cases/kb-notices';
import { kbIngestionQueueCase } from './cases/kb-ingestion-queue';
import { kbSqlCase } from './cases/kb-sql';
import { operationsCase } from './cases/operations';
import { orchestratorRouterCase } from './cases/orchestrator-router';
import { followUpCase } from './cases/follow-up';
import { qaCasesCase } from './cases/qa-cases';
import { orchestratorSafetyCase } from './cases/orchestrator-safety';
import { orchestratorTurnCase } from './cases/orchestrator-turn';
import { platformConfigCase } from './cases/platform-config';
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
import { instagramInteractiveCase } from './cases/instagram-interactive';
import { instagramWebhookCase } from './cases/instagram-webhook';
import { workspaceCase } from './cases/workspace';
import { contentMatcherCase } from './cases/content-matcher';
import { contentFlowCase } from './cases/content-flow';
import { welcomeCase } from './cases/welcome';
import { webhookRedeliveryCase } from './cases/webhook-redelivery';
import { metaConnectCase } from './cases/meta-connect';
import { djuboCase } from './cases/djubo';
import { bookingButtonsCase } from './cases/booking-buttons';
import { shopProductsCase } from './cases/shop-products';
import { shopSearchCase } from './cases/shop-search';
import { shopPhotosCase } from './cases/shop-photos';
import { shopOrdersCase } from './cases/shop-orders';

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
  kbDocumentsCase,
  kbAnswerCacheCase,
  kbNoticesCase,
  kbIngestionQueueCase,
  operationsCase,
  promptCase,
  structuredCase,
  replyFlowCase,
  orchestratorRouterCase,
  orchestratorTurnCase,
  orchestratorSafetyCase,
  followUpCase,
  qaCasesCase,
  bookingCase,
  staffInboxCase,
  whatsappWebhookCase,
  whatsappFlowCase,
  whatsappInteractiveCase,
  whatsappCorrectnessCase,
  instagramWebhookCase,
  instagramFlowCase,
  instagramInteractiveCase,
  contentMatcherCase,
  contentFlowCase,
  welcomeCase,
  webhookRedeliveryCase,
  metaConnectCase,
  djuboCase,
  bookingButtonsCase,
  shopProductsCase,
  shopSearchCase,
  shopPhotosCase,
  shopOrdersCase,
  workspaceCase,
  platformConfigCase,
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
