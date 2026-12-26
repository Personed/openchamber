import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { execGit } from '../git-process/index.js';
import type { GitExecOptions } from '../git-process/index.js';
import { createGitCredentialBroker } from '../git/credential-broker.js';
import { normalizeGitRemoteEndpoint } from '../git/credential-resolver.js';
import { isolateManagedHome, managedBaseConfigArgs, managedEnvironment, managedHttpsConfigArgs } from '../git/managed-transport.js';
import { LFS_DISCOVERY_LIMITS, scanLfsPushObjects } from '../git/lfs-discovery.js';
import { GitHubAppError } from './app-api.js';
import type { GithubAppAgentSnapshot } from './app-agent-policy.js';
import type { GithubAppRepository } from './app-catalog.js';
import type { GitHubAppGrantIdentity } from './app-permissions.js';

type Input = { sessionId: string; directory: string; signal?: AbortSignal | undefined };
type Catalog = { authorizeRepository(installationId: number, repositoryId: number, profile: 'contents-read' | 'contents-write'): Promise<{ repository: GithubAppRepository; accessToken: string; identity: GitHubAppGrantIdentity }> };
type AuditEvent = Pick<GithubAppAgentSnapshot, 'sessionId' | 'installationId' | 'repositoryId' | 'appId' | 'userId' | 'revision' | 'branch'> & {
  operationId: string; action: 'prepare' | 'commit' | 'push'; phase: 'started' | 'succeeded' | 'failed' | 'outcome-unknown'; headSha: string; resultSha?: string; code?: string;
};
type Dependencies = {
  authorizeSession(input: Pick<Input, 'sessionId' | 'directory'>): Promise<GithubAppAgentSnapshot>;
  revalidateSession(snapshot: GithubAppAgentSnapshot): Promise<GithubAppAgentSnapshot>;
  catalog: Catalog;
  audit(event: AuditEvent): Promise<void>;
  gitBinary?: string;
  executeGit?: typeof execGit;
  fetchImpl?: typeof fetch;
};
type Git = (directory: string, args: string[], options?: GitExecOptions) => Promise<string>;

const shaPattern = /^[a-f0-9]{40}$/;
const remotePattern = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,98}\/[A-Za-z0-9_.-]{1,100}\.git$/;
const branchName = (snapshot: GithubAppAgentSnapshot) => `openchamber/agent-${crypto.createHash('sha256').update(snapshot.sessionId).digest('hex').slice(0, 24)}`;
const conflict = () => new GitHubAppError('GITHUB_APP_AUTHORIZATION_CHANGED', 409, 'GitHub App repository or agent authorization changed. Refresh the connection.');
const blocked = (code: string, message: string) => new GitHubAppError(code, 409, message);
const invalidCheckout = () => blocked('GITHUB_APP_AGENT_WORKTREE_REQUIRED', 'Use the assigned dedicated Git worktree for this session.');
const interrupted = () => blocked('GITHUB_APP_AGENT_CANCELLED', 'GitHub App Git operation was cancelled before publication.');
const unknownOutcome = () => blocked('GITHUB_APP_AGENT_OUTCOME_UNKNOWN', 'Publication may have completed. Inspect the assigned branch before retrying.');
const failed = () => new GitHubAppError('GITHUB_APP_AGENT_GIT_FAILED', 502, 'Managed Git operation failed. Verify the repository and connection.');
const protectedBranch = () => blocked('GITHUB_APP_AGENT_PROTECTED_BRANCH', 'Agent publication is not allowed on a protected branch.');
const protectionUnverified = () => blocked('GITHUB_APP_AGENT_PROTECTION_UNVERIFIED', 'Cannot verify the assigned branch protection. No publication was started.');
const invalidPath = () => blocked('GITHUB_APP_AGENT_INVALID_PATH', 'Select explicit repository-relative files, excluding credentials, secrets and workflows.');
const dirtyIndex = () => blocked('GITHUB_APP_AGENT_INDEX_DIRTY', 'The index already contains staged or unresolved work. Preserve those changes before committing.');
const safeFailure = (cause: unknown) => {
  if (cause instanceof GitHubAppError) return cause;
  if (cause instanceof Error && 'code' in cause) {
    switch (cause.code) {
      case 'GITHUB_APP_REAUTH_REQUIRED':
      case 'GITHUB_APP_NOT_CONNECTED': return new GitHubAppError(cause.code, 401, 'Connect or reauthorize the GitHub App.');
      case 'GITHUB_APP_AUTHORIZATION_CHANGED': return conflict();
      case 'GITHUB_APP_ACCESS_DENIED':
      case 'GITHUB_APP_REPOSITORY_UNAVAILABLE':
      case 'GITHUB_APP_INSTALLATION_UNAVAILABLE': return new GitHubAppError(cause.code, 403, 'GitHub App repository access is unavailable.');
      case 'GITHUB_APP_RATE_LIMITED': return new GitHubAppError(cause.code, 429, 'GitHub rate limit reached. Retry later.');
      case 'GITHUB_APP_STORAGE_UNAVAILABLE': return new GitHubAppError(cause.code, 503, 'GitHub App credential storage is unavailable.');
    }
  }
  return failed();
};

const checkNotCancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw interrupted(); };
const cleanEnvironment = (allowFile = false) => {
  const env = managedEnvironment(Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+)$/i.test(name))), process.platform);
  isolateManagedHome(env, process.platform);
  return { ...env, GIT_ALLOW_PROTOCOL: allowFile ? 'file' : '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_LFS_SKIP_SMUDGE: '1' };
};
const localConfig = () => [...managedBaseConfigArgs(process.platform), '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'protocol.ext.allow=never'];
const makeGit = (gitBinary: string, executeGit: typeof execGit, signal?: AbortSignal): Git => async (directory, args, options = {}) => {
  checkNotCancelled(signal);
  return (await executeGit(gitBinary, [...localConfig(), ...args], { cwd: directory, env: cleanEnvironment(), timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...options, encoding: 'utf8', signal })).stdout;
};
const optionalOutput = async (query: Promise<string>) => {
  try { return await query; } catch (error) { if (error instanceof Error && 'code' in error && error.code === 1) return ''; throw error; }
};
const validateSnapshot = (snapshot: GithubAppAgentSnapshot) => {
  if (snapshot.branch !== branchName(snapshot) || snapshot.branch === snapshot.defaultBranch || !remotePattern.test(snapshot.remoteUrl)
    || ![snapshot.directory, snapshot.projectDirectory, snapshot.commonDirectory].every(path.isAbsolute)) throw invalidCheckout();
};
const validateWorktree = async (snapshot: GithubAppAgentSnapshot, git: Git) => {
  validateSnapshot(snapshot);
  try {
    const directory = await fs.realpath(snapshot.directory);
    const common = await fs.realpath(snapshot.commonDirectory);
    const project = await fs.realpath(snapshot.projectDirectory);
    const top = (await git(directory, ['rev-parse', '--show-toplevel'])).trim();
    const gitCommon = await fs.realpath((await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
    const gitDir = await fs.realpath((await git(directory, ['rev-parse', '--absolute-git-dir'])).trim());
    if (directory !== snapshot.directory || directory === project || await fs.realpath(top) !== directory || gitCommon !== common || gitDir === common
      || path.dirname(gitDir) !== path.join(common, 'worktrees') || !(await fs.lstat(path.join(directory, '.git'))).isFile()) throw invalidCheckout();
    const configs = await git(directory, ['config', '--includes', '--get-all', 'remote.origin.url']);
    const pushes = await optionalOutput(git(directory, ['config', '--includes', '--get-all', 'remote.origin.pushurl']));
    const rewrites = await optionalOutput(git(directory, ['config', '--includes', '--name-only', '--get-regexp', '^url\\.']));
    if (configs.trim() !== snapshot.remoteUrl || (pushes && pushes.trim() !== snapshot.remoteUrl) || rewrites) throw conflict();
  } catch (cause) { if (cause instanceof GitHubAppError) throw cause; throw invalidCheckout(); }
};

const readHead = async (snapshot: GithubAppAgentSnapshot, git: Git, requireAssigned = true) => {
  await validateWorktree(snapshot, git);
  let ref: string;
  let headSha: string;
  try {
    ref = (await optionalOutput(git(snapshot.directory, ['symbolic-ref', '-q', 'HEAD']))).trim();
    headSha = (await git(snapshot.directory, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  } catch (cause) { throw safeFailure(cause); }
  if (!shaPattern.test(headSha) || (requireAssigned && ref !== `refs/heads/${snapshot.branch}`)) {
    throw blocked('GITHUB_APP_AGENT_BRANCH_REQUIRED', 'Prepare the assigned agent branch before publishing.');
  }
  return { ref, headSha };
};

export const readAgentHead = async (snapshot: GithubAppAgentSnapshot, gitBinary = 'git') => {
  const { headSha } = await readHead(snapshot, makeGit(gitBinary, execGit));
  return { headSha };
};

const auditRecord = (snapshot: GithubAppAgentSnapshot, operationId: string, action: AuditEvent['action'], headSha: string): AuditEvent => ({
  operationId, action, phase: 'started', headSha, sessionId: snapshot.sessionId, installationId: snapshot.installationId, repositoryId: snapshot.repositoryId,
  appId: snapshot.appId, userId: snapshot.userId, revision: snapshot.revision, branch: snapshot.branch,
});

const validateGrant = (snapshot: GithubAppAgentSnapshot, grant: Awaited<ReturnType<Catalog['authorizeRepository']>>) => {
  const { repository, identity, accessToken } = grant;
  if (repository.id !== snapshot.repositoryId || repository.private !== snapshot.private || repository.archived || repository.disabled || repository.defaultBranch !== snapshot.defaultBranch
    || `https://github.com/${repository.fullName}.git` !== snapshot.remoteUrl || repository.fullName !== `${repository.owner}/${repository.name}`
    || identity.mode !== 'development' || identity.appId !== snapshot.appId || identity.userId !== snapshot.userId || identity.grantEpoch !== snapshot.grantEpoch
    || !accessToken || /[\r\n\0]/.test(accessToken)) throw conflict();
};

const assertUnprotected = async (snapshot: GithubAppAgentSnapshot, grant: Awaited<ReturnType<Catalog['authorizeRepository']>>, expectedSha: string | undefined, fetchImpl: typeof fetch, signal?: AbortSignal) => {
  const repository = `/repos/${encodeURIComponent(grant.repository.owner)}/${encodeURIComponent(grant.repository.name)}`;
  const branch = encodeURIComponent(snapshot.branch);
  const request = async (suffix: string) => {
    checkNotCancelled(signal);
    try {
      return await fetchImpl(`https://api.github.com${repository}${suffix}`, {
        headers: { Authorization: `Bearer ${grant.accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
        redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
    } catch { throw protectionUnverified(); }
  };
  const rules = await request(`/rules/branches/${branch}`);
  if (!rules.ok || rules.headers.has('link')) throw protectionUnverified();
  const payload: unknown = await rules.json().catch(() => null);
  if (!Array.isArray(payload)) throw protectionUnverified();
  if (payload.length) throw protectedBranch();
  const current = await request(`/branches/${branch}`);
  if (current.status === 404 && !expectedSha) return;
  if (!current.ok) throw protectionUnverified();
  const result = z.object({ name: z.string(), protected: z.boolean(), commit: z.object({ sha: z.string().regex(shaPattern) }) }).safeParse(await current.json().catch(() => null));
  if (!result.success || result.data.name !== snapshot.branch) throw protectionUnverified();
  if (result.data.protected) throw protectedBranch();
  if (result.data.commit.sha !== expectedSha) throw conflict();
};

const sensitivePathKind = (candidate: string) => {
  const parts = candidate.toLowerCase().split('/');
  if (parts.slice(0, 2).join('/') === '.github/workflows') return 'workflow';
  if (parts.some(part => /^(?:\.git|\.ssh|\.env(?:\..*)?|\.npmrc|\.pypirc|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\..*)?|.*\.(?:pem|pfx|p12|key))$/.test(part))) return 'sensitive';
  return null;
};

const validCommitPaths = (paths: string[]) => {
  const parsed = z.array(z.string().min(1).max(1024)).min(1).max(100).safeParse(paths);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) throw invalidPath();
  for (const candidate of parsed.data) {
    if (candidate.includes('\\') || candidate.includes(':')
      || [...candidate].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
      || path.isAbsolute(candidate) || candidate.split('/').some(part => !part || part === '.' || part === '..')) throw invalidPath();
    if (sensitivePathKind(candidate)) throw invalidPath();
  }
  return parsed.data;
};

const ensureFilePaths = async (directory: string, paths: readonly string[], git: Git) => {
  for (const relative of paths) {
    let target = directory;
    let missing = false;
    const parts = relative.split('/');
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part);
      const item = await fs.lstat(target).catch((cause: unknown) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return null;
        throw cause;
      });
      if (!item) { missing = true; break; }
      if (index === parts.length - 1 ? !item.isFile() : !item.isDirectory()) throw invalidPath();
    }
    const index = await git(directory, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', relative]);
    if (index) {
      const entry = /^100(?:644|755) [a-f0-9]{40} 0\t([^\0]+)\0$/.exec(index);
      if (entry?.[1] !== relative) throw invalidPath();
    } else if (missing) throw invalidPath();
  }
  const attrs = (await git(directory, ['--literal-pathspecs', 'check-attr', '-z', 'filter', '--', ...paths])).split('\0');
  if (attrs.pop() !== '' || attrs.length !== paths.length * 3) throw invalidPath();
  for (const [index, relative] of paths.entries()) {
    if (attrs[index * 3] !== relative || attrs[index * 3 + 1] !== 'filter' || !['unspecified', 'unset'].includes(attrs[index * 3 + 2] ?? '')) {
      throw blocked('GITHUB_APP_AGENT_FILTER_REQUIRED', 'A selected file requires a Git content filter. Commit it through the normal Git workflow.');
    }
  }
};

const changedPaths = (output: string) => output.split('\0').filter(Boolean);
const assertSelected = (output: string, paths: readonly string[]) => {
  const changed = changedPaths(output);
  if (changed.some(file => !paths.includes(file))) throw dirtyIndex();
  if (!changed.length) throw blocked('GITHUB_APP_AGENT_NO_CHANGES', 'No changes to the selected files were found.');
};

const remoteRefs = (listing: string, defaultRef: string, agentRef: string) => {
  const refs = new Map<string, string>();
  for (const line of listing.split('\n').filter(Boolean)) {
    const parts = line.split('\t');
    const [sha, ref] = parts;
    if (parts.length !== 2 || !sha || !shaPattern.test(sha) || !ref || (ref !== defaultRef && ref !== agentRef) || refs.has(ref)) throw conflict();
    refs.set(ref, sha);
  }
  const defaultSha = refs.get(defaultRef);
  if (!defaultSha) throw conflict();
  return { defaultSha, agentSha: refs.get(agentRef) };
};

export function createGithubAppAgentGit({ authorizeSession, revalidateSession, catalog, audit, gitBinary = 'git', executeGit = execGit, fetchImpl = fetch }: Dependencies) {
  const active = new Set<string>();
  const run = async <Result extends { headSha: string }>(input: Input, action: AuditEvent['action'], task: (snapshot: GithubAppAgentSnapshot, git: Git, initialHead: { ref: string; headSha: string }) => Promise<Result>) => {
    const snapshot = await authorizeSession({ sessionId: input.sessionId, directory: input.directory });
    validateSnapshot(snapshot);
    if (snapshot.sessionId !== input.sessionId || snapshot.directory !== input.directory) throw conflict();
    const key = `${snapshot.repositoryId}:${snapshot.branch}`;
    if (active.has(key)) throw blocked('GITHUB_APP_AGENT_BUSY', 'A GitHub App Git operation is already running for this branch.');
    active.add(key);
    try {
      checkNotCancelled(input.signal);
      const git = makeGit(gitBinary, executeGit, input.signal);
      const initialHead = await readHead(snapshot, git, action !== 'prepare');
      const record = auditRecord(snapshot, crypto.randomUUID(), action, initialHead.headSha);
      await audit(record);
      let result: Result;
      try { result = await task(snapshot, git, initialHead); }
      catch (cause) {
        const error = safeFailure(cause);
        const uncertain = error.code === 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN';
        await audit({ ...record, phase: uncertain ? 'outcome-unknown' : 'failed', code: error.code }).catch(() => undefined);
        throw error;
      }
      try { await audit({ ...record, phase: 'succeeded', resultSha: result.headSha }); }
      catch { throw unknownOutcome(); }
      return result;
    } finally { active.delete(key); }
  };

  return Object.freeze({
    prepare: (input: Input) => run(input, 'prepare', async (snapshot, git, { ref, headSha }) => {
      const target = `refs/heads/${snapshot.branch}`;
      if (ref === target) return { branch: snapshot.branch, headSha, created: false };
      if ((await git(snapshot.directory, ['status', '--porcelain=v1', '--untracked-files=all'])).length) {
        throw blocked('GITHUB_APP_AGENT_DIRTY_WORKTREE', 'Commit or preserve the worktree changes before preparing the agent branch.');
      }
      if (await git(snapshot.directory, ['branch', '--list', snapshot.branch, '--format=%(refname)'])) {
        throw blocked('GITHUB_APP_AGENT_BRANCH_EXISTS', 'The assigned agent branch already exists in another checkout.');
      }
      await revalidateSession(snapshot);
      const current = await readHead(snapshot, git, false);
      if (current.ref !== ref || current.headSha !== headSha) throw conflict();
      if ((await git(snapshot.directory, ['status', '--porcelain=v1', '--untracked-files=all'])).length) {
        throw blocked('GITHUB_APP_AGENT_DIRTY_WORKTREE', 'The worktree changed while preparing the agent branch.');
      }
      await git(snapshot.directory, ['switch', '--no-guess', '--no-recurse-submodules', '--create', snapshot.branch, headSha]);
      const checked = await readHead(snapshot, git);
      if (checked.headSha !== headSha) throw conflict();
      return { branch: snapshot.branch, headSha, created: true };
    }),

    commit: (input: Input & { paths: string[]; message: string }) => run(input, 'commit', async (snapshot, git, { headSha }) => {
      const paths = validCommitPaths(input.paths);
      const message = z.string().trim().min(1).max(2000).refine(value => !value.includes('\0')).safeParse(input.message);
      if (!message.success) {
        throw blocked('GITHUB_APP_AGENT_INVALID_COMMIT', 'Provide a commit message of 1 to 2000 characters.');
      }
      const directory = snapshot.directory;
      const indexDiff = () => git(directory, ['diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '-z', headSha]);
      const gitDir = (await git(directory, ['rev-parse', '--absolute-git-dir'])).trim();
      for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        try { await fs.lstat(path.join(gitDir, marker)); throw dirtyIndex(); }
        catch (cause) { if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause; }
      }
      if (await indexDiff() || await git(directory, ['ls-files', '--unmerged'])) throw dirtyIndex();
      await ensureFilePaths(directory, paths, git);
      const configuredFilters = await optionalOutput(git(directory, ['config', '--includes', '--name-only', '--get-regexp', '^filter\\.']));
      const filterResets = configuredFilters.trim().split('\n').filter(Boolean).filter(key => /\.(?:clean|smudge|process|required)$/i.test(key))
        .flatMap(key => ['-c', `${key}=${key.toLowerCase().endsWith('.required') ? 'false' : ''}`]);
      await revalidateSession(snapshot);
      if ((await readHead(snapshot, git)).headSha !== headSha || await indexDiff()) throw dirtyIndex();
      await git(directory, [...filterResets, '--literal-pathspecs', 'add', '--', ...paths]);
      assertSelected(await indexDiff(), paths);
      const tree = (await git(directory, ['write-tree'])).trim();
      if (!shaPattern.test(tree)) throw failed();
      assertSelected(await git(directory, ['diff-tree', '--name-only', '--no-commit-id', '--no-renames', '-r', '-z', headSha, tree]), paths);
      let commitSha: string;
      try { commitSha = (await git(directory, ['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', headSha, '--no-gpg-sign', '-m', message.data])).trim(); }
      catch { throw blocked('GITHUB_APP_AGENT_COMMIT_FAILED', 'Could not create a commit. Check the Git identity and selected staged files.'); }
      if (!shaPattern.test(commitSha)) throw failed();
      await revalidateSession(snapshot);
      if ((await readHead(snapshot, git)).headSha !== headSha) throw conflict();
      try { await git(directory, ['update-ref', `refs/heads/${snapshot.branch}`, commitSha, headSha]); }
      catch { throw blocked('GITHUB_APP_AGENT_COMMIT_CONFLICT', 'The assigned branch changed. Selected edits remain staged.'); }
      if ((await readHead(snapshot, git)).headSha !== commitSha) throw unknownOutcome();
      return { branch: snapshot.branch, headSha: commitSha, state: 'succeeded' as const };
    }),

    push: (input: Input) => run(input, 'push', async (snapshot, git, { headSha }) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-app-push-'));
      const broker = createGitCredentialBroker();
      const agentRef = `refs/heads/${snapshot.branch}`;
      const defaultRef = `refs/heads/${snapshot.defaultBranch}`;
      const confirm = async () => {
        checkNotCancelled(input.signal);
        await revalidateSession(snapshot);
        const now = await readHead(snapshot, git);
        if (now.headSha !== headSha) throw conflict();
      };
      const transfer = async (profile: 'contents-read' | 'contents-write', args: string[], expectedSha?: string) => {
        await confirm();
        const grant = await catalog.authorizeRepository(snapshot.installationId, snapshot.repositoryId, profile);
        validateGrant(snapshot, grant);
        if (profile === 'contents-write') await assertUnprotected(snapshot, grant, expectedSha, fetchImpl, input.signal);
        await broker.start();
        await confirm();
        const lease = broker.issue({ operationId: crypto.randomUUID(), credential: { mode: 'managed', transport: 'https', username: 'x-access-token', password: grant.accessToken, allowedEndpoint: normalizeGitRemoteEndpoint(snapshot.remoteUrl) } });
        try {
          checkNotCancelled(input.signal);
          return await git(directory, [...managedHttpsConfigArgs(snapshot.remoteUrl, []), ...lease.gitConfigArgs, ...args], {
            env: { ...cleanEnvironment(), ...lease.env, GIT_ALLOW_PROTOCOL: 'https' }, timeout: 120_000,
          });
        } catch {
          if (profile === 'contents-write') throw unknownOutcome();
          throw failed();
        } finally { lease.revoke(); }
      };
      try {
        await git(directory, ['init', '--bare', '--template=', '.']);
        await git(directory, ['check-ref-format', defaultRef]);
        await git(directory, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', snapshot.commonDirectory, `${headSha}:refs/openchamber/pinned`], { env: cleanEnvironment(true), timeout: 120_000 });
        if ((await git(directory, ['rev-parse', '--verify', 'refs/openchamber/pinned^{commit}'])).trim() !== headSha) throw conflict();
        const list = () => transfer('contents-read', ['ls-remote', '--refs', '--heads', '--', snapshot.remoteUrl, defaultRef, agentRef]);
        const { defaultSha, agentSha } = remoteRefs(await list(), defaultRef, agentRef);
        await transfer('contents-read', ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', snapshot.remoteUrl,
          `${defaultRef}:refs/openchamber/base`, ...(agentSha ? [`${agentRef}:refs/openchamber/remote`] : []),
        ]);
        if ((await git(directory, ['rev-parse', '--verify', 'refs/openchamber/base^{commit}'])).trim() !== defaultSha
          || (agentSha && (await git(directory, ['rev-parse', '--verify', 'refs/openchamber/remote^{commit}'])).trim() !== agentSha)) throw conflict();
        if (!await optionalOutput(git(directory, ['merge-base', headSha, defaultSha]))) throw conflict();
        if (agentSha) {
          try { await git(directory, ['merge-base', '--is-ancestor', agentSha, headSha]); }
          catch { throw blocked('GITHUB_APP_AGENT_NON_FAST_FORWARD', 'The remote agent branch has newer work. A force push is not allowed.'); }
        }
        const revisions = await git(directory, ['rev-list', '--max-count=1025', headSha, '--not', defaultSha]);
        if (revisions.split('\n').filter(Boolean).length > 1024) throw blocked('GITHUB_APP_AGENT_HISTORY_LIMIT', 'Outgoing history is too large to validate safely. Ask the owner to review it.');
        if (revisions) {
          const outgoingPaths = changedPaths(await git(directory, ['diff-tree', '--stdin', '--root', '-m', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z'], { input: revisions }));
          if (outgoingPaths.some(file => sensitivePathKind(file) === 'workflow')) throw blocked('GITHUB_APP_AGENT_WORKFLOW_CHANGE', 'Agent publication cannot include GitHub Actions workflow changes, including reverted changes.');
          if (outgoingPaths.some(file => file.includes('\ufffd') || sensitivePathKind(file) === 'sensitive')) {
            throw blocked('GITHUB_APP_AGENT_SENSITIVE_PATH_HISTORY', 'Agent publication cannot contain credential or secret paths, including reverted changes.');
          }
        }
        const objectIds = await git(directory, ['rev-list', '--objects', '--no-object-names', headSha, '--not', defaultSha, ...(agentSha ? [agentSha] : [])], { maxBuffer: LFS_DISCOVERY_LIMITS.maxFilesBytes });
        const pointers = await scanLfsPushObjects(objectIds, async (args, bytes) => (await executeGit(gitBinary, [...localConfig(), ...args], {
          cwd: directory, env: cleanEnvironment(), input: bytes?.toString('utf8'), encoding: 'buffer', timeout: 30_000, maxBuffer: LFS_DISCOVERY_LIMITS.maxBatchBytes, signal: input.signal,
        })).stdout).catch(() => { throw blocked('GITHUB_APP_AGENT_LFS_UNVERIFIED', 'Cannot safely validate Git LFS publication for this history.'); });
        if (pointers.length) throw blocked('GITHUB_APP_AGENT_LFS_REQUIRED', 'This history contains Git LFS objects. Publish them through a separately authorized workflow.');
        if (agentSha !== headSha) {
          await transfer('contents-write', ['push', '--no-force', '--no-mirror', '--no-tags', '--no-follow-tags', '--recurse-submodules=no', '--no-verify', '--porcelain', '--', snapshot.remoteUrl, `${headSha}:${agentRef}`], agentSha);
          try {
            if (remoteRefs(await list(), defaultRef, agentRef).agentSha !== headSha) throw unknownOutcome();
          } catch { throw unknownOutcome(); }
        }
        return { branch: snapshot.branch, headSha, state: 'succeeded' as const };
      } finally {
        await broker.close().catch(() => undefined);
        await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    }),
  });
}
