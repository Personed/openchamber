import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '../shared/object-guards.js';
import { startPiEngineServer } from './index.js';
import { probeMcpServer } from './mcp-probe.js';
import { computeDirectoryGitDiff, loadSessionIndex, persistSessionIndex } from './session-store.js';
import {
  captureGitTree,
  diffGitTrees,
  resolveTurnSnapshotRange,
  restoreGitTree,
} from './snapshots.js';
import type { SessionRecord } from './contracts.js';
import { ZERO_TOKENS } from './contracts.js';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

const makeGitRepo = (): string => {
  const dir = makeTempDir('oc-pi-gaps-git-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
};

describe('resolveTurnSnapshotRange', () => {
  const messages = [
    { id: 'u1', type: 'user' },
    { id: 'a1', type: 'assistant', snapshot: { start: 's1', end: 'e1', files: ['a.txt'] } },
    { id: 'u2', type: 'user' },
    { id: 'a2', type: 'assistant', snapshot: { start: 's2', end: 'e2', files: [] } },
  ];

  test('from a user message covers only that turn', () => {
    expect(resolveTurnSnapshotRange(messages, 'u1')).toEqual({ start: 's1', end: 'e1' });
    expect(resolveTurnSnapshotRange(messages, 'u2')).toEqual({ start: 's2', end: 'e2' });
  });

  test('without from, the last turn is used; unknown ids return null', () => {
    expect(resolveTurnSnapshotRange(messages)).toEqual({ start: 's2', end: 'e2' });
    expect(resolveTurnSnapshotRange(messages, 'nope')).toBeNull();
    expect(resolveTurnSnapshotRange(messages, 'u2', 'u1')).toBeNull();
  });

  test('a turn without a finished snapshot has no end', () => {
    const running = [
      { id: 'u1', type: 'user' },
      { id: 'a1', type: 'assistant', snapshot: { start: 's1', files: [] } },
    ];
    expect(resolveTurnSnapshotRange(running, 'u1')).toEqual({ start: 's1' });
  });
});

describe('snapshot diffs and restore', () => {
  test('diffGitTrees reports renames under the new path and honors context', async () => {
    const dir = makeGitRepo();
    const start = await captureGitTree(dir);
    git(dir, 'mv', 'a.txt', 'b.txt');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'one\nTWO\nthree\n');
    const end = await captureGitTree(dir);
    expect(start).toBeTruthy();
    expect(end).toBeTruthy();
    const diffs = await diffGitTrees(dir, start ?? '', end ?? '', 0);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.file).toBe('b.txt');
    expect(String(diffs[0]?.patch)).toContain('rename from a.txt');
    expect(String(diffs[0]?.patch)).not.toContain(' three');
  });

  test('restoreGitTree revives the old path and removes the renamed one', async () => {
    const dir = makeGitRepo();
    const start = await captureGitTree(dir);
    git(dir, 'mv', 'a.txt', 'b.txt');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    const changed = await restoreGitTree(dir, start ?? '');
    expect(changed.sort()).toEqual(['a.txt', 'b.txt', 'new.txt']);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'new.txt'))).toBe(false);
  });

  test('computeDirectoryGitDiff includes staged and untracked files', async () => {
    const dir = makeGitRepo();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\n');
    git(dir, 'add', 'a.txt');
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'hello\nworld\n');
    const diffs = await computeDirectoryGitDiff(dir);
    const byFile = new Map(diffs.map((d) => [String(d.file), d]));
    expect(byFile.get('a.txt')?.additions).toBe(1);
    expect(byFile.get('untracked.txt')?.status).toBe('added');
    expect(byFile.get('untracked.txt')?.additions).toBe(2);
    expect(String(byFile.get('untracked.txt')?.patch)).toContain('+hello');
  });
});

describe('session index persistence', () => {
  test('revert, outcome, and fork survive a persist/load round trip', () => {
    const dir = makeTempDir('oc-pi-gaps-index-');
    const indexPath = path.join(dir, 'index.json');
    const record: SessionRecord = {
      id: 'ses_1',
      projectID: 'prj_1',
      directory: dir,
      title: 'T',
      agent: 'build',
      cost: 0,
      tokens: ZERO_TOKENS,
      outcome: 'failed',
      fork: { sessionID: 'ses_0', boundary: { messageID: 'msg_1' } },
      revert: {
        messageID: 'msg_2',
        snapshot: 'abc123',
        files: [{ file: 'a.txt', patch: '', additions: 1, deletions: 0, status: 'modified' }],
      },
      time: { created: 1, updated: 2 },
    };
    persistSessionIndex(dir, indexPath, new Map([[record.id, record]]));
    const loaded = new Map<string, SessionRecord>();
    loadSessionIndex(indexPath, dir, loaded);
    expect(loaded.get('ses_1')?.outcome).toBe('failed');
    expect(loaded.get('ses_1')?.fork).toEqual(record.fork);
    expect(loaded.get('ses_1')?.revert).toEqual(record.revert);
  });
});

