import { chunkingCase } from './cases/chunking';
import { cryptoCase } from './cases/crypto';
import { fusionCase } from './cases/fusion';
import { kbRetrievalCase } from './cases/kb-retrieval';
import { kbSqlCase } from './cases/kb-sql';
import { policyCase } from './cases/policy';
import { smokeCase } from './cases/smoke';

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
];

async function main(): Promise<void> {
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
