import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runOpenCodeCliUpgrade } from './cli-upgrade.js';

const script = (version) => '#!/bin/sh\necho ' + version + '\n';
let home, binary;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vertra-upgrade-'));
  binary = path.join(home, '.openchamber-vertra/bin/opencode');
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, script('2.6.6'), { mode: 0o755 });
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

const run = async ({ version = '2.6.7', packagedVersion = version, corrupt = false } = {}) => {
  const root = await fs.mkdtemp(path.join(home, 'fixture-'));
  await fs.mkdir(path.join(root, 'package/bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'package/bin/opencode'), script(packagedVersion), { mode: 0o755 });
  execFileSync('tar', ['-czf', path.join(root, 'archive.tgz'), '-C', root, 'package']);
  const bytes = await fs.readFile(path.join(root, 'archive.tgz'));
  const integrity = 'sha512-' + createHash('sha512').update(corrupt ? 'wrong' : bytes).digest('base64');
  const tarball = 'https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/fixture.tgz';
  vi.stubGlobal('fetch', async (url) => {
      if (url.endsWith('/@opencode%2Fcli/latest')) return Response.json({ version });
      if (url.endsWith('/@opencode%2Fcli-linux-x64-baseline/' + version)) return Response.json({ dist: { tarball, integrity } });
      if (url === tarball) return new Response(bytes);
      return new Response(null, { status: 404 });
  });
  try {
    await runOpenCodeCliUpgrade({ binary, args: [] }, {
      env: { ...process.env, HOME: home, OPENCHAMBER_VERTRA: '1' },
    });
  } finally {
    vi.unstubAllGlobals();
  }
};

describe('Vertra OpenCode upgrade', () => {
  const installed = () => execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
  it('installs the versioned native platform binary at the same path', async () => {
    await run();
    expect(installed()).toBe('2.6.7');
  });
  it('keeps the working binary if the archive fails integrity verification', async () => {
    await expect(run({ corrupt: true })).rejects.toThrow('integrity');
    expect(installed()).toBe('2.6.6');
  });
  it('keeps the working binary if the archive reports an unexpected version', async () => {
    await expect(run({ packagedVersion: '2.6.5' })).rejects.toThrow('version');
    expect(installed()).toBe('2.6.6');
  });
  it('does not downgrade the installed binary', async () => {
    await run({ version: '2.6.5' });
    expect(installed()).toBe('2.6.6');
  });
});
