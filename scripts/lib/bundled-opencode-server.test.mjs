import assert from 'node:assert/strict';
import test from 'node:test';

import { bundledOpenCodeServerEnv, devOpenCodeEnv, ensureBundledOpenCodeServer, isBundledOpenCodeServerCurrent } from './bundled-opencode-server.mjs';

test('explicit OPENCODE_BINARY wins when provided by caller', () => {
  const env = devOpenCodeEnv({ OPENCODE_BINARY: '/opt/opencode' });
  assert.deepEqual(env, { OPENCODE_BINARY: '/opt/opencode' });
});

test('without OPENCODE_BINARY, dev instances run with the built-in Pi engine without staging env', () => {
  assert.deepEqual(devOpenCodeEnv({}), {});
  assert.deepEqual(bundledOpenCodeServerEnv('/unused'), {});
  assert.equal(ensureBundledOpenCodeServer('/unused'), null);
  assert.equal(isBundledOpenCodeServerCurrent('/unused'), true);
});
