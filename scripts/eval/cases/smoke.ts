import { normalizePhone, toE164 } from '../../../src/common/phone.util';
import { mongoDatabaseName } from '../../../src/prisma/mongo.client';
import { assert, assertEqual } from '../assert';

export const smokeCase = {
  name: 'smoke',
  run(): void {
    // The runner imports scripts/eval/env.ts before any case, which repoints
    // MONGODB_URL at a disposable sibling database. Assert it happened *before*
    // the Prisma client was built: run against the app database and the dev
    // worker drains the suite's synthetic jobs against hotels the evals have
    // already deleted.
    if (!process.env.EVAL_MONGODB_URL) {
      assert(
        mongoDatabaseName.endsWith('_eval'),
        `evals must run against an isolated database (client uses "${mongoDatabaseName}")`,
      );
    }
    assertEqual(normalizePhone('9876543210'), '919876543210', 'plain 10-digit');
    assertEqual(normalizePhone('+91 98765 43210'), '919876543210', 'E.164 with spaces');
    assertEqual(normalizePhone('09876543210'), '919876543210', 'trunk-prefixed');
    assertEqual(normalizePhone('919876543210'), '919876543210', 'already country-coded');
    assertEqual(normalizePhone('abc'), null, 'letters rejected');
    assertEqual(normalizePhone(''), null, 'empty rejected');
    assertEqual(normalizePhone(null), null, 'null rejected');
    assertEqual(normalizePhone('12345'), null, 'too short rejected');
    assertEqual(toE164('9876543210'), '+919876543210', 'toE164');
  },
};
