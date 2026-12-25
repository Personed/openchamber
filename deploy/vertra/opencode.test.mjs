import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('the launcher keeps the user-upgraded native binary across release slots', () => {
  const root = mkdtempSync(join(tmpdir(), 'oc-vertra-cli-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\nprintf "%s\\n" "$OPENCODE_BINARY"\n', { mode: 0o755 });
  const launch = (slot, content) => {
    const directory = join(root, slot);
    const baseline = join(directory, 'node_modules/@opencode/cli-linux-x64-baseline/bin');
    mkdirSync(baseline, { recursive: true });
    writeFileSync(join(baseline, 'opencode'), content, { mode: 0o755 });
    writeFileSync(join(directory, 'start.sh'), readFileSync(new URL('./start.sh', import.meta.url)));
    return execFileSync('sh', [join(directory, 'start.sh')], {
      encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH,
        VERTRA_HOME: home, PORT: '18545', OPENCHAMBER_UI_PASSWORD: 'test-only' },
    }).trim();
  };
  try {
    const first = launch('runtime-a', '#!/bin/sh\necho 2.6.6\n');
    expect(first.startsWith(home + '/')).toBe(true);
    expect(execFileSync(first, ['--version'], { encoding: 'utf8' }).trim()).toBe('2.6.6');
    writeFileSync(first, '#!/bin/sh\necho 2.6.7\n', { mode: 0o755 });
    const second = launch('runtime-b', '#!/bin/sh\necho 2.6.6\n');
    expect(second).toBe(first);
    expect(execFileSync(second, ['--version'], { encoding: 'utf8' }).trim()).toBe('2.6.7');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
