import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGithubAppAgentResources } from './app-agent-resources.js';

const sha = '1'.repeat(40);
const snapshot = {
  installationId: 10, repositoryId: 20, appId: 30, userId: 40, grantEpoch: 'grant-epoch',
  revision: 1, private: true, defaultBranch: 'main', branch: 'openchamber/task-a',
  remoteUrl: 'https://github.com/demo/project.git', sessionId: 'session-a', directory: '/tmp/task-a',
  projectDirectory: '/tmp/project', commonDirectory: '/tmp/project/.git',
};
const repo = { id: 20, owner: 'demo', name: 'project', fullName: 'demo/project', private: true,
  defaultBranch: 'main', disabled: false, archived: false };
const identity = { appId: 30, userId: 40, grantEpoch: 'grant-epoch', mode: 'development' };
const validPr = {
  id: 21, number: 2, title: 'Implement fix', body: 'Describe change', state: 'open',
  draft: true, merged: false, user: { id: 40, login: 'demo' },
  head: { sha, ref: snapshot.branch, repo: { id: 20 } }, base: { ref: 'main', repo: { id: 20 } },
};
const validIssue = { id: 22, number: 7, title: 'Investigate issue', body: 'Context', state: 'open', user: { id: 40, login: 'demo' } };
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers });
const scopeToken = 'ghu-test-fake-scope-never-return';
const base = '/repos/demo/project';
const key = (url, init) => `${init.method ?? 'GET'} ${new URL(url).pathname}`;

let ledgerDirectory;
beforeEach(async () => { ledgerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'github-agent-ledger-')); });
afterEach(async () => { await fs.rm(ledgerDirectory, { recursive: true, force: true }); });

