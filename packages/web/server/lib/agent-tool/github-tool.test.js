import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it } from 'vitest';
import { createAgentToolRuntime } from './runtime.js';
import { registerOpenChamberControlRoutes } from '../openchamber-control/routes.js';
import { createGithubAppAgentResources, GITHUB_APP_AGENT_RESOURCE_ACTIONS } from '../github/app-agent-resources.js';
import { bareActionAliases } from '../openchamber-control/actions.js';

const temporary = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))); });

const sessionID = 'ses_fixture';
const messageID = 'msg_fixture';
const callID = 'call_fixture';
const directory = '/workspace/authorized';
const input = { action: 'github.pr.create', title: 'Fixture pull request' };
const payload = { sessionID, messageID, callID, tool: 'openchamber_github', input };
const activeMessage = () => ({ id: messageID, type: 'assistant', content: [{ type: 'tool', name: 'openchamber_github', id: callID, state: { status: 'running', input: { action: input.action, parameters: { title: input.title } } } }] });

const fixture = async (executeResource) => {
  const instanceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-github-tool-'));
  temporary.push(instanceDir);
  const calls = [];
  const state = { enabled: true, access: true, message: activeMessage(), session: { id: sessionID, location: { directory } } };
  const runtime = createAgentToolRuntime({ crypto, fsPromises: fs, path, instanceDir, getActivePort: () => 3901,
    executeAction: async () => { throw new Error('GitHub writes must not reach the generic control service'); },
    assertWorkerAction: async () => {},
    githubAgent: {
      assertEnabled: async () => { if (!state.enabled) throw new Error('Managed GitHub tool disabled'); },
      readSession: async (id) => id === sessionID ? state.session : null,
      readMessage: async ({ sessionId, messageId }) => sessionId === sessionID && messageId === messageID ? state.message : null,
      execute: async (action, args, context) => {
        if (!state.access) throw new Error('Authorization revoked');
        calls.push({ action, args, context });
        return executeResource ? executeResource(action, args, context) : { number: 12, draft: true, headSha: 'a'.repeat(40) };
      },
    },
  });
  const app = express();
  runtime.registerRoutes(app, express);
  const token = runtime.createChildEnv().OPENCHAMBER_AGENT_TOOL_TOKEN;
  const call = (body, bearer = token) => request(app).post('/api/openchamber/agent-tool').set('Authorization', `Bearer ${bearer}`).send(body);
  return { state, calls, call, runtime, instanceDir };
};

it('uses the registered managed GitHub tool and binds a legitimate call to its canonical session', async () => {
  const { runtime, instanceDir, call, calls } = await fixture();
  const pluginDirectory = await runtime.materializePlugin({ includeControl: true, includeWeb: false });
  expect(pluginDirectory.startsWith(instanceDir)).toBe(true);
  const registered = new Map();
  const plugin = await import(pathToFileURL(path.join(pluginDirectory, 'index.js')).href);
  await plugin.default.setup({ tool: { transform: async (edit) => edit({ add: (tool) => registered.set(tool.name, tool), remove() {}, namespace() {} }) }, session: { hook: async () => {} } });
  expect(registered.get('openchamber_github').options.codemode).toBe(false);
  const githubActions = ['github.branch.prepare', 'github.commit', 'github.push', ...GITHUB_APP_AGENT_RESOURCE_ACTIONS];
  expect(new Set(registered.get('openchamber_github').input.properties.action.enum))
    .toEqual(new Set([...githubActions, ...Object.keys(bareActionAliases(githubActions))]));
  const response = await call(payload);
  expect(response.body).toMatchObject({ ok: true, action: input.action, data: { number: 12, draft: true } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ action: input.action, args: { title: input.title }, context: { directory, sessionId: sessionID } });
  expect(calls[0].context.callId).toContain(callID);
});

it('rejects forged actor, call, directory, input, unknown action, unauthorized token and revoked access before an operation', async () => {
  const { state, call, calls } = await fixture();
  for (const forged of [
    { ...payload, sessionID: 'ses_other' }, { ...payload, callID: 'call_other' }, { ...payload, messageID: 'msg_other' },
    { ...payload, contextDirectory: '/workspace/other' }, { ...payload, tool: 'openchamber' },
    { ...payload, input: { ...input, title: 'Forged change' } }, { ...payload, input: { action: 'github.merge', number: 12 } },
    { ...payload, input: { ...input, repositoryId: 999 } },
  ]) expect((await call(forged)).body.ok).toBe(false);
  expect((await call(payload, 'untrusted-token')).status).toBe(401);
  state.enabled = false;
  expect((await call(payload)).body.ok).toBe(false);
  state.enabled = true;
  state.access = false;
  expect((await call(payload)).body.ok).toBe(false);
  state.access = true;
  state.message = { ...activeMessage(), content: [{ ...activeMessage().content[0], state: { status: 'completed', input } }] };
  expect((await call(payload)).body.ok).toBe(false);
  expect(calls).toEqual([]);
});


