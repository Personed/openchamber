import assert from 'node:assert/strict';
import { test } from 'node:test';

import { testCommands, unmatchedNames } from '../packages/web/scripts/run-tests.mjs';

const vitest = (...rest) => ['node_modules/vitest/vitest.mjs', 'run', ...rest];

test('a named server test runs alone, and no names run everything', () => {
  assert.deepEqual(testCommands([]), [vitest()]);
  assert.deepEqual(testCommands(['server/lib/git']), [vitest('server/lib/git')]);
  assert.deepEqual(
    testCommands(['packages/web/server/lib/git/service.test.js', '-t', 'stages']),
    [vitest('packages/web/server/lib/git/service.test.js', '-t', 'stages')],
  );
});

test('one mistyped name among good ones is reported', () => {
  const files = [
    '/repo/packages/web/server/lib/git/service.test.js',
    '/repo/packages/web/server/lib/pi-engine/pi-engine.test.ts',
  ];
  assert.deepEqual(unmatchedNames(['server/lib/git', 'packages/web/server/lib/pi-engine/', 'service.test'], files), []);
  assert.deepEqual(unmatchedNames(['server/lib/git', 'server/lib/pi-engine/gone.test.ts', 'sevrer/lib'], files), [
    'server/lib/pi-engine/gone.test.ts',
    'sevrer/lib',
  ]);
  assert.deepEqual(unmatchedNames(['server/lib/git', '-t', 'stages a file'], files), []);
});
