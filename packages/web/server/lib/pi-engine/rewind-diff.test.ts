import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { startPiEngineServer } from './index.js';
import { PiBlobStore, projectEntriesToWireMessages } from './session-projection.js';
import { computeDirectoryGitDiff, loadSessionIndex, persistSessionIndex } from './session-store.js';
import {
  captureGitTree,
  diffGitTrees,
  resolveTurnSnapshotRange,
  restoreGitTree,
} from './snapshots.js';
import type { JsonObject } from '../shared/json-values.js';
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
  const dir = makeTempDir('oc-rewind-diff-git-');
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
  test('a staged revert survives a persist/load round trip', () => {
    const dir = makeTempDir('oc-rewind-diff-index-');
    const indexPath = path.join(dir, 'index.json');
    const record: SessionRecord = {
      id: 'ses_1',
      projectID: 'prj_1',
      directory: dir,
      title: 'T',
      agent: 'build',
      cost: 0,
      tokens: ZERO_TOKENS,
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
    expect(loaded.get('ses_1')?.revert).toEqual(record.revert);
  });
});

const seedTurn = async (
  engine: Awaited<ReturnType<typeof startPiEngineServer>>,
  sessionID: string,
  workDir: string,
): Promise<{ start: string | null }> => {
  const record = engine.sessions.getRecord(sessionID);
  expect(record).toBeTruthy();
  if (!record) return { start: null };
  const start = await captureGitTree(workDir);
  fs.writeFileSync(path.join(workDir, 'a.txt'), 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(workDir, 'notes.txt'), 'agent note\n');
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
    snapshot: { start, end: await captureGitTree(workDir), files: ['a.txt', 'notes.txt'] },
  });
  return { start };
};

