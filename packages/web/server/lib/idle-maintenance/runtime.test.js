import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentMemoryRuntime } from '../agent-memory/runtime.js';
import { createQuietCompaction } from '../event-stream/quiet-compaction.js';
import { maintenanceHistory } from './history.js';
import { compactAfter, learningInput, maintenanceOptions, MINUTE, parseLearning } from './policy.js';
import { createIdleMaintenance } from './runtime.js';

const project = { scope: 'project', projectId: 'path_test' };
const globalTarget = { scope: 'global' };
const model = { providerID: 'local', id: 'chat', window: 100_000, cacheLifetimeMs: MINUTE };
const sessionID = 'ses_example';
const phrase = 'Use Bun for the test suite';
const proposal = { title: 'Test runner', type: 'preference', scope: 'project', body: phrase, evidence: phrase };
const learning = { smartDreamingEnabled: true, agentMemoryToolEnabled: true };
const compact = { idleCompactionEnabled: true };

describe('idle policy', () => {
  it('defaults to no background calls and requires the memory tool separately', () => {
    expect(maintenanceOptions({})).toMatchObject({ learn: false, compact: false, limit: 6 });
    expect(maintenanceOptions({ smartDreamingEnabled: true }).learn).toBe(false);
    expect(() => maintenanceOptions({ idleMaintenanceDailyLimit: 25 })).toThrow();
  });

  it('uses the last window, savings, known cache lifetime and a safety margin', () => {
    const delay = (tokens) => compactAfter(tokens, model, 15_000) / MINUTE;
    expect([39_999, 40_000, 59_999, 60_000, 75_000, 85_000].map(delay)).toEqual([Infinity, 120, 120, 30, 10, 2]);
    expect(compactAfter(50_000, model, 28_000, 14_000)).toBe(Infinity);
    expect(compactAfter(39_999, model, 5000, 30_000)).toBe(Infinity);
    expect(compactAfter(45_000, model, 5000, 40_000)).toBe(30 * MINUTE);
    expect(compactAfter(75_000, { ...model, cacheLifetimeMs: 60 * MINUTE }, 5000, 10_000)).toBe(60.5 * MINUTE);
    expect(compactAfter(90_000, { ...model, window: null }, 15_000)).toBe(Infinity);
    expect(compactAfter(90_000, { ...model, cacheLifetimeMs: 60 * MINUTE }, 15_000)).toBe(60.5 * MINUTE);
  });

  it('only uses new text and checks the model against the user, never its own output', () => {
    const user = { type: 'user', text: phrase };
    const idle = { type: 'idle', outcome: 'succeeded' };
    const excluded = [
      { ...user, files: [{}] }, { ...user, metadata: { source: 'workflow' } },
      ...['senha de teste', 'MY_API_KEY=12345', 'bearer abcdefg', 'a@example.org', 'x'.repeat(4096)].map((text) => ({ type: 'user', text })),
    ];
    const assistant = { type: 'assistant', model, finish: 'stop', content: [
      { type: 'reasoning', text: 'private' }, { type: 'tool', text: 'output' }, { type: 'text', text: 'All tests pass' },
    ] };
    expect(learningInput([idle, assistant, ...excluded, idle, user], 1)).toBeNull();
    const input = learningInput([idle, assistant, user, ...excluded, idle, { type: 'user', text: 'older' }], 1);
    expect(input.prompt).not.toMatch(/private|output|older|example\.org/);
    expect(input.evidence).toEqual([phrase]);
    expect(parseLearning(JSON.stringify(proposal), input.evidence)).toMatchObject({ body: phrase });
    expect(parseLearning(JSON.stringify({ ...proposal, evidence: 'All tests pass' }), input.evidence)).toBeNull();
    expect(() => parseLearning(JSON.stringify({ ...proposal, body: 'password: hunter2' }), input.evidence)).toThrow();
    expect(parseLearning('null', input.evidence)).toBeNull();
    const evidence = 'Neste projeto, use SQLite. Não usamos PostgreSQL.';
    for (const body of ['Usamos PostgreSQL como banco principal.', 'use SQLite.', 'usamos PostgreSQL.']) {
      expect(parseLearning(JSON.stringify({ ...proposal, evidence, body }), [evidence])).toBeNull();
    }
    expect(parseLearning(JSON.stringify({ ...proposal, evidence }), [evidence, phrase])).toBeNull();
    expect(parseLearning(JSON.stringify({ ...proposal, body: phrase + '\nInvented detail' }), input.evidence)).toBeNull();
    expect(parseLearning(JSON.stringify({ ...proposal, body: phrase + '\nuse Yarn' }), [phrase, 'Never use Yarn.'])).toBeNull();
  });
});

