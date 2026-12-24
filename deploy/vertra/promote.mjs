// Only the serialized main-branch job can move the deployment branch.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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

const checkName = 'Vertra release verification';

function retryDelay(response, attempt) {
  const after = Number(response.headers.get('retry-after')) * 1000;
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  const reset = exhausted ? Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now() + 1000 : 0;
  const limited = response.status === 429 || (response.status === 403 && (after > 0 || exhausted));
  if (!limited && response.status !== 408 && response.status < 500) return 0;
  const fallback = limited && !(after > 0 || reset > 0) ? 60000 : 2000;
  return Math.max(fallback * 2 ** attempt, after || 0, reset || 0);
}

export async function recordStatus(commit, env = process.env, send = fetch, pause = sleep) {
  if (!/^[0-9a-f]{40}$/.test(commit) || env.GITHUB_REPOSITORY !== 'Personed/openchamber' || env.GITHUB_REF !== 'refs/heads/main'
    || !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
    || !env.GH_TOKEN || !/^\d+$/.test(env.GITHUB_RUN_ID)) {
    throw new Error('Release verification requires the main branch publisher');
  }
  const run = 'https://github.com/Personed/openchamber/actions/runs/' + env.GITHUB_RUN_ID;
  const url = 'https://api.github.com/repos/Personed/openchamber/statuses/' + commit;
  const headers = {
    Authorization: 'Bearer ' + env.GH_TOKEN,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
  const body = JSON.stringify({ context: checkName, state: 'success', target_url: run });
  // Retrying the same status on the same SHA is safe even if only the reply was lost.
  const deadline = Date.now() + 8 * 60 * 1000;
  for (let attempt = 0; attempt < 4; attempt++) {
    let response;
    let result;
    try {
      response = await send(url, { method: 'POST', redirect: 'error', headers, body, signal: AbortSignal.timeout(15000) });
      if (response.status === 201) result = await response.json();
    } catch (error) {
      if (attempt >= 3 || !['TypeError', 'TimeoutError', 'AbortError'].includes(error.name)) throw error;
      await pause(2000 * 2 ** attempt);
      continue;
    }
    if (response.status !== 201) {
      const delay = retryDelay(response, attempt);
      if (!delay || attempt >= 3 || Date.now() + delay > deadline) {
        throw new Error('Release verification failed with HTTP ' + response.status);
      }
      await pause(delay);
      continue;
    }
    if (result?.context !== checkName || result.state !== 'success' || result.target_url !== run
      || result.creator?.login !== 'github-actions[bot]') throw new Error('Unexpected release verification response');
    return;
  }
  throw new Error('Release verification exhausted all attempts');
}

async function push(tree, parent, message, verify, source) {
  const commit = git('commit-tree', tree, '-p', parent, '-m', message);
  // GitHub needs the exact release commit before it can attach a check.
  // Vertra follows only the live branch. Never overwrite another staging ref.
  const stage = 'refs/heads/vertra-candidate/' + randomUUID();
  git('push', '--force-with-lease=' + stage + ':', 'origin', commit + ':' + stage);
  try {
    await verify(commit);
    if (source && remote('refs/heads/main') !== source) {
      console.log('Superseded during verification. No change.');
      return;
    }
    // Every update is a direct child. The exact lease also rejects a concurrent rewind.
    git('push', '--force-with-lease=' + target + ':' + parent, 'origin', commit + ':' + target);
    return commit;
  } finally {
    try {
      git('push', '--force-with-lease=' + stage + ':' + commit, 'origin', ':' + stage);
    } catch {
      // A cleanup failure must not suppress a health check or rollback.
      console.warn('::warning::Check temporary branch ' + stage + ' before removing it');
    }
  }
}

export async function promote(folder, sha, wait = waitForRelease, verify = recordStatus) {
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
  const current = await push(tree, previous, 'Deploy OpenChamber ' + release.version + ' from ' + sha, verify, sha);
  if (!current) return;
  if (await wait(release, 600)) return;
  if (remote(target) !== current) throw new Error('A newer deployment owns this branch. Rollback skipped.');
  await push(git('rev-parse', previous + '^{tree}'), current, 'Restore OpenChamber ' + before.version + ' from ' + before.revision, verify);
  if (!await wait(before, 600)) throw new Error('Previous package restored in Git. Check production immediately.');
  throw new Error('Deployment failed. Previous release restored and healthy.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await promote(resolve(process.argv[2]), process.env.GITHUB_SHA);
}