const createSession = async (
  engine: Awaited<ReturnType<typeof startPiEngineServer>>,
  workDir: string,
): Promise<string> => {
  const sessionRes = await fetch(`${engine.url}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ directory: workDir }),
  });
  return String((await sessionRes.json()).data.id);
};

const postJson = async (url: string, body: JsonObject): Promise<Response> => fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('rewind and turn diff over HTTP', () => {
  test('staging a file rewind restores the workspace, clearing brings it back', async () => {
    const workDir = makeGitRepo();
    const agentDir = makeTempDir('oc-rewind-diff-agent-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const sessionID = await createSession(engine, workDir);
      const { start } = await seedTurn(engine, sessionID, workDir);

      const stage = await postJson(`${engine.url}/api/session/${sessionID}/revert/stage`, { messageID: 'msg_user1' });
      expect(stage.status).toBe(200);
      const staged = (await stage.json()).data;
      expect(staged.messageID).toBe('msg_user1');
      // The staged snapshot is the pre-stage tree Restore returns to.
      expect(staged.snapshot).toBeTruthy();
      expect(staged.snapshot).not.toBe(start);
      const stagedFiles: Array<{ file: string; status: string; additions: number; deletions: number }> = staged.files;
      const byFile = new Map(stagedFiles.map((f) => [f.file, f]));
      expect(byFile.get('a.txt')?.deletions).toBe(1);
      expect(byFile.get('notes.txt')?.status).toBe('deleted');
      // Staging already restored the workspace to the turn start.
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
      expect(fs.existsSync(path.join(workDir, 'notes.txt'))).toBe(false);

      const session = (await (await fetch(`${engine.url}/api/session/${sessionID}`)).json()).data;
      expect(session.revert.snapshot).toBe(staged.snapshot);
      expect(session.revert.files).toHaveLength(2);

      // A conversation-only rewind is refused while the file rewind is staged.
      const refused = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/conversation-only`,
        { messageID: 'msg_user1' },
      );
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe('openchamber:staged-file-revert');

      // Clearing (Restore all) brings the staged workspace back.
      const clear = await fetch(`${engine.url}/api/session/${sessionID}/revert`, { method: 'DELETE' });
      expect(clear.status).toBe(204);
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
      expect(fs.readFileSync(path.join(workDir, 'notes.txt'), 'utf8')).toBe('agent note\n');
      const restored = (await (await fetch(`${engine.url}/api/session/${sessionID}`)).json()).data;
      expect(restored.revert).toBeUndefined();

      // The turn diff resolves from/to to the turn snapshot range, so an
      // outside edit made afterwards stays out of it.
      fs.writeFileSync(path.join(workDir, 'a.txt'), 'outside\n');
      const diff = await fetch(`${engine.url}/api/session/${sessionID}/diff?from=msg_user1`);
      expect(diff.status).toBe(200);
      const diffData = (await diff.json()).data;
      const diffFiles: Array<{ file: string; status: string; additions: number; patch: string }> = diffData;
      const diffByFile = new Map(diffFiles.map((d) => [d.file, d]));
      expect(diffByFile.get('a.txt')?.additions).toBe(1);
      expect(String(diffByFile.get('a.txt')?.patch)).not.toContain('outside');
      expect(diffByFile.get('notes.txt')?.status).toBe('added');

      // Without from/to the diff is the last turn's, not the working tree's:
      // a file added outside the turn stays out of it too.
      fs.writeFileSync(path.join(workDir, 'outside.txt'), 'outside\n');
      const lastTurn = await fetch(`${engine.url}/api/session/${sessionID}/diff`);
      expect(lastTurn.status).toBe(200);
      const lastTurnFiles: Array<{ file: string; patch: string }> = (await lastTurn.json()).data;
      expect(lastTurnFiles).toEqual(diffData);
      expect(lastTurnFiles.map((d) => d.file).sort()).toEqual(['a.txt', 'notes.txt']);
      expect(String(lastTurnFiles.find((d) => d.file === 'a.txt')?.patch)).not.toContain('outside');

      // A turn captured with snapshots off has no snapshot range, so its
      // diff is empty even though the working tree is dirty.
      const noSnapshotID = await createSession(engine, workDir);
      const noSnapshotRecord = engine.sessions.getRecord(noSnapshotID);
      expect(noSnapshotRecord).toBeTruthy();
      if (noSnapshotRecord) {
        const live = await engine.sessions.ensureLiveSession(noSnapshotRecord);
        live.sessionManager.appendCustomEntry('openchamber-user-meta', { id: 'msg_user2', payload: { text: 'edit' } });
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
      }
      const noSnapshot = await fetch(`${engine.url}/api/session/${noSnapshotID}/diff`);
      expect(noSnapshot.status).toBe(200);
      expect((await noSnapshot.json()).data).toEqual([]);

      // A missing session answers with the tagged error the SDK client
      // maps to 404; a plain { error } body loses the status entirely.
      const missing = await fetch(`${engine.url}/api/session/ses_missing`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ _tag: 'SessionNotFoundError', sessionID: 'ses_missing' });
    } finally {
      await engine.stop();
    }
  });

  test('conversation-only rewind stages a marker, redoes, clears, and never touches files', async () => {
    const workDir = makeGitRepo();
    const agentDir = makeTempDir('oc-rewind-diff-agent2-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const sessionID = await createSession(engine, workDir);
      await seedTurn(engine, sessionID, workDir);
      const marker = 'openchamber:conversation-revert:v1';

      const stage = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/conversation-only`,
        { messageID: 'msg_user1' },
      );
      expect(stage.status).toBe(200);
      expect((await stage.json()).data).toEqual({ messageID: 'msg_user1', partID: marker, files: [] });
      const session = (await (await fetch(`${engine.url}/api/session/${sessionID}`)).json()).data;
      expect(session.revert).toEqual({ messageID: 'msg_user1', partID: marker, files: [] });
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
      expect(fs.existsSync(path.join(workDir, 'notes.txt'))).toBe(true);

      // Redo needs the expected boundary; a stale one is refused.
      const stale = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/conversation-only`,
        { messageID: 'msg_user2', expectedMessageID: 'msg_other' },
      );
      expect(stale.status).toBe(409);
      const redo = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/conversation-only`,
        { messageID: 'msg_user2', expectedMessageID: 'msg_user1' },
      );
      expect(redo.status).toBe(200);
      expect((await redo.json()).data.messageID).toBe('msg_user2');

      // Committing a conversation-only rewind keeps workspace bytes.
      fs.writeFileSync(path.join(workDir, 'a.txt'), 'my edit\n');
      const commit = await postJson(`${engine.url}/api/session/${sessionID}/revert/commit`, {});
      expect(commit.status).toBe(204);
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('my edit\n');
      expect(fs.existsSync(path.join(workDir, 'notes.txt'))).toBe(true);

      // Stage again and clear through the conversation-only route.
      await postJson(`${engine.url}/api/session/${sessionID}/revert/conversation-only`, { messageID: 'msg_user1' });
      const clear = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/conversation-only`,
        { messageID: 'msg_user1', clear: true },
      );
      expect(clear.status).toBe(200);
      const cleared = (await (await fetch(`${engine.url}/api/session/${sessionID}`)).json()).data;
      expect(cleared.revert).toBeUndefined();
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('my edit\n');
    } finally {
      await engine.stop();
    }
  });

  test('stage with files:false stages conversation only through the stage route', async () => {
    const workDir = makeGitRepo();
    const agentDir = makeTempDir('oc-rewind-diff-agent3-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const sessionID = await createSession(engine, workDir);
      await seedTurn(engine, sessionID, workDir);
      const stage = await postJson(
        `${engine.url}/api/session/${sessionID}/revert/stage`,
        { messageID: 'msg_user1', files: false },
      );
      expect(stage.status).toBe(200);
      const staged = (await stage.json()).data;
      expect(staged.snapshot).toBeUndefined();
      expect(staged.files).toBeUndefined();
      expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
    } finally {
      await engine.stop();
    }
  });
});

