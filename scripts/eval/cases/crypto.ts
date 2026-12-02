import { randomBytes } from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  isEncrypted,
  parseKey,
  safeEqual,
  SecretCryptoError,
} from '../../../src/common/crypto.util';
import { assert, assertEqual } from '../assert';

function key(): string {
  return randomBytes(32).toString('base64');
}

function expectThrow(run: () => unknown, match: RegExp, label: string): void {
  try {
    run();
  } catch (error) {
    const message = (error as Error).message;
    assert(match.test(message), `${label}: unexpected error "${message}"`);
    return;
  }
  throw new Error(`${label}: expected a throw`);
}

export const cryptoCase = {
  name: 'crypto',
  run(): void {
    const secretKey = key();

    // Round trip, including unicode and characters that break naive formats.
    const plaintext = 'EAAG-token/with+symbols=and-हिंदी-文字 '.repeat(3).trim();
    const ciphertext = encryptSecret(plaintext, secretKey);
    assertEqual(decryptSecret(ciphertext, secretKey), plaintext, 'round trip');

    // Format and version.
    assert(isEncrypted(ciphertext), 'ciphertext is marked as encrypted');
    assertEqual(ciphertext.split('.').length, 4, 'four envelope parts');
    assert(!isEncrypted(plaintext), 'plaintext is not marked as encrypted');

    // Random IV: identical plaintext must not produce identical ciphertext.
    const second = encryptSecret(plaintext, secretKey);
    assert(ciphertext !== second, 'ciphertexts differ across encryptions');
    assertEqual(decryptSecret(second, secretKey), plaintext, 'second round trip');

    // Tampering with any part fails closed.
    const parts = ciphertext.split('.');
    const tamperedData = [parts[0], parts[1], parts[2], `${parts[3].slice(0, -2)}AA`].join('.');
    expectThrow(
      () => decryptSecret(tamperedData, secretKey),
      /Decryption failed/,
      'tampered ciphertext',
    );

    const tamperedTag = [parts[0], parts[1], 'AAAAAAAAAAAAAAAAAAAAAA', parts[3]].join('.');
    expectThrow(() => decryptSecret(tamperedTag, secretKey), /Decryption failed/, 'tampered tag');

    // Wrong key fails, and does not silently return garbage.
    expectThrow(() => decryptSecret(ciphertext, key()), /Decryption failed/, 'wrong key');

    // Key validation.
    expectThrow(() => parseKey(undefined), /not set/, 'missing key');
    expectThrow(() => parseKey(randomBytes(16).toString('base64')), /32 bytes/, 'short key');

    // Refuse to store an empty secret as if it were a credential.
    expectThrow(() => encryptSecret('', secretKey), /empty secret/, 'empty plaintext');

    // Unknown envelope version is rejected rather than decoded.
    expectThrow(
      () => decryptSecret(`v2.${parts[1]}.${parts[2]}.${parts[3]}`, secretKey),
      /Unrecognised ciphertext/,
      'unknown version',
    );

    // Constant-time compare behaves like equality.
    assert(safeEqual('abc', 'abc'), 'safeEqual equal');
    assert(!safeEqual('abc', 'abd'), 'safeEqual different');
    assert(!safeEqual('abc', 'abcd'), 'safeEqual different length');

    assert(new SecretCryptoError('x') instanceof Error, 'error is an Error');
  },
};
