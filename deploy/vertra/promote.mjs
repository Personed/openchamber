// Only the serialized main-branch job can move the deployment branch.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const target = 'refs/heads/vertra-live';
const healthUrl = 'https://openchamber.sp1.vertraweb.app/health';
const files = ['package.json', 'deploy/production/install.sh', 'deploy/production/launch.sh', 'deploy/production/openchamber.tar.gz'];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const remote = (ref) => git('ls-remote', '--exit-code', 'origin', ref).split(/\s/)[0];

export function ready(health, release) {
  // The original 2.12.1 deployment predates the revision field.
  const legacy = release.version === '2.12.1' && release.revision === '5af61350f0ddc4b5fbcf4dd26e4ea0fda9aab206';
  return health?.status === 'ok' && health.openchamberVersion === release.version
    && health.openCodeRunning === true && health.isOpenCodeReady === true
    && (health.openchamberRevision === release.revision || (legacy && health.openchamberRevision === undefined));
}

async function probe() {
  const response = await fetch(healthUrl, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

export async function waitForRelease(release, seconds, read = probe, pause = sleep) {
  const until = Date.now() + seconds * 1000;
  let matches = 0;
  do {
    const health = await read().catch(() => null);
    matches = ready(health, release) ? matches + 1 : 0;
    console.log('Expected', release.version, release.revision, 'consecutive ready checks:', matches);
    if (matches === 2) return true;
    await pause(10000);
  } while (Date.now() < until);
  return false;
}

function releaseTree(folder) {
  // Only these four files belong on the host. Never stage a checkout or a test profile.
  const temp = mkdtempSync(join(tmpdir(), 'vertra-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index') };
    const index = (...args) => execFileSync('git', args, { env, encoding: 'utf8' }).trim();
    for (const name of files) {
      const blob = git('hash-object', '-w', '--', join(folder, name));
      index('update-index', '--add', '--cacheinfo', '100644', blob, name);
    }
    return index('write-tree');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function push(tree, parent, message) {
  const commit = git('commit-tree', tree, '-p', parent, '-m', message);
  // Every update is a direct child. The exact lease also rejects a concurrent rewind.
  git('push', '--force-with-lease=' + target + ':' + parent, 'origin', commit + ':' + target);
  return commit;
}

export async function promote(folder, sha, wait = waitForRelease) {
  const release = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  const digest = createHash('sha256').update(readFileSync(join(folder, files[3]))).digest('hex');
  if (!/^[a-f0-9]{40}$/.test(sha) || release.revision !== sha || digest !== release.archiveSha256) {
    throw new Error('Wrong source or damaged release');
  }
  git('fetch', '--no-tags', '--depth=1', 'origin', target);
  const previous = git('rev-parse', 'FETCH_HEAD');
  const before = JSON.parse(git('show', previous + ':package.json'));
  if (!await wait(before, 90)) throw new Error('Current deployment is unhealthy or differs from the last release');
  if (before.revision === sha || remote('refs/heads/main') !== sha) {
    console.log('Already deployed or superseded. No change.');
    return;
  }
  const tree = releaseTree(folder);
  const current = push(tree, previous, 'Deploy OpenChamber ' + release.version + ' from ' + sha);
  if (await wait(release, 600)) return;
  if (remote(target) !== current) throw new Error('A newer deployment owns this branch. Rollback skipped.');
  push(git('rev-parse', previous + '^{tree}'), current, 'Restore OpenChamber ' + before.version + ' from ' + before.revision);
  if (!await wait(before, 600)) throw new Error('Previous package restored in Git. Check production immediately.');
  throw new Error('Deployment failed. Previous release restored and healthy.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await promote(resolve(process.argv[2]), process.env.GITHUB_SHA);
}