describe('message projection identities', () => {
  test('repeated tool call ids across turns get distinct part ids', () => {
    const mgr = SessionManager.inMemory(makeTempDir('oc-rewind-diff-projection-'));
    const usage = {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const turn = (base: number, userID: string): void => {
      mgr.appendCustomEntry('openchamber-user-meta', { id: userID, payload: { text: 'Write' } });
      mgr.appendMessage({ role: 'user', content: 'Write', timestamp: base });
      mgr.appendMessage({
        role: 'assistant',
        content: [{
          type: 'toolCall', id: 'call_notes_1_1', name: 'write',
          arguments: { path: 'notes/verify-notes.md', content: 'x' },
        }],
        api: 'openai-completions',
        provider: 'openai',
        model: 'test-model',
        usage,
        stopReason: 'toolUse',
        timestamp: base + 1,
      });
      mgr.appendMessage({
        role: 'toolResult',
        toolCallId: 'call_notes_1_1',
        toolName: 'write',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: base + 2,
      });
      mgr.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        api: 'openai-completions',
        provider: 'openai',
        model: 'test-model',
        usage,
        stopReason: 'stop',
        timestamp: base + 3,
      });
      mgr.appendCustomEntry('openchamber-assistant-meta', { id: `msg_final_${userID}` });
      mgr.appendCustomEntry('openchamber-assistant-meta', {
        id: `msg_tool_${userID}`,
        snapshot: { start: 's', end: 'e', files: ['notes/verify-notes.md'] },
      });
    };
    turn(1000, 'msg_u1');
    turn(2000, 'msg_u2');
    const messages = projectEntriesToWireMessages({
      entries: mgr.getBranch(),
      defaultAgent: 'build',
      blobStore: new PiBlobStore(),
    });
    const toolIDs = messages.flatMap((message) => {
      const content = Array.isArray(message.content) ? message.content : [];
      return content
        .filter((part): part is JsonObject => typeof part === 'object' && part !== null && !Array.isArray(part))
        .filter((part) => part.type === 'tool')
        .map((part) => String(part.id));
    });
    expect(toolIDs).toEqual(['call_notes_1_1', 'call_notes_1_1#2']);
    const finalIDs = messages.filter((m) => m.type === 'assistant').map((m) => String(m.id));
    expect(finalIDs).toContain('msg_final_msg_u1');
    expect(finalIDs).toContain('msg_final_msg_u2');
    expect(new Set(finalIDs).size).toBe(finalIDs.length);
  });
});