const fixture = (overrides = {}) => {
  const responses = new Map([
    [`GET ${base}/git/ref/heads/${snapshot.branch}`, () => json({ ref: `refs/heads/${snapshot.branch}`, object: { type: 'commit', sha } })],
    [`GET ${base}/git/ref/heads/main`, () => json({ ref: 'refs/heads/main', object: { type: 'commit', sha: '2'.repeat(40) } })],
    [`GET ${base}/pulls/2`, () => json(validPr)],
    [`GET ${base}/pulls`, () => json([validPr])],
    [`POST ${base}/pulls`, () => json(validPr, 201)],
    [`PATCH ${base}/pulls/2`, () => json(validPr)],
    [`GET ${base}/issues/7`, () => json(validIssue)],
    [`GET ${base}/issues`, () => json([validIssue])],
    [`POST ${base}/issues`, () => json(validIssue, 201)],
    [`PATCH ${base}/issues/7`, () => json(validIssue)],
    [`POST ${base}/issues/7/comments`, () => json({ id: 23, body: 'Context', user: { id: 40, login: 'demo' }, issue_url: 'https://api.github.com/repos/demo/project/issues/7' }, 201)],
    [`GET ${base}/commits/${sha}/check-runs`, () => json({ total_count: 1, check_runs: [{ id: 3, name: 'unit', head_sha: sha, status: 'completed', conclusion: 'success' }] })],
    [`GET ${base}/commits/${sha}/status`, () => json({ sha, total_count: 0, statuses: [] })],
    [`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [{ id: 4, name: 'build', head_sha: sha, status: 'completed', conclusion: 'success', repository: { id: 20 }, run_attempt: 1 }] })],
  ]);
  const calls = [];
  const authorizeSession = vi.fn(async () => snapshot);
  const revalidateSession = vi.fn(async () => {});
  const catalog = { authorizeRepository: vi.fn(async () => ({ repository: repo, identity, accessToken: scopeToken })) };
  const fetchImpl = vi.fn(async (url, init) => {
    expect(new URL(url).origin).toBe('https://api.github.com');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe(`Bearer ${scopeToken}`);
    const request = key(url, init);
    calls.push({ key: request, url: new URL(url), body: init.body && JSON.parse(init.body) });
    if (!responses.has(request)) throw new Error(`Unexpected request: ${request}`);
    return responses.get(request)();
  });
  const options = { authorizeSession, revalidateSession, catalog, ledgerDirectory, fetchImpl,
    readHead: vi.fn(async () => ({ headSha: sha })), ...overrides };
  const service = createGithubAppAgentResources(options);
  const execute = (action, input = {}, callId = 'call-one', context = {}) =>
    service.execute(action, input, { sessionId: snapshot.sessionId, directory: snapshot.directory, callId, ...context });
  return { execute, options, responses, calls, service, authorizeSession, revalidateSession, catalog };
};

describe('managed GitHub agent resources', () => {
  it('opens only a draft against the approved default branch, with a verified published head', async () => {
    const f = fixture();
    const result = await f.execute('github.pr.create', { title: validPr.title, body: validPr.body });
    expect(result).toMatchObject({ number: 2, headSha: sha, replayed: false });
    expect(f.calls.find(c => c.key.startsWith('POST'))?.body).toEqual({
      title: validPr.title, body: validPr.body, head: snapshot.branch, base: 'main', draft: true, maintainer_can_modify: false,
    });
    expect(f.catalog.authorizeRepository).toHaveBeenCalledWith(10, 20, 'pull-write');
    expect(JSON.stringify(result)).not.toContain(scopeToken);
  });

  it.each([
    ['github.pr.merge', {}], ['github.pr.create', { title: 'Unsafe', base: 'other' }],
    ['github.pr.create', { title: 'Unsafe', head: 'other' }], ['github.pr.update', { number: 2, title: 'Unsafe', state: 'closed' }],
    ['github.issue.comment', { number: 7, body: '/deploy' }], ['github.issue.create', { title: 'Hello @bot' }],
    ['github.issue.update', { number: 7, title: 'Unsafe', state: 'closed' }],
    ['github.ci.read', { sha: '2'.repeat(40) }], ['github.issue.get', { number: 7, owner: 'other' }],
  ])('rejects unsupported operation or unsafe argument without outbound access: %s', async (action, input) => {
    const f = fixture();
    await expect(f.execute(action, input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_REQUEST' });
    expect(f.calls).toEqual([]);
    expect(f.catalog.authorizeRepository).not.toHaveBeenCalled();
  });

  it('requires current grant for a read and refuses cross-app, cross-user or changed grant identities', async () => {
    const f = fixture();
    f.catalog.authorizeRepository.mockResolvedValue({ repository: repo, identity: { ...identity, userId: 41 }, accessToken: scopeToken });
    await expect(f.execute('github.issue.list')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_AUTHORIZATION_CHANGED' });
    expect(f.calls).toEqual([]);
    f.authorizeSession.mockRejectedValueOnce(Object.assign(new Error('Denied'), { code: 'GITHUB_APP_AGENT_DENIED' }));
    await expect(f.execute('github.issue.list')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_DENIED' });
  });

  it('does not create a pull request when the remote head differs from the assigned local HEAD', async () => {
    const f = fixture();
    f.responses.set(`GET ${base}/git/ref/heads/${snapshot.branch}`, () => json({
      ref: `refs/heads/${snapshot.branch}`, object: { type: 'commit', sha: '3'.repeat(40) },
    }));
    await expect(f.execute('github.pr.create', { title: validPr.title })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_TARGET_CHANGED' });
    expect(f.calls.some(c => c.key.startsWith('POST'))).toBe(false);
  });

  it('refuses update of a pull request from another repository, branch, author or SHA', async () => {
    const f = fixture();
    await f.execute('github.pr.create', { title: validPr.title, body: validPr.body }, 'create-pr');
    f.responses.set(`GET ${base}/pulls/2`, () => json({ ...validPr, head: { ...validPr.head, repo: { id: 99 } } }));
    await expect(f.execute('github.pr.update', { number: 2, title: validPr.title })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_TARGET_CHANGED' });
    expect(f.calls.some(c => c.key.startsWith('PATCH'))).toBe(false);
  });

  it('replays durable receipt across service restart only after rechecking authorization, with no duplicate write', async () => {
    const f = fixture();
    await f.execute('github.issue.create', { title: validIssue.title, body: validIssue.body });
    const restarted = createGithubAppAgentResources(f.options);
    const execute = input => restarted.execute('github.issue.create', input, {
      sessionId: snapshot.sessionId, directory: snapshot.directory, callId: 'call-one',
    });
    await expect(execute({ title: validIssue.title, body: validIssue.body })).resolves.toMatchObject({ number: 7, replayed: true });
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
    await expect(execute({ title: 'Different title' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_CONFLICT' });
    f.catalog.authorizeRepository.mockRejectedValueOnce(Object.assign(new Error('Revoked'), { code: 'GITHUB_APP_REAUTH_REQUIRED' }));
    await expect(execute({ title: validIssue.title, body: validIssue.body })).rejects.toHaveProperty('code', 'GITHUB_APP_REAUTH_REQUIRED');
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
    const files = await fs.readdir(ledgerDirectory);
    const disk = (await Promise.all(files.map(file => fs.readFile(path.join(ledgerDirectory, file), 'utf8')))).join('\n');
    expect(disk).not.toContain(scopeToken);
    expect(disk).not.toContain(validIssue.title);
    expect(disk).toContain(snapshot.sessionId);
  });

  it('records an ambiguous remote mutation and never resubmits it on replay', async () => {
    const f = fixture();
    f.responses.set(`POST ${base}/issues`, () => { throw new Error('Connection reset after possible write'); });
    const input = { title: validIssue.title };
    await expect(f.execute('github.issue.create', input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN' });
    await expect(f.execute('github.issue.create', input)).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN' });
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
  });

  it('allows issue updates/comments only for issues actually created in this grant', async () => {
    const f = fixture();
    const args = { number: 7, title: validIssue.title, body: validIssue.body };
    await expect(f.execute('github.issue.update', args, 'update-before')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_DENIED' });
    await f.execute('github.issue.create', { title: validIssue.title, body: validIssue.body });
    await expect(f.execute('github.issue.update', args, 'update-after')).resolves.toMatchObject({ number: 7 });
    await expect(f.execute('github.issue.comment', { number: 7, body: 'Context' }, 'comment-after')).resolves.toMatchObject({ number: 7 });
    expect(f.calls.filter(c => c.key.startsWith('PATCH'))).toHaveLength(1);
  });

  it('excludes pull requests from issues and does not expose token fields', async () => {
    const f = fixture();
    f.responses.set(`GET ${base}/issues`, () => json([validIssue, { ...validIssue, number: 8, pull_request: {} }]));
    const result = await f.execute('github.issue.list');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toHaveProperty('number', 7);
  });

  it('reports exact-sha CI state and never treats missing or wrong revision evidence as green', async () => {
    const f = fixture();
    const out = await f.execute('github.ci.read');
    expect(out).toMatchObject({ headSha: sha, state: 'success' });
    expect(f.calls.find(c => c.key.endsWith('/actions/runs'))?.url.searchParams.get('head_sha')).toBe(sha);
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [{
      id: 4, name: 'build', head_sha: '2'.repeat(40), status: 'completed', conclusion: 'success', repository: { id: 20 }, run_attempt: 1,
    }] }));
    await expect(f.execute('github.ci.read')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_RESPONSE' });
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 0, workflow_runs: [] }));
    f.responses.set(`GET ${base}/commits/${sha}/check-runs`, () => json({ total_count: 0, check_runs: [] }));
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'unknown' });
  });

  it('rejects archived repositories before mutation and authorization changed during preparation', async () => {
    const f = fixture();
    f.catalog.authorizeRepository.mockResolvedValueOnce({ repository: { ...repo, archived: true }, identity, accessToken: scopeToken });
    await expect(f.execute('github.issue.create', { title: validIssue.title })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_DENIED' });
    f.revalidateSession.mockRejectedValueOnce(Object.assign(new Error('Revoked'), { code: 'GITHUB_APP_AGENT_DENIED' }));
    await expect(f.execute('github.issue.create', { title: validIssue.title })).rejects.toHaveProperty('code', 'GITHUB_APP_AGENT_DENIED');
    expect(f.calls).toEqual([]);
  });
  it('does not duplicate a recorded call when approval is rotated for the same session', async () => {
    const f = fixture();
    await f.execute('github.issue.create', { title: validIssue.title, body: validIssue.body });
    f.authorizeSession.mockResolvedValue({ ...snapshot, grantEpoch: 'new-epoch', revision: 2 });
    f.catalog.authorizeRepository.mockResolvedValue({ repository: repo, identity: { ...identity, grantEpoch: 'new-epoch' }, accessToken: scopeToken });
    await expect(f.execute('github.issue.create', { title: validIssue.title, body: validIssue.body })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_CONFLICT' });
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
    await expect(f.execute('github.issue.create', { title: validIssue.title, body: validIssue.body }, 'new-call')).resolves.toMatchObject({ number: 7 });
  });

  it('does not replay issue creation while a concurrent caller performs the same action', async () => {
    const f = fixture();
    const input = { title: validIssue.title, body: validIssue.body };
    const results = await Promise.all([f.execute('github.issue.create', input), f.execute('github.issue.create', input)]);
    expect(results.map(result => result.replayed).sort()).toEqual([false, true]);
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
  });

  it('keeps provider refusal distinct from unknown outcome and preserves the error on replay', async () => {
    const f = fixture();
    f.responses.set(`POST ${base}/issues`, () => json({ message: scopeToken }, 429));
    await expect(f.execute('github.issue.create', { title: validIssue.title })).rejects.toMatchObject({ code: 'GITHUB_APP_RATE_LIMITED', status: 429 });
    await expect(f.execute('github.issue.create', { title: validIssue.title })).rejects.toMatchObject({ code: 'GITHUB_APP_RATE_LIMITED', status: 429 });
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
  });

  it('does not leak a credential if it is reflected in provider text and marks read text untrusted', async () => {
    const f = fixture();
    f.responses.set(`GET ${base}/issues/7`, () => json({ ...validIssue, body: scopeToken }));
    const result = await f.execute('github.issue.get', { number: 7 });
    expect(result.untrustedContent).toBe(true);
    expect(JSON.stringify(result)).not.toContain(scopeToken);
  });

  it('does not accept a PR response whose head changes during creation as a successful receipt', async () => {
    const f = fixture();
    f.responses.set(`POST ${base}/pulls`, () => json({ ...validPr, head: { ...validPr.head, sha: '2'.repeat(40) } }, 201));
    await expect(f.execute('github.pr.create', { title: validPr.title, body: validPr.body })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN' });
    await expect(f.execute('github.pr.create', { title: validPr.title, body: validPr.body })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN' });
    expect(f.calls.filter(c => c.key.startsWith('POST'))).toHaveLength(1);
  });

  it('validates running, failed, and incomplete CI evidence against the same SHA', async () => {
    const f = fixture();
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [{
      id: 4, name: 'build', head_sha: sha, status: 'in_progress', conclusion: null, repository: { id: 20 }, run_attempt: 1,
    }] }));
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'pending' });
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [{
      id: 4, name: 'build', head_sha: sha, status: 'completed', conclusion: 'failure', repository: { id: 20 }, run_attempt: 1,
    }] }));
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'failure' });
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [] }));
    await expect(f.execute('github.ci.read')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_INVALID_RESPONSE' });
  });

  it('allows an optional skipped job only in its successful suite and checks all requested names', async () => {
    const f = fixture();
    const build = { id: 5, name: 'build', head_sha: sha, status: 'completed', conclusion: 'success', check_suite: { id: 91 } };
    const publish = { ...build, id: 6, name: 'publish', conclusion: 'skipped' };
    const job = (extra) => f.responses.set(`GET ${base}/commits/${sha}/check-runs`, () => json({ total_count: 2, check_runs: [build, extra] }));
    job(publish);
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'unknown' });
    f.responses.set(`GET ${base}/actions/runs`, () => json({ total_count: 1, workflow_runs: [{
      id: 4, name: 'release', head_sha: sha, status: 'completed', conclusion: 'success', repository: { id: 20 }, run_attempt: 1, check_suite_id: 91,
    }] }));
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'success', checks: [build, publish] });
    for (const missing of ['publish', 'tests']) {
      await expect(f.execute('github.ci.read', { requiredChecks: ['build', missing] })).resolves.toMatchObject({ state: 'unknown', unverifiedChecks: [missing] });
    }
    await expect(f.execute('github.ci.read', { requiredChecks: ['build'] })).resolves.toMatchObject({ state: 'success' });
    job({ ...publish, name: 'build' });
    await expect(f.execute('github.ci.read', { requiredChecks: ['build'] })).resolves.toMatchObject({ state: 'unknown', unverifiedChecks: ['build'] });
    job({ ...publish, check_suite: { id: 92 } });
    await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state: 'unknown' });
    for (const [conclusion, state] of [['neutral', 'unknown'], ['failure', 'failure'], ['cancelled', 'failure']]) {
      job({ ...publish, conclusion });
      await expect(f.execute('github.ci.read')).resolves.toMatchObject({ state });
    }
  });

  it('requires reapproval if repository visibility changes before a managed operation', async () => {
    const f = fixture();
    f.catalog.authorizeRepository.mockResolvedValue({ repository: { ...repo, private: false }, identity, accessToken: scopeToken });
    await expect(f.execute('github.issue.list')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_AUTHORIZATION_CHANGED' });
    expect(f.calls).toEqual([]);
  });

  it('will not edit a human-opened PR even when the human is the same UAT user and uses the assigned branch', async () => {
    const f = fixture();
    const args = { number: 2, title: validPr.title, body: validPr.body };
    await expect(f.execute('github.pr.update', args, 'human-pr')).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_DENIED' });
    expect(f.calls.some(c => c.key.startsWith('PATCH'))).toBe(false);
    await f.execute('github.pr.create', { title: validPr.title, body: validPr.body }, 'agent-pr');
    await expect(f.execute('github.pr.update', args, 'agent-update')).resolves.toMatchObject({ number: 2, headSha: sha });
    expect(f.calls.filter(c => c.key.startsWith('PATCH'))).toHaveLength(1);
  });

});