describe('server maintenance', () => {
  let root, memory, app, history, runtime, messages, session, settings, client, deps, notify;
  const event = (type, data = {}) => runtime.observe({ type, data: { sessionID, ...data } });
  const advance = async (minutes) => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(minutes * MINUTE);
  };
  const finishTurn = async (minutes = 30) => {
    event('session.execution.succeeded');
    await advance(minutes);
  };
  const read = async () => (await request(app).get('/api/idle-maintenance').expect(200)).body;
  const status = async (expected) => {
    let records;
    await vi.waitFor(async () => {
      records = await read();
      expect(records.map((item) => item.status)).toEqual(expected);
    }, { interval: 10 });
    return records[0];
  };
  const post = (id, action) => request(app).post('/api/idle-maintenance/' + id + '/' + action).send({});
  const createHistory = () => maintenanceHistory({ dataDir: root, memory, notify, memoryEnabled: async () => settings.agentMemoryToolEnabled === true });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-idle-'));
    memory = createAgentMemoryRuntime({ fsPromises: fs, path, projectsDirPath: path.join(root, 'projects'), userConfigRoot: root });
    session = { id: sessionID, location: { directory: root }, time: { idle: Date.now() }, model };
    messages = [
      { type: 'idle', outcome: 'succeeded', id: 'last', time: { created: Date.now() } },
      { type: 'assistant', model, time: { completed: Date.now() }, finish: 'stop', content: [],
        tokens: { input: 55_000, output: 500, reasoning: 500, cache: { write: 4000, read: 30_000 } } },
      { type: 'user', text: phrase },
    ];
    settings = {};
    client = {
      session: { get: vi.fn(async () => session), compact: vi.fn(async () => {}), inbox: { list: vi.fn(async () => []) } },
      message: { list: vi.fn(async ({ limit }) => ({ data: messages.slice(0, limit) })) },
      config: { get: vi.fn(async () => []) },
      shell: { list: vi.fn(async () => ({ data: [] })) },
      credential: { list: vi.fn(async () => []) },
      experimental: { generate: { text: vi.fn(async () => ({ text: JSON.stringify(proposal) })) } },
    };
    notify = vi.fn();
    history = createHistory();
    app = express();
    history.registerRoutes(app);
    deps = {
      client: () => client, history, settings: async () => settings, trusted: async () => true,
      quiet: createQuietCompaction({ client: () => client }), readModel: async () => model, idle: async () => true,
      synced: () => true, isWarm: () => false, projectOf: async () => project.projectId, isLead: async () => false,
      runInArchiveQueue: (_, run) => run(), readArchiveOverlay: async () => ({}),
    };
    runtime = createIdleMaintenance(deps);
  });

  afterEach(async () => {
    runtime.stop();
    vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does nothing by default, never scans for sessions and forgets candidates on disconnect', async () => {
    await finishTurn();
    settings = { ...learning, ...compact };
    await finishTurn(29);
    runtime.clear();
    await advance(60);
    expect(client.session.get).not.toHaveBeenCalled();
    expect(await read()).toEqual([]);
  });

  it.each(['untrusted', 'busy', 'lead', 'child', 'hidden', 'archived', 'interrupted', 'queued', 'active goal', 'running shell', 'compaction off', 'warm', 'short', 'unavailable'])(
    'skips %s sessions', async (condition) => {
      settings = compact;
      if (condition === 'untrusted') deps.trusted = async () => false;
      if (condition === 'busy') deps.idle = async () => false;
      if (condition === 'lead') deps.isLead = async () => true;
      if (condition === 'child') session.parentID = 'ses_parent';
      if (condition === 'hidden') session.metadata = { hidden: true };
      if (condition === 'archived') deps.readArchiveOverlay = async () => ({ [sessionID]: Date.now() });
      if (condition === 'interrupted') messages[0].outcome = 'interrupted';
      if (condition === 'active goal') session.metadata = { openchamber: { goal: { status: 'active' } } };
      if (condition === 'running shell') client.shell.list.mockResolvedValue({ data: [{ status: 'running' }] });
      if (condition === 'queued') client.session.inbox.list.mockResolvedValue([{}]);
      if (condition === 'compaction off') client.config.get.mockResolvedValue([{ type: 'document', info: { compaction: { auto: false } } }]);
      if (condition === 'warm') deps.isWarm = () => true;
      if (condition === 'short') messages[1].tokens.input = 1;
      if (condition === 'unavailable') client.session.get.mockRejectedValue(new Error('offline'));
      await finishTurn(2);
      expect(client.session.compact).not.toHaveBeenCalled();
      expect(deps.quiet.isQuiet(sessionID)).toBe(false);
      expect(await read()).toEqual([]);
    });

  it('waits for a cold cache, requests quiet native compaction and only credits its own completion', async () => {
    settings = compact;
    await finishTurn(1);
    expect(client.session.compact).not.toHaveBeenCalled();
    await advance(1);
    await status(['requested']);
    const { id, delivery } = client.session.compact.mock.calls[0][0];
    expect(delivery).toBe('queue');
    expect(deps.quiet.isQuiet(sessionID)).toBe(true);
    event('session.compaction.started', { inputID: 'different' });
    event('session.compaction.ended');
    await status(['requested']);
    event('session.compaction.started', { inputID: id });
    event('session.compaction.ended', { inputID: 'different' });
    await status(['requested']);
    event('session.compaction.ended', { tokens: { input: 100_000, output: 123 } });
    const done = await status(['done']);
    expect(done.context).toEqual({ before: 90_000, limit: 100_000, growth: 0 });
    const first = { assistantMessageID: 'step1', model };
    event('session.step.started', first);
    event('session.step.ended', { ...first, tokens: { input: 1400, output: 100, reasoning: 50, cache: { read: 21_000, write: 500 } } });
    event('session.step.started', first);
    event('session.step.ended', { ...first, tokens: messages[1].tokens });
    expect((await read())[0].context.after).toBe(22_900);
    app = express();
    createHistory().registerRoutes(app);
    expect((await read())[0].context.after).toBe(22_900);
  });

  it.each(['step mismatch', 'provider', 'cache missing', 'revert', 'disconnect', 'compaction', 'credential switch during compaction'])(
    'does not attribute incomparable usage after %s', async (condition) => {
      settings = compact;
      await finishTurn(2);
      await status(['requested']);
      const { id } = client.session.compact.mock.calls[0][0];
      event('session.compaction.started', { inputID: id });
      if (condition === 'credential switch during compaction') runtime.observe({ type: 'credential.switched', data: {} });
      event('session.compaction.ended');
      if (condition === 'revert') event('session.revert.staged');
      if (condition === 'disconnect') runtime.clear();
      if (condition === 'compaction') event('session.compaction.started');
      event('session.step.started', { assistantMessageID: 'a', model: condition === 'provider' ? { ...model, providerID: 'other' } : model });
      event('session.step.ended', {
        assistantMessageID: condition === 'step mismatch' ? 'b' : 'a',
        tokens: condition === 'cache missing' ? { input: 400 } : messages[1].tokens,
      });
      expect((await status(['done'])).context.after).toBeUndefined();
    });

  it.each(['same model', 'changed credential', 'compacted', 'unchanged', 'other model'])(
    'uses the previous completed turn to shorten the wait only on real growth (%s)', async (condition) => {
      settings = compact;
      const answer = messages[1];
      answer.tokens.input = 16_000;
      const previous = { ...answer, tokens: { ...answer.tokens, input: 5000 } };
      if (condition === 'changed credential') previous.credentialID = 'personal';
      if (condition === 'other model') previous.model = { ...model, id: 'other' };
      if (condition === 'compacted') messages.push({ type: 'compaction' });
      if (condition === 'unchanged') previous.tokens = answer.tokens;
      messages.push({ ...messages[0], id: 'prior' }, previous);
      await finishTurn(29);
      expect(client.session.compact).not.toHaveBeenCalled();
      await advance(1);
      if (condition !== 'same model') {
        expect(client.session.compact).not.toHaveBeenCalled();
        await advance(90);
      }
      expect((await status(['requested'])).context).toEqual({
        before: 51_000, limit: 100_000, growth: condition === 'same model' ? 11_000 : 0,
      });
    });

  it('forgets work on account changes and verifies the active credential independently', async () => {
    settings = { ...learning, ...compact };
    await finishTurn(10);
    runtime.observe({ type: 'credential.switched', data: { integrationID: 'local', credentialID: 'personal' } });
    await advance(30);
    expect(client.session.get).not.toHaveBeenCalled();
    messages[1].credentialID = 'work';
    client.credential.list.mockResolvedValue([{ id: 'personal', active: true }, { id: 'work', active: false }]);
    await finishTurn();
    expect(client.credential.list).toHaveBeenCalled();
    expect(client.experimental.generate.text).not.toHaveBeenCalled();
    expect(client.session.compact).not.toHaveBeenCalled();
  });

  it('does not send local turns to a newly selected provider, with or without a switch marker', async () => {
    settings = learning;
    const local = [...messages];
    await finishTurn(10);
    event('session.execution.started');
    session.model = { ...model, providerID: 'cloud' };
    messages = [{ ...local[0], id: 'later' }, { ...local[1], model: session.model },
      { type: 'user', text: 'Use descriptive names for migrations' }, ...local];
    await finishTurn();
    await status(['empty']);
    const { prompt, model: selected } = client.experimental.generate.text.mock.calls[0][0];
    expect(selected.providerID).toBe('cloud');
    expect(prompt).not.toContain(phrase);
    expect(prompt).toContain('Use descriptive names for migrations');
    expect(learningInput([ ...messages.slice(0, 3), { type: 'model-switched' }, ...local ], 2).prompt).not.toContain(phrase);
  });

  it('rechecks project auto-compaction after acquiring the archive queue', async () => {
    settings = compact;
    deps.runInArchiveQueue = (_, run) => {
      client.config.get.mockResolvedValue([{ type: 'document', info: { compaction: { auto: false } } }]);
      return run();
    };
    await finishTurn(2);
    expect(client.config.get).toHaveBeenCalledTimes(2);
    expect(client.session.compact).not.toHaveBeenCalled();
    expect(deps.quiet.isQuiet(sessionID)).toBe(false);
    expect(await read()).toEqual([]);
  });

  it('restores normal notifications if admission fails', async () => {
    settings = compact;
    client.session.compact.mockRejectedValue(new Error('no'));
    await finishTurn(2);
    await status(['failed']);
    expect(deps.quiet.isQuiet(sessionID)).toBe(false);
  });

  it('learns first, saves a new project memory with provenance, and undoes just that entry', async () => {
    settings = { ...learning, ...compact, agentMemoryDreamingModel: 'local/small' };
    await finishTurn(29);
    expect(client.experimental.generate.text).not.toHaveBeenCalled();
    await advance(1);
    await status(['requested', 'saved']);
    expect(client.experimental.generate.text.mock.calls[0][0].model.id).toBe('small');
    const [entry] = (await memory.read(project)).entries;
    expect(entry).toMatchObject({ sessionId: sessionID, title: proposal.title });
    expect(notify).toHaveBeenCalledWith(project);
    expect((await read())[1].saved).toEqual({ scope: 'project', title: proposal.title, body: phrase });
    await post(entry.id, 'undo').expect(204);
    expect((await memory.read(project)).entries).toEqual([]);
    await post(entry.id, 'undo').expect(409);
  });

  it('consolidates cited facts once, survives a restart and undoes the latest addition separately', async () => {
    settings = learning;
    await finishTurn();
    const first = await status(['saved']);
    const original = (await memory.read(project)).entries[0];
    const body = phrase + '\nKeep the lockfile frozen';
    messages[0].id = 'follow-up';
    messages[2].text = body;
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, body }) });
    await finishTurn();
    const added = await status(['saved', 'saved']);
    expect(added.consolidated).toBe(true);
    expect(added.saved.body).toBe(body);
    expect(added).not.toHaveProperty('signature');
    expect(added).not.toHaveProperty('extension');
    expect((await memory.read(project)).entries).toEqual([expect.objectContaining({ id: original.id, body })]);
    const file = path.join(root, 'idle-maintenance.json');
    const oldVersion = JSON.parse(await fs.readFile(file, 'utf8')).map(({ id, at, sessionId, turnId, kind, status, target }) =>
      ({ id, at, sessionId, turnId, kind, status, target }));
    await fs.writeFile(file, JSON.stringify(oldVersion));
    expect(await fs.readFile(path.join(root, 'idle-maintenance-details.json'), 'utf8')).not.toContain(phrase);
    app = express();
    createHistory().registerRoutes(app);
    await post(first.id, 'undo').expect(409);
    await post(added.id, 'undo').expect(204);
    expect((await memory.read(project)).entries).toEqual([original]);
    await post(first.id, 'undo').expect(204);
    expect((await memory.read(project)).entries).toEqual([]);
  });

  it('does not save a contradictory single line even when its citation is genuine', async () => {
    settings = learning;
    const evidence = 'Use SQLite. Do not use PostgreSQL.';
    messages[2].text = evidence;
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, title: 'Storage', body: 'Use PostgreSQL.', evidence }) });
    await finishTurn();
    await status(['empty']);
    expect((await memory.read(project)).entries).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('deduplicates short facts with different titles and leaves manual changes alone', async () => {
    settings = learning;
    const note = await memory.create(project, { type: 'preference', title: 'CLI', body: 'Use Bun' });
    messages[2].text = 'Use   Bun';
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, body: messages[2].text, evidence: messages[2].text }) });
    await finishTurn();
    expect((await status(['empty'])).duplicate).toBe(true);
    const body = 'Use Bun\nUse the standard suite';
    messages[0].id = 'second';
    messages[2].text = body;
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, title: 'CLI', evidence: 'Use Bun', body }) });
    await finishTurn();
    await status(['empty', 'empty']);
    expect((await memory.read(project)).entries).toEqual([expect.objectContaining({ title: 'CLI', body: 'Use Bun' })]);
    expect(note).toBeTruthy();
  });

  it('keeps a manual edit that races an automatic extension', async () => {
    settings = learning;
    await finishTurn();
    const first = await status(['saved']);
    const learn = memory.learn;
    memory.learn = async (...args) => {
      await memory.update(project, first.id, { body: 'Changed in the editor' });
      return learn(...args);
    };
    messages[0].id = 'second';
    messages[2].text = phrase + '\nPrefer frozen installs';
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, body: messages[2].text }) });
    await finishTurn();
    await status(['empty', 'saved']);
    expect((await memory.read(project)).entries[0].body).toBe('Changed in the editor');
    await post(first.id, 'undo').expect(409);
  });

  it('never replaces existing facts or silently falls back to another provider', async () => {
    settings = { ...learning, agentMemoryDreamingModel: 'other/small' };
    await memory.create(project, { title: proposal.title, body: 'Use the local test wrapper' });
    await finishTurn();
    await status(['empty']);
    expect(client.experimental.generate.text.mock.calls[0][0].model.providerID).toBe('local');
    expect((await memory.read(project)).entries[0].body).toBe('Use the local test wrapper');
  });

  it('keeps global suggestions pending, requires JSON and preserves manual edits after approval', async () => {
    settings = learning;
    client.experimental.generate.text.mockResolvedValue({ text: JSON.stringify({ ...proposal, scope: 'global' }) });
    await finishTurn();
    const { id } = await status(['pending']);
    expect((await memory.read(globalTarget)).entries).toEqual([]);
    await request(app).post('/api/idle-maintenance/' + id + '/approve').expect(415);
    settings = {};
    expect(await read()).toEqual([]);
    await post(id, 'approve').expect(409);
    settings = learning;
    await post(id, 'approve').expect(204);
    expect((await memory.read(globalTarget)).entries).toHaveLength(1);
    await advance(1);
    await memory.update(globalTarget, id, { body: 'A manual edit' });
    expect((await read())[0].saved).toBeUndefined();
    await post(id, 'undo').expect(409);
    expect((await memory.read(globalTarget)).entries[0].body).toBe('A manual edit');
  });

  it('recovers undo after a crash between the memory and history renames', async () => {
    settings = learning;
    const file = path.join(root, 'idle-maintenance.json');
    const write = memory.learn;
    let interrupted;
    memory.learn = async (...args) => {
      interrupted = await fs.readFile(file);
      return write(...args);
    };
    await finishTurn();
    const { id } = await status(['saved']);
    await fs.writeFile(file, interrupted);
    app = express();
    createHistory().registerRoutes(app);
    expect((await read())[0]).toMatchObject({ status: 'saved', saved: { body: phrase } });
    await post(id, 'undo').expect(204);
    expect((await memory.read(project)).entries).toEqual([]);
  });

  it('cancels a late result when the user returns, even when generation ignores abort', async () => {
    settings = learning;
    const pending = Promise.withResolvers();
    client.experimental.generate.text.mockReturnValue(pending.promise);
    await finishTurn();
    await vi.waitFor(() => expect(client.experimental.generate.text).toHaveBeenCalled());
    event('session.inbox.enqueued', { item: { type: 'user' } });
    pending.resolve({ text: JSON.stringify(proposal) });
    await status(['cancelled']);
    expect((await memory.read(project)).entries).toEqual([]);
  });

  it('rechecks the latest turn at commit time', async () => {
    settings = learning;
    client.experimental.generate.text.mockImplementation(async () => {
      messages[0].id = 'changed';
      return { text: JSON.stringify(proposal) };
    });
    await finishTurn();
    await status(['failed']);
    expect((await memory.read(project)).entries).toEqual([]);
  });

  it('counts attempts once per turn, shares the budget and restores the rolling limit after restart', async () => {
    settings = { ...learning, ...compact, idleMaintenanceDailyLimit: 1 };
    await finishTurn();
    await status(['saved']);
    expect(client.session.compact).not.toHaveBeenCalled();
    const restored = createHistory();
    expect(await restored.reserve(sessionID, 'last', 'dream', 5)).toBeNull();
    expect(await restored.reserve(sessionID, 'another', 'compact', 1)).toBeNull();
    await advance(24 * 60);
    expect(await restored.reserve(sessionID, 'another', 'compact', 1)).toBeTruthy();
  });
});