describe('MCP probe', () => {
  test('remote 401 reports needs_auth and sends configured headers', async () => {
    let seenAuth: string | undefined;
    const server = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      res.writeHead(401).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const port = isRecord(addr) ? addr.port : 0;
      const result = await probeMcpServer({
        name: 'remote',
        type: 'remote',
        disabled: false,
        policyDenied: false,
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { authorization: 'Bearer test-token' },
      }, os.tmpdir());
      expect(result.status).toBe('needs_auth');
      expect(seenAuth).toBe('Bearer test-token');
    } finally {
      server.close();
    }
  });
});

describe('MCP disconnect', () => {
  test('a status probe already in flight does not resurrect a disconnected server', async () => {
    const workDir = makeTempDir('oc-pi-gaps-mcp-work-');
    const agentDir = makeTempDir('oc-pi-gaps-mcp-agent-');
    let releaseProbe: () => void = () => undefined;
    let markProbeStarted: () => void = () => undefined;
    const probeStarted = new Promise<void>((resolve) => { markProbeStarted = resolve; });
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const mcpServer = http.createServer(async (_req, res) => {
      markProbeStarted();
      await probeGate;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = mcpServer.address();
      const port = isRecord(addr) ? addr.port : 0;
      fs.writeFileSync(path.join(workDir, 'opencode.json'), JSON.stringify({
        mcp: {
          servers: {
            remote: {
              type: 'remote',
              url: `http://127.0.0.1:${port}/mcp`,
              timeout: { startup: 30000 },
            },
          },
        },
      }));
      const engine = await startPiEngineServer({
        defaultDirectory: workDir,
        agentDir,
        inMemorySessions: true,
      });
      try {
        const directory = encodeURIComponent(workDir);
        const statusOf = async (): Promise<string> => {
          const res = await fetch(`${engine.url}/api/mcp?directory=${directory}`);
          const data: unknown = (await res.json()).data;
          const entry = Array.isArray(data) ? data.find((item) => isRecord(item) && item.name === 'remote') : undefined;
          return isRecord(entry) && isRecord(entry.status) ? String(entry.status.status) : 'missing';
        };
        const inFlight = statusOf();
        await probeStarted;
        const disconnect = await fetch(
          `${engine.url}/api/experimental/mcp/remote/disconnect?directory=${directory}`,
          { method: 'POST' },
        );
        expect(disconnect.status).toBe(204);
        releaseProbe();
        expect(await inFlight).toBe('disabled');
        expect(await statusOf()).toBe('disabled');
      } finally {
        await engine.stop();
      }
    } finally {
      releaseProbe();
      mcpServer.close();
    }
  });
});

describe('engine HTTP contract gaps', () => {
  test('pty list, reference list, credential label, and form cancel message', async () => {
    const workDir = makeTempDir('oc-pi-gaps-work-');
    const agentDir = makeTempDir('oc-pi-gaps-agent-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const pty = await fetch(`${engine.url}/api/pty`);
      expect(pty.status).toBe(200);
      expect((await pty.json()).data).toEqual([]);

      const reference = await fetch(`${engine.url}/api/reference`);
      expect(reference.status).toBe(200);
      expect((await reference.json()).data).toEqual([]);

      const createCred = await fetch(`${engine.url}/api/credential`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ integrationID: 'openai', value: { type: 'key', key: 'sk-test' } }),
      });
      expect(createCred.status).toBe(200);
      const credID = String((await createCred.json()).data.id);

      const rename = await fetch(`${engine.url}/api/credential/${encodeURIComponent(credID)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Work key' }),
      });
      expect(rename.status).toBe(204);
      const creds = (await (await fetch(`${engine.url}/api/credential`)).json()).data;
      expect(creds.find((c: { id: string }) => c.id === credID)?.label).toBe('Work key');

      const renameUnknown = await fetch(`${engine.url}/api/credential/cred_nope`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Nope' }),
      });
      expect(renameUnknown.status).toBe(404);
      const activateUnknown = await fetch(`${engine.url}/api/credential/cred_nope/activate`, { method: 'POST' });
      expect(activateUnknown.status).toBe(404);

      const sessionRes = await fetch(`${engine.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: workDir }),
      });
      const sessionID = String((await sessionRes.json()).data.id);

      const context = await fetch(`${engine.url}/api/session/${sessionID}/context`);
      expect(context.status).toBe(200);
      expect(Array.isArray((await context.json()).data)).toBe(true);

      const formRes = await fetch(`${engine.url}/api/session/${sessionID}/form`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Q', fields: [] }),
      });
      const formID = String((await formRes.json()).data.id);
      const cancel = await fetch(`${engine.url}/api/session/${sessionID}/form/${formID}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'not now' }),
      });
      expect(cancel.status).toBe(204);
      const formDetail = (await (await fetch(`${engine.url}/api/session/${sessionID}/form/${formID}`)).json()).data;
      expect(formDetail.state).toEqual({ status: 'cancelled', message: 'not now' });

      const disconnectUnknown = await fetch(`${engine.url}/api/experimental/mcp/nope/disconnect`, { method: 'POST' });
      expect(disconnectUnknown.status).toBe(404);
    } finally {
      await engine.stop();
    }
  });

  test('removing a custom provider from config unregisters it without restart', async () => {
    const workDir = makeTempDir('oc-pi-gaps-provider-');
    const agentDir = makeTempDir('oc-pi-gaps-agent3-');
    const configPath = path.join(workDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({
      provider: {
        'gaps-custom': {
          name: 'Gaps Custom',
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'test' },
          models: { 'gaps-model': { name: 'Gaps Model' } },
        },
      },
    }));
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const listIDs = async (): Promise<string[]> => {
        const res = await fetch(`${engine.url}/api/provider?directory=${encodeURIComponent(workDir)}`);
        const data: unknown = (await res.json()).data;
        return Array.isArray(data) ? data.filter(isRecord).map((p) => String(p.id)) : [];
      };
      expect(await listIDs()).toContain('gaps-custom');
      fs.writeFileSync(configPath, JSON.stringify({ provider: {} }));
      expect(await listIDs()).not.toContain('gaps-custom');
    } finally {
      await engine.stop();
    }
  });

  test('stage revert returns snapshot and file diffs, files:false stages conversation only', async () => {
    const workDir = makeGitRepo();
    const agentDir = makeTempDir('oc-pi-gaps-agent2-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const sessionRes = await fetch(`${engine.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: workDir }),
      });
      const sessionID = String((await sessionRes.json()).data.id);
      const record = engine.sessions.getRecord(sessionID);
      expect(record).toBeTruthy();
      if (!record) return;
      // Seed a finished turn snapshot the way onToolFilesTouched persists it.
      const start = await captureGitTree(workDir);
      fs.writeFileSync(path.join(workDir, 'a.txt'), 'one\nTWO\nthree\n');
      const live = await engine.sessions.ensureLiveSession(record);
      live.sessionManager.appendCustomEntry('openchamber-user-meta', { id: 'msg_user1', payload: { text: 'edit' } });
      live.sessionManager.appendMessage({ role: 'user', content: 'edit', timestamp: Date.now() });
      live.sessionManager.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        api: 'openai-completions',
        provider: 'openai',
        model: 'test-model',
        usage: {
          input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      });
      live.sessionManager.appendCustomEntry('openchamber-assistant-meta', {
        id: 'msg_asst1',
        snapshot: { start, end: await captureGitTree(workDir), files: ['a.txt'] },
      });

      const preStage = await captureGitTree(workDir);
      const stage = await fetch(`${engine.url}/api/session/${sessionID}/revert/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageID: 'msg_user1' }),
      });
      expect(stage.status).toBe(200);
      const staged = (await stage.json()).data;
      expect(staged.messageID).toBe('msg_user1');
      // Staging restores the workspace to the turn start at once; the
      // staged snapshot is the pre-stage tree clearing would restore.
      expect(staged.snapshot).toBe(preStage);
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).not.toContain('TWO');
      expect(staged.files).toHaveLength(1);
      expect(staged.files[0].file).toBe('a.txt');
      expect(staged.files[0].additions).toBe(1);

      const session = (await (await fetch(`${engine.url}/api/session/${sessionID}`)).json()).data;
      expect(session.revert.snapshot).toBe(preStage);
      expect(session.revert.files[0].file).toBe('a.txt');

      const stageNoFiles = await fetch(`${engine.url}/api/session/${sessionID}/revert/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageID: 'msg_user1', files: false }),
      });
      const stagedNoFiles = (await stageNoFiles.json()).data;
      expect(stagedNoFiles.snapshot).toBeUndefined();
      expect(stagedNoFiles.files).toBeUndefined();

      const diff = await fetch(`${engine.url}/api/session/${sessionID}/diff?from=msg_user1`);
      expect(diff.status).toBe(200);
      const diffData = (await diff.json()).data;
      expect(diffData).toHaveLength(1);
      expect(diffData[0].file).toBe('a.txt');
    } finally {
      await engine.stop();
    }
  });
});
