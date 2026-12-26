/**
 * Unit tests for settings that the Docker image can set to an empty value.
 * Run: pnpm test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { envSchema } from '../../src/config/env.schema';

const appRelease = envSchema.shape.APP_RELEASE;

void test('APP_RELEASE left empty by a build without --build-arg is unset, not an error', () => {
  assert.equal(appRelease.parse(undefined), undefined);
  assert.equal(appRelease.parse(''), undefined);
  assert.equal(appRelease.parse('   '), undefined);
});

void test('APP_RELEASE keeps a real release name, trimmed', () => {
  assert.equal(appRelease.parse(' production-v0.4.0 '), 'production-v0.4.0');
});
