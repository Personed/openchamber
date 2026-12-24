import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promote as publish, ready, recordStatus, waitForRelease } from './promote.mjs';

const promote = (folder, sha, wait, verify = async () => {}) => publish(folder, sha, wait, verify);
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
  const verified = [];
  await expect(promote('out', sha, async (release) => {
    checks.push(release.revision);
    return release.revision !== sha;
  }, async (commit) => {
    expect(remote('rev-parse', commit + '^')).toBe(remote('rev-parse', 'vertra-live'));
    verified.push(commit);
  })).rejects.toThrow('restored and healthy');
  expect(verified).toEqual([remote('rev-parse', 'vertra-live^'), remote('rev-parse', 'vertra-live')]);
  expect(remote('for-each-ref', 'refs/heads/vertra-candidate')).toBe('');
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

test('GitHub must confirm the exact deploy commit before live advances', async () => {
  const { sha, current, remote, previous } = repository();
  const approve = async (commit) => {
    expect(current()).toBe(previous);
    expect(remote('rev-parse', commit + '^')).toBe(previous);
    expect(JSON.parse(remote('show', commit + ':package.json')).revision).toBe(sha);
    throw new Error('GitHub check denied');
  };
  await expect(promote('out', sha, async () => true, approve)).rejects.toThrow('GitHub check denied');
  expect(current()).toBe(previous);
  expect(remote('for-each-ref', 'refs/heads/vertra-candidate')).toBe('');
});

test('superseded builds cannot publish while the release check is being recorded', async () => {
  const { sha, current, git, remote, previous } = repository();
  await promote('out', sha, async () => true, async () => {
    git('commit', '--allow-empty', '-qm', 'new main');
    git('push', '-q', 'origin', 'main');
  });
  expect(current()).toBe(previous);
  expect(remote('for-each-ref', 'refs/heads/vertra-candidate')).toBe('');
});

test('release checks require a trusted run, a matching SHA and the Actions app', async () => {
  const commit = 'a'.repeat(40);
  const env = {
    GITHUB_REPOSITORY: 'Personed/openchamber', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '1234', GH_TOKEN: 'fixture',
  };
  const sent = [];
  const send = async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push([url, options.method, body]);
    return Response.json({ ...body, creator: { login: 'github-actions[bot]' } }, { status: 201 });
  };
  for (const change of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_REPOSITORY: 'other/fork' }, { GH_TOKEN: '' }]) {
    await expect(recordStatus(commit, { ...env, ...change }, send)).rejects.toThrow('publisher');
  }
  expect(sent).toHaveLength(0);
  await recordStatus(commit, env, send);
  const body = {
    context: 'Vertra release verification', state: 'success',
    target_url: 'https://github.com/Personed/openchamber/actions/runs/1234',
  };
  expect(sent).toEqual([['https://api.github.com/repos/Personed/openchamber/statuses/' + commit, 'POST', body]]);
  await expect(recordStatus(commit, env, async () => new Response('', { status: 403 }))).rejects.toThrow('403');
  const delays = [];
  await expect(recordStatus(commit, env, async () => new Response('', { status: 502 }), async (ms) => {
    delays.push(ms);
  })).rejects.toThrow('502');
  expect(delays).toEqual([2000, 4000, 8000]);
  const backoff = [];
  const rateLimited = async () => {
    if (!backoff.length) return new Response('', { status: 403, headers: { 'retry-after': '65' } });
    return new Response('', { status: 429, headers: { 'retry-after': '3600' } });
  };
  await expect(recordStatus(commit, env, rateLimited, async (ms) => { backoff.push(ms); })).rejects.toThrow('429');
  expect(backoff).toEqual([65000]);
  for (const change of [{ context: 'other' }, { creator: { login: 'other' } }, { state: 'failure' }]) {
    const wrong = async () => Response.json({ ...body, creator: { login: 'github-actions[bot]' }, ...change }, { status: 201 });
    await expect(recordStatus(commit, env, wrong)).rejects.toThrow('Unexpected');
  }
});

test('a transient status failure during recovery retries only the restore commit', async () => {
  const { sha, remote, previous } = repository();
  const requests = [];
  const waits = [];
  const env = {
    GITHUB_REPOSITORY: 'Personed/openchamber', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '3456', GH_TOKEN: 'fixture',
  };
  const send = async (url, options) => {
    requests.push(url.split('/').pop());
    if (requests.length === 2) return new Response('', { status: 503 });
    if (requests.length === 3) throw new DOMException('timed out', 'TimeoutError');
    if (requests.length === 4) return new Response('', { status: 429, headers: { 'retry-after': '60' } });
    return Response.json({ ...JSON.parse(options.body), creator: { login: 'github-actions[bot]' } }, { status: 201 });
  };
  const verify = (commit) => recordStatus(commit, env, send, async (ms) => { waits.push(ms); });
  await expect(promote('out', sha, async (release) => release.revision !== sha, verify)).rejects.toThrow('restored and healthy');
  const restored = remote('rev-parse', 'vertra-live');
  expect(requests).toEqual([remote('rev-parse', 'vertra-live^'), restored, restored, restored, restored]);
  expect(waits).toEqual([2000, 4000, 60000]);
  expect(remote('rev-parse', 'vertra-live^{tree}')).toBe(remote('rev-parse', previous + '^{tree}'));
});
