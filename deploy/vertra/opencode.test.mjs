import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the launcher starts the web CLI with built-in Pi engine and no external OPENCODE_BINARY', () => {
  const root = mkdtempSync(join(tmpdir(), 'oc-vertra-pi-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const slot = join(root, 'runtime-a');
  mkdirSync(bin);
  mkdirSync(slot, { recursive: true });
  writeFileSync(
    join(bin, 'bun'),
    '#!/bin/sh\nprintf "binary=%s args=%s\\n" "${OPENCODE_BINARY:-unset}" "$*"\n',
    { mode: 0o755 },
  );
  writeFileSync(join(slot, 'start.sh'), readFileSync(new URL('./start.sh', import.meta.url)));

  try {
    const output = execFileSync('sh', [join(slot, 'start.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        VERTRA_HOME: home,
        PORT: '18545',
        OPENCHAMBER_UI_PASSWORD: 'test-only',
        OPENCODE_BINARY: '',
      },
    }).trim();

    expect(output).toContain('binary=unset');
    expect(output).toContain('web/build/bin/cli.js serve --foreground --lan --port 18545');
    expect(existsSync(join(home, 'workspaces'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
