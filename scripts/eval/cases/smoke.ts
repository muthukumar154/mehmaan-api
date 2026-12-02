import { normalizePhone, toE164 } from '../../../src/common/phone.util';
import { assertEqual } from '../assert';

export const smokeCase = {
  name: 'smoke',
  run(): void {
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
