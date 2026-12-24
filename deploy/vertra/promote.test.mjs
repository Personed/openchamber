import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promote, ready, waitForRelease } from './promote.mjs';

const root = process.cwd();
const tmp = () => mkdtempSync(join(tmpdir(), 'vertra-release-'));
const initial = { version: '2.12.1', revision: '5af61350f0ddc4b5fbcf4dd26e4ea0fda9aab206' };
const live = { status: 'ok', openchamberVersion: '2.12.1', openCodeRunning: true, isOpenCodeReady: true };
let folder;
afterEach(() => {
  process.chdir(root);
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

test('two consecutive healthy responses must identify the expected commit even if the versions agree', async () => {
  const release = { version: initial.version, revision: 'a'.repeat(40) };
  const good = { ...live, openchamberRevision: release.revision };
  expect(ready(live, initial)).toBe(true);
  expect(ready(live, release)).toBe(false);
  expect(ready({ ...good, openCodeRunning: false }, release)).toBe(false);
  expect(ready({ ...good, isOpenCodeReady: false }, release)).toBe(false);
  expect(ready({ ...good, openchamberVersion: '3' }, release)).toBe(false);
  const samples = [good, null, live, good, good];
  expect(await waitForRelease(release, 1, async () => {
    const state = samples.shift();
    if (!state) throw new Error('offline');
    return state;
  }, async () => {})).toBe(true);
  expect(samples).toHaveLength(0);
});

function repository() {
  folder = tmp();
  process.chdir(folder);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'test@example.invalid');
  git('init', '-q', '--bare', 'remote');
  git('remote', 'add', 'origin', resolve('remote'));
  git('commit', '--allow-empty', '-qm', 'prior release');
  writeFileSync('package.json', JSON.stringify(initial));
  git('add', 'package.json');
  git('commit', '-qm', 'initial');
  git('push', '-q', 'origin', 'HEAD:vertra-live');
  git('commit', '--allow-empty', '-qm', 'upgrade');
  git('push', '-q', 'origin', 'main');
  const sha = git('rev-parse', 'HEAD');
  const remote = (...args) => git('--git-dir=remote', ...args);
  const current = () => remote('rev-parse', 'vertra-live');
  const previous = current();
  const release = { version: '2.12.2', revision: sha, archiveSha256: createHash('sha256').update('package').digest('hex') };
  mkdirSync('out/deploy/production', { recursive: true });
  writeFileSync('out/package.json', JSON.stringify(release));
  writeFileSync('out/deploy/production/openchamber.tar.gz', 'package');
  for (const name of ['install.sh', 'launch.sh']) writeFileSync('out/deploy/production/' + name, 'echo test');
  writeFileSync('out/extra', 'not part of the release');
  return { sha, git, remote, current, previous, release };
}

test('only the tested package reaches the live branch and repeat deliveries are idempotent', async () => {
  const { sha, current, remote, previous } = repository();
  await promote('out', sha, async () => true);
  expect(remote('rev-parse', 'vertra-live^')).toBe(previous);
  expect(remote('ls-tree', '-r', '--name-only', 'vertra-live').split('\n')).toEqual([
    'deploy/production/install.sh', 'deploy/production/launch.sh', 'deploy/production/openchamber.tar.gz', 'package.json',
  ]);
  const deployed = current();
  await promote('out', sha, async () => true);
  expect(current()).toBe(deployed);
});

test('a failed rollout restores exactly the previous tree with a forward commit', async () => {
  const { sha, previous, remote } = repository();
  const checks = [];
  await expect(promote('out', sha, async (release) => {
    checks.push(release.revision);
    return release.revision !== sha;
  })).rejects.toThrow('restored and healthy');
  expect(checks).toEqual([initial.revision, sha, initial.revision]);
  expect(remote('rev-parse', 'vertra-live^^')).toBe(previous);
  expect(remote('rev-parse', 'vertra-live^{tree}')).toBe(remote('rev-parse', previous + '^{tree}'));
});

test('stale builds, a failing baseline and corrupted bundles leave the live branch alone', async () => {
  const { sha, current, previous, git } = repository();
  await expect(promote('out', sha, async () => false)).rejects.toThrow('unhealthy');
  git('commit', '--allow-empty', '-qm', 'newer change');
  git('push', '-q', 'origin', 'main');
  await promote('out', sha, async () => true);
  expect(current()).toBe(previous);
  writeFileSync('out/deploy/production/openchamber.tar.gz', 'corrupt');
  await expect(promote('out', sha)).rejects.toThrow('damaged');
  expect(current()).toBe(previous);
});

test('a manual rewind between preflight and publish remains in place', async () => {
  const { sha, previous, remote, current, git } = repository();
  const rewind = remote('rev-parse', previous + '^');
  await expect(promote('out', sha, async () => {
    git('fetch', '--deepen=1', 'origin', 'vertra-live');
    remote('update-ref', 'refs/heads/vertra-live', rewind, previous);
    return true;
  })).rejects.toThrow();
  expect(current()).toBe(rewind);
});

test('a failed check cannot revert a concurrent manual promotion', async () => {
  const { sha, current, git } = repository();
  let manual;
  await expect(promote('out', sha, async (release) => {
    if (release.revision !== sha) return true;
    manual = git('commit-tree', 'HEAD^{tree}', '-p', current(), '-m', 'manual');
    git('push', '-q', 'origin', manual + ':vertra-live');
    return false;
  })).rejects.toThrow('Rollback skipped');
  expect(current()).toBe(manual);
});

test('install refuses damaged and mismatched archives without switching the active runtime', () => {
  folder = tmp();
  const src = join(folder, 'runtime');
  const out = join(folder, 'release');
  const dist = join(out, 'deploy/production');
  mkdirSync(src);
  writeFileSync(join(src, 'source'), initial.revision);
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'fixture', version: initial.version }));
  writeFileSync(join(src, 'start.sh'), 'echo test');
  execFileSync('bash', [join(import.meta.dir, 'bundle.sh'), src, out]);
  const install = () => execFileSync('sh', [join(dist, 'install.sh')], { stdio: 'pipe' });
  const active = join(dist, 'active');
  const archive = join(dist, 'openchamber.tar.gz');
  const original = readFileSync(archive);
  writeFileSync(active, 'runtime-b\n');
  mkdirSync(join(dist, 'runtime-b'));
  writeFileSync(join(dist, 'runtime-b/source'), initial.revision);
  writeFileSync(archive, 'bad');
  expect(install).toThrow();
  writeFileSync(archive, original);
  const manifest = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
  writeFileSync(join(out, 'package.json'), JSON.stringify({ ...manifest, revision: 'f'.repeat(40) }));
  expect(install).toThrow();
  expect(readFileSync(active, 'utf8')).toBe('runtime-b\n');
  expect(readFileSync(join(dist, 'runtime-b/source'), 'utf8')).toBe(initial.revision);
});
