import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGithubAppAgentGit } from './app-agent-git.js';
import { execGit } from '../git-process/index.js';

const roots = [];
const endpoint = 'https://github.com/octocat/project.git';
const identity = { appId: 1, userId: 2, grantEpoch: 'test-epoch', mode: 'development' };
const repository = { id: 77, owner: 'octocat', name: 'project', fullName: 'octocat/project', defaultBranch: 'main', private: true, archived: false, disabled: false };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } }).trim();

const fixture = async (options = {}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-app-agent-'));
  roots.push(root);
  const projectDirectory = path.join(root, 'project');
  const directory = path.join(root, 'worktree');
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-b', 'main', projectDirectory);
  git(projectDirectory, 'config', 'user.name', 'Fixture');
  git(projectDirectory, 'config', 'user.email', 'fixture@example.test');
  await fs.writeFile(path.join(projectDirectory, 'README.md'), 'base');
  git(projectDirectory, 'add', 'README.md');
  git(projectDirectory, 'commit', '-m', 'base');
  git(root, 'clone', '--bare', projectDirectory, remote);
  git(projectDirectory, 'remote', 'add', 'origin', endpoint);
  git(projectDirectory, 'worktree', 'add', '-b', 'placeholder', directory);
  const sessionId = 'session-test';
  const branch = `openchamber/agent-${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`;
  const snapshot = { ...identity, installationId: 12, repositoryId: 77, remoteUrl: endpoint, defaultBranch: 'main', private: true, branch, sessionId, revision: 1, directory, projectDirectory, commonDirectory: path.join(projectDirectory, '.git') };
  const authorizeSession = vi.fn(async () => snapshot);
  const revalidateSession = vi.fn(async () => snapshot);
  const audit = vi.fn(async () => {});
  const catalog = { authorizeRepository: vi.fn(async (_install, _repo, _permission) => ({ repository, accessToken: 'fixture-operation-secret', identity })) };
  const fetchImpl = vi.fn(async (url, init) => {
    const request = new URL(url);
    expect(request.origin).toBe('https://api.github.com');
    expect(init.redirect).toBe('error');
    if (request.pathname === `/repos/octocat/project/rules/branches/${encodeURIComponent(branch)}`) return Response.json([]);
    if (request.pathname === `/repos/octocat/project/branches/${encodeURIComponent(branch)}`) {
      return git(remote, 'branch', '--list', branch) ? Response.json({ name: branch, protected: false, commit: { sha: git(remote, 'rev-parse', branch) } }) : Response.json({}, { status: 404 });
    }
    throw new Error('Unexpected fixture request');
  });
  const network = [];
  const executeGit = async (binary, args, execOptions) => {
    if (args.includes(endpoint)) {
      network.push({ args, env: execOptions.env, cwd: execOptions.cwd });
      if (args.includes('push')) {
        expect(args).not.toContain('--force');
        expect(args).toContain('--no-follow-tags');
        expect(args).toContain('--recurse-submodules=no');
        expect(args.at(-1)).toMatch(new RegExp(`^[a-f0-9]{40}:refs/heads/${branch}$`));
      }
      expect(execOptions.cwd).not.toBe(directory);
      expect(JSON.stringify({ args, env: execOptions.env })).not.toContain('fixture-operation-secret');
      return execGit(binary, args.map((arg) => arg === endpoint ? remote : arg), { ...execOptions, env: { ...execOptions.env, GIT_ALLOW_PROTOCOL: 'file' } });
    }
    return execGit(binary, args, execOptions);
  };
  const service = createGithubAppAgentGit({ authorizeSession, revalidateSession, catalog, audit, executeGit, fetchImpl, ...options });
  const input = { sessionId, directory };
  return { service, input, snapshot, root, projectDirectory, directory, remote, branch, catalog, audit, network, authorizeSession, revalidateSession, fetchImpl };
};

afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