it('sends a real scoped resource request for a managed agent call, and replays its audited result without duplicate remote writes', async () => {
  const ledgerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-github-tool-ledger-'));
  temporary.push(ledgerDirectory);
  const sha = 'a'.repeat(40);
  const branch = 'openchamber/test-task';
  const token = 'fixture-scoped-token-never-in-result';
  const identity = { appId: 1, userId: 2, grantEpoch: 'a'.repeat(43), mode: 'development' };
  const repo = { id: 4, owner: 'fixture', name: 'project', fullName: 'fixture/project', defaultBranch: 'main', private: true, archived: false, disabled: false };
  const snapshot = { appId: 1, userId: 2, installationId: 3, repositoryId: 4, revision: 1, grantEpoch: identity.grantEpoch, sessionId: sessionID, directory, branch, private: true,
    remoteUrl: 'https://github.com/fixture/project.git', defaultBranch: 'main', projectDirectory: '/workspace/project', commonDirectory: '/workspace/project/.git' };
  const writes = [];
  let profileExpected = 'pull-write', ciConclusion = 'failure';
  const resource = createGithubAppAgentResources({ ledgerDirectory,
    authorizeSession: async (caller) => { expect(caller).toEqual({ sessionId: sessionID, directory }); return snapshot; },
    revalidateSession: async (value) => { expect(value).toEqual(snapshot); },
    readHead: async () => ({ headSha: sha }),
    catalog: { authorizeRepository: async (installationId, repositoryId, profile) => { expect([installationId, repositoryId, profile]).toEqual([3, 4, profileExpected]); return { repository: repo, identity, accessToken: token }; } },
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      expect(parsed.origin).toBe('https://api.github.com');
      expect(init.headers.Authorization).toBe('Bearer ' + token);
      expect(init.redirect).toBe('error');
      const refRoot = '/repos/fixture/project/git/ref/heads/';
      if (parsed.pathname === refRoot + branch || parsed.pathname === refRoot + 'main') return Response.json({ ref: 'refs/heads/' + parsed.pathname.slice(refRoot.length), object: { type: 'commit', sha } });
      if (parsed.pathname === '/repos/fixture/project/pulls' && init.method === 'POST') {
        writes.push(JSON.parse(init.body));
        return Response.json({ id: 42, number: 12, title: input.title, body: '', state: 'open', draft: true, merged: false,
          user: { id: 2, login: 'fixture' }, head: { sha, ref: branch, repo: { id: 4 } }, base: { ref: 'main', repo: { id: 4 } } }, { status: 201 });
      }
      if (parsed.pathname === `/repos/fixture/project/commits/${sha}/check-runs`) return Response.json({ total_count: 1, check_runs: [{ id: 43, name: 'test', head_sha: sha, status: 'completed', conclusion: ciConclusion }] });
      if (parsed.pathname === `/repos/fixture/project/commits/${sha}/status`) return Response.json({ sha, total_count: 0, statuses: [] });
      if (parsed.pathname === '/repos/fixture/project/actions/runs') { expect(parsed.searchParams.get('head_sha')).toBe(sha); return Response.json({ total_count: 1, workflow_runs: [{ id: 44, name: 'test workflow', head_sha: sha, status: 'completed', conclusion: ciConclusion, repository: { id: 4 }, run_attempt: 1 }] }); }
      throw new Error('Unexpected GitHub fixture request');
    },
  });
  const { call, state } = await fixture(resource.execute);
  const first = await call(payload);
  expect(first.body).toMatchObject({ ok: true, data: { number: 12, headSha: sha, replayed: false } });
  const retry = await call(payload);
  expect(retry.body).toMatchObject({ ok: true, data: { number: 12, headSha: sha, replayed: true } });
  expect(writes).toEqual([{ title: input.title, head: branch, base: 'main', draft: true, maintainer_can_modify: false }]);
  expect(JSON.stringify([first.body, retry.body])).not.toContain(token);
  profileExpected = 'ci-read';
  const ciInput = { action: 'github.ci.read', requiredChecks: ['test'] };
  state.message = { id: messageID, type: 'assistant', content: [{ type: 'tool', name: 'openchamber_github', id: 'call_ci', state: { status: 'running', input: ciInput } }] };
  const ci = await call({ ...payload, callID: 'call_ci', input: ciInput });
  expect(ci.body).toMatchObject({ ok: true, data: { headSha: sha, state: 'failure', unverifiedChecks: ['test'], untrustedContent: true } });
  ciConclusion = 'success';
  const retryCI = await call({ ...payload, callID: 'call_ci', input: ciInput });
  expect(retryCI.body).toMatchObject({ ok: true, data: { headSha: sha, state: 'success', unverifiedChecks: [] } });
  expect(JSON.stringify([ci.body, retryCI.body])).not.toContain(token);
  const ledgerFiles = await fs.readdir(ledgerDirectory);
  expect(ledgerFiles.length).toBeGreaterThan(0);
  for (const name of ledgerFiles) expect(await fs.readFile(path.join(ledgerDirectory, name), 'utf8')).not.toContain(token);
});


it('refuses managed GitHub actions at the ordinary control API before generic dispatch', async () => {
  const app = express();
  registerOpenChamberControlRoutes(app, { controlService: { execute: async () => { throw new Error('Must not dispatch GitHub writes'); } } });
  const response = await request(app).post('/api/openchamber/control').send({ action: 'github.push', input: {} });
  expect(response.status).toBe(403);
  expect(response.body.error).toContain('openchamber_github');
});