describe('GitHub App agent Git', () => {
  it('prepares only the assigned worktree branch without touching main', async () => {
    const { service, input, directory, branch, projectDirectory } = await fixture();
    const result = await service.prepare(input);
    expect(result).toMatchObject({ branch, created: true, headSha: git(directory, 'rev-parse', 'HEAD') });
    expect(git(directory, 'branch', '--show-current')).toBe(branch);
    expect(git(projectDirectory, 'branch', '--show-current')).toBe('main');
    expect(await service.prepare(input)).toMatchObject({ branch, created: false });
  });

  it('refuses to switch a dirty worktree', async () => {
    const { service, input, directory, catalog } = await fixture();
    await fs.writeFile(path.join(directory, 'README.md'), 'dirty');
    await expect(service.prepare(input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_DIRTY_WORKTREE' });
    expect(git(directory, 'branch', '--show-current')).toBe('placeholder');
    expect(catalog.authorizeRepository).not.toHaveBeenCalled();
  });

  it('pushes the pinned commit to the assigned branch, never main', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    await fs.writeFile(path.join(f.directory, 'feature.txt'), 'feature');
    git(f.directory, 'add', 'feature.txt');
    git(f.directory, 'commit', '-m', 'feature');
    const sha = git(f.directory, 'rev-parse', 'HEAD');
    const main = git(f.remote, 'rev-parse', 'main');
    expect(await f.service.push(f.input)).toMatchObject({ branch: f.branch, headSha: sha, state: 'succeeded' });
    expect(git(f.remote, 'rev-parse', f.branch)).toBe(sha);
    expect(git(f.remote, 'rev-parse', 'main')).toBe(main);
    expect(f.catalog.authorizeRepository).toHaveBeenCalledWith(12, 77, 'contents-write');
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(1);
    expect(JSON.stringify(f.audit.mock.calls)).not.toContain('fixture-operation-secret');
  });

  it('rejects workflow changes anywhere in outgoing history, even after a revert', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    await fs.mkdir(path.join(f.directory, '.github/workflows'), { recursive: true });
    await fs.writeFile(path.join(f.directory, '.github/workflows/test.yml'), 'changed');
    git(f.directory, 'add', '.github');
    git(f.directory, 'commit', '-m', 'workflow');
    git(f.directory, 'revert', '--no-edit', 'HEAD');
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_WORKFLOW_CHANGE' });
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalledWith(12, 77, 'contents-write');
  });

  it('blocks sensitive paths committed outside the managed tool even after removing them', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    await fs.writeFile(path.join(f.directory, '.env'), 'SYNTHETIC_TEST_VALUE=1');
    git(f.directory, 'add', '.env');
    git(f.directory, 'commit', '-m', 'test sensitive file');
    git(f.directory, 'rm', '.env');
    git(f.directory, 'commit', '-m', 'remove test sensitive file');
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_SENSITIVE_PATH_HISTORY' });
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalledWith(12, 77, 'contents-write');
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
  });

  it('does not force-push when the assigned remote branch has divergent work', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    const other = path.join(f.root, 'other');
    git(f.root, 'clone', f.remote, other);
    git(other, 'config', 'user.name', 'Fixture');
    git(other, 'config', 'user.email', 'fixture@example.test');
    git(other, 'switch', '-c', f.branch);
    await fs.writeFile(path.join(other, 'other.txt'), 'other');
    git(other, 'add', 'other.txt');
    git(other, 'commit', '-m', 'remote work');
    git(other, 'push', 'origin', f.branch);
    const expected = git(f.remote, 'rev-parse', f.branch);
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_NON_FAST_FORWARD' });
    expect(git(f.remote, 'rev-parse', f.branch)).toBe(expected);
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalledWith(12, 77, 'contents-write');
  });

  it('blocks LFS pointers in outgoing objects without issuing write credentials', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    await fs.writeFile(path.join(f.directory, 'large.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'1'.repeat(64)}\nsize 1234\n`);
    git(f.directory, 'add', 'large.bin');
    git(f.directory, 'commit', '-m', 'LFS object');
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_LFS_REQUIRED' });
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalledWith(12, 77, 'contents-write');
  });

  it('blocks publication when protection is unknown', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    f.fetchImpl.mockImplementation(async () => Response.json({}, { status: 403 }));
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_PROTECTION_UNVERIFIED' });
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
  });

  it('blocks publication after changing the grant during the write-token request', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    f.catalog.authorizeRepository.mockImplementation(async (_install, _repo, permission) => ({ repository, accessToken: 'fixture-operation-secret', identity: permission === 'contents-write' ? { ...identity, grantEpoch: 'different' } : identity }));
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AUTHORIZATION_CHANGED' });
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
  });

  it('rejects protected target rules even when the assigned branch does not exist', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    f.fetchImpl.mockImplementation(async () => Response.json([{ type: 'required_status_checks' }]));
    await expect(f.service.push(f.input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_PROTECTED_BRANCH' });
    expect(f.network.filter(({ args }) => args.includes('push'))).toHaveLength(0);
  });

  it('commits selected changes to the assigned branch without running hooks', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    const hooks = path.join(f.root, 'hooks');
    await fs.mkdir(hooks);
    const sentinel = path.join(f.root, 'hook-ran');
    await fs.writeFile(path.join(hooks, 'pre-commit'), `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o700 });
    git(f.directory, 'config', 'core.hooksPath', hooks);
    await fs.writeFile(path.join(f.directory, 'feature.txt'), 'feature');
    await fs.writeFile(path.join(f.directory, 'unrelated.txt'), 'unrelated');
    const result = await f.service.commit({ ...f.input, paths: ['feature.txt'], message: 'Implement feature' });
    expect(result).toMatchObject({ headSha: git(f.directory, 'rev-parse', 'HEAD'), branch: f.branch, state: 'succeeded' });
    expect(git(f.directory, 'show', '--format=', '--name-only', 'HEAD')).toBe('feature.txt');
    expect(git(f.directory, 'status', '--porcelain')).toBe('?? unrelated.txt');
    await expect(fs.stat(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalled();
  });

  it('refuses commit traversal and preexisting staged work', async () => {
    const f = await fixture();
    await expect(f.service.commit({ ...f.input, paths: ['README.md'], message: 'Wrong branch' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_BRANCH_REQUIRED' });
    await f.service.prepare(f.input);
    await expect(f.service.commit({ ...f.input, paths: ['../project/README.md'], message: 'Traversal' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_PATH' });
    await expect(f.service.commit({ ...f.input, paths: ['.env'], message: 'Secret' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_PATH' });
    await fs.writeFile(path.join(f.directory, 'README.md'), 'user staged');
    git(f.directory, 'add', 'README.md');
    await fs.writeFile(path.join(f.directory, 'feature.txt'), 'feature');
    const sha = git(f.directory, 'rev-parse', 'HEAD');
    await expect(f.service.commit({ ...f.input, paths: ['feature.txt'], message: 'Do not replace staged work' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INDEX_DIRTY' });
    expect(git(f.directory, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(f.directory, 'diff', '--cached', '--name-only')).toBe('README.md');
  });

  it('does not stage a deleted directory as a single selected file', async () => {
    const f = await fixture();
    await f.service.prepare(f.input);
    await fs.mkdir(path.join(f.directory, 'nested'));
    await fs.writeFile(path.join(f.directory, 'nested/one'), 'one');
    await fs.writeFile(path.join(f.directory, 'nested/two'), 'two');
    git(f.directory, 'add', 'nested');
    git(f.directory, 'commit', '-m', 'add nested files');
    await fs.rm(path.join(f.directory, 'nested'), { recursive: true });
    await expect(f.service.commit({ ...f.input, paths: ['nested'], message: 'Do not stage whole directory' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_PATH' });
    expect(git(f.directory, 'diff', '--cached', '--name-only')).toBe('');
  });
});
