import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { isNumber, isRecord } from '../shared/object-guards.js';
import type { JsonObject } from '../shared/json-values.js';
import { startPiEngineServer } from './index.js';
import {
  buildCustomProvider,
  formatterTargetFiles,
  listReferences,
  referencesSystemPrompt,
  runFormattersForFile,
  shareMode,
  smallModelRef,
} from './config-parity.js';
import { buildPromptPayload, extractPdfText } from './prompt-payload.js';
import { computeContextUsage, computeSessionStats } from './session-store.js';
import { captureGitTree, listIgnoredSnapshotFiles, restoreGitTree } from './snapshots.js';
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

const git = (cwd: string, ...args: string[]): string => (
  execFileSync('git', args, { cwd, encoding: 'utf8' })
);

const makeGitRepo = (): string => {
  const dir = makeTempDir('oc-pi-parity-git-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\nnode_modules/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
};

const writeConfig = (dir: string, config: JsonObject): void => {
  fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify(config));
};

describe('references', () => {
  test('local, git, hidden, and relative references resolve to wire Info', () => {
    const dir = makeTempDir('oc-pi-parity-ref-');
    const agentDir = makeTempDir('oc-pi-parity-agent-');
    writeConfig(dir, {
      references: {
        docs: './docs',
        upstream: { repository: 'https://example.com/repo.git', branch: 'main', description: 'Upstream' },
        secret: { path: '/srv/secret', hidden: true },
        broken: { nope: true },
      },
    });
    const refs = listReferences(dir, agentDir);
    expect(refs.map((ref) => ref.name)).toEqual(['docs', 'secret', 'upstream']);
    expect(refs[0]).toMatchObject({
      path: path.join(dir, 'docs'),
      source: { type: 'local', path: path.join(dir, 'docs') },
    });
    expect(refs[2]).toMatchObject({
      path: path.join(agentDir, 'references', 'upstream'),
      description: 'Upstream',
      source: { type: 'git', repository: 'https://example.com/repo.git', branch: 'main' },
    });
    const prompt = referencesSystemPrompt(dir, agentDir) ?? '';
    expect(prompt).toContain('@docs');
    expect(prompt).toContain('@upstream');
    expect(prompt).not.toContain('@secret');
  });
});

describe('session stats', () => {
  const record = (id: string, projectID: string, parentID?: string): SessionRecord => {
    const base: SessionRecord = {
      id,
      projectID,
      directory: '/tmp',
      title: id,
      agent: 'build',
      cost: 99,
      tokens: ZERO_TOKENS,
      time: { created: 0, updated: 0 },
    };
    if (parentID) base.parentID = parentID;
    return base;
  };
  const usage = (input: number, total: number) => ({
    input,
    output: 2,
    reasoning: 1,
    cacheRead: 3,
    cacheWrite: 4,
    totalTokens: input + 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });
  interface TestMessage {
    role: string;
    timestamp: number;
    content?: unknown;
    provider?: string;
    model?: string;
    usage?: ReturnType<typeof usage>;
    toolName?: string;
    toolCallId?: string;
    isError?: boolean;
  }
  // SAFETY: test fixtures use the fields computeSessionStats reads; the
  // full Pi AgentMessage union needs provider-internal fields.
  const entry = (message: TestMessage) => (
    { type: 'message', id: `e${Math.random()}`, timestamp: new Date(message.timestamp).toISOString(), message } as never
  );

  test('range, project, timezone activity, models, and tool detail', () => {
    const day1 = Date.parse('2026-09-01T12:00:00Z');
    const day2 = Date.parse('2026-09-02T12:00:00Z');
    const records = new Map([
      ['ses_1', record('ses_1', 'prj_1')],
      ['ses_2', record('ses_2', 'prj_1', 'ses_1')],
      ['ses_3', record('ses_3', 'prj_2')],
    ]);
    const entries = new Map<string, never[]>(Object.entries({
      ses_1: [
        entry({ role: 'user', content: 'hi', timestamp: day1 }),
        entry({
          role: 'assistant', provider: 'anthropic', model: 'claude', timestamp: day1 + 1000,
          usage: usage(10, 1.5),
          content: [{ type: 'toolCall', id: 'call_1', name: 'read' }],
        }),
        entry({ role: 'toolResult', toolName: 'read', toolCallId: 'call_1', isError: false, timestamp: day1 + 1400, content: [] }),
        entry({ role: 'assistant', provider: 'anthropic', model: 'claude', timestamp: day2, usage: usage(20, 2.5), content: [] }),
      ],
      ses_2: [
        entry({ role: 'user', content: 'sub', timestamp: day2 }),
        entry({ role: 'assistant', provider: 'openai', model: 'gpt', timestamp: day2 + 500, usage: usage(5, 0.5), content: [] }),
      ],
      ses_3: [
        entry({ role: 'assistant', provider: 'openai', model: 'gpt', timestamp: day2, usage: usage(100, 9), content: [] }),
      ],
    }));
    const stats = computeSessionStats(records, (rec) => entries.get(rec.id) ?? [], {
      from: day1,
      to: day2 + 86_400_000,
      project: 'prj_1',
      timezone: 'UTC',
      tools: 'detail',
    });
    expect(stats.sessions).toBe(2);
    expect(stats.subagents).toBe(1);
    expect(stats.prompts).toBe(2);
    expect(stats.steps).toBe(3);
    expect(stats.cost).toBeCloseTo(4.5);
    expect(stats.tokens).toMatchObject({ input: 35, output: 6, cache: { read: 9, write: 12 } });
    expect(stats.activity).toEqual([
      { date: '2026-09-01', steps: 1 },
      { date: '2026-09-02', steps: 2 },
    ]);
    expect(stats.activeDays).toBe(2);
    expect(stats.streak).toBe(2);
    const models = Array.isArray(stats.models) ? stats.models.filter(isRecord) : [];
    expect(models[0]).toMatchObject({ model: { providerID: 'anthropic', id: 'claude' }, steps: 2 });
    expect(stats.tools).toMatchObject({
      mode: 'detail',
      totals: { calls: 1, succeeded: 1, failed: 0, unfinished: 0 },
      usage: [{ name: 'read', calls: 1, durationP50: 400 }],
    });

    const none = computeSessionStats(records, (rec) => entries.get(rec.id) ?? [], {
      from: day2, to: day2 + 86_400_000, tools: 'none',
    });
    expect(none.tools).toEqual({ mode: 'none' });
    expect(none.steps).toBe(3);
  });

  test('context usage is contract-shaped from persisted entries', () => {
    const rec = { ...record('ses_1', 'prj_1'), model: { providerID: 'anthropic', id: 'claude' } };
    const at = Date.parse('2026-09-01T12:00:00Z');
    const usageInfo = computeContextUsage(rec, [
      entry({ role: 'user', content: 'hello world', timestamp: at }),
      entry({
        role: 'assistant', provider: 'anthropic', model: 'claude', timestamp: at + 1000,
        usage: usage(100, 1), content: [{ type: 'text', text: 'answer' }],
      }),
    ], { limit: 200_000 });
    expect(usageInfo.sessionID).toBe('ses_1');
    expect(usageInfo.estimatedTotal).toBe(110);
    expect(usageInfo.window).toMatchObject({ measured: 110, limit: 200_000, lastOutput: 2 });
    expect(usageInfo.cache).toMatchObject({ last: { input: 100, cacheRead: 3, cacheWrite: 4 } });
    expect(Array.isArray(usageInfo.buckets)).toBe(true);
    expect(Array.isArray(usageInfo.steps)).toBe(true);
  });
});

describe('provider config parity', () => {
  test('custom provider: env key, headers, disabled model, variants, cost tiers', () => {
    process.env.OC_PARITY_KEY = 'sk-from-env';
    try {
      const built = buildCustomProvider('custom', {
        name: 'Custom',
        package: '@ai-sdk/openai-compatible',
        env: ['OC_PARITY_KEY'],
        headers: { 'x-top': '1' },
        settings: { baseURL: 'https://example.com/v1', headers: { 'x-opt': '2' } },
        models: {
          main: {
            name: 'Main',
            variants: [{ id: 'fast' }, { id: 'deep' }],
            cost: [{ input: 1, output: 2, cache: { read: 0.1 } }],
            capabilities: { input: ['text', 'image'] },
            releaseDate: '2026-01-15',
            family: 'custom-family',
          },
          off: { disabled: true },
        },
      });
      expect(built?.input.apiKey).toBe('sk-from-env');
      expect(built?.input.baseUrl).toBe('https://example.com/v1');
      expect(built?.input.headers).toEqual({ 'x-top': '1', 'x-opt': '2' });
      expect(built?.input.models?.map((model) => model.id)).toEqual(['main']);
      expect(built?.input.models?.[0]?.input).toEqual(['text', 'image']);
      expect(built?.input.models?.[0]?.cost).toMatchObject({ input: 1, output: 2, cacheRead: 0.1 });
      expect(built?.meta.variantsByModel.get('main')).toEqual(['fast', 'deep']);
      expect(built?.meta.disabledModels.has('off')).toBe(true);
      expect(built?.meta.familyByModel.get('main')).toBe('custom-family');
    } finally {
      delete process.env.OC_PARITY_KEY;
    }
  });

  test('discovery refresh merges endpoint models with configured ones', async () => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        data: [
          { id: 'discovered', name: 'Discovered', context_length: 64000 },
          { id: 'configured', name: 'Shadow' },
        ],
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      const port = isRecord(address) && isNumber(address.port) ? address.port : 0;
      const built = buildCustomProvider('gateway', {
        settings: { baseURL: `http://127.0.0.1:${port}/v1` },
        discovery: { format: 'openai' },
        models: { configured: { name: 'Configured' } },
      });
      const refresh = built?.input.refreshModels;
      expect(refresh).toBeTruthy();
      // SAFETY: refreshModels only reads allowNetwork in this implementation.
      const models = await refresh?.({ allowNetwork: true } as never);
      expect(models?.map((model) => model.id).sort()).toEqual(['configured', 'discovered']);
      const discovered = models?.find((model) => model.id === 'discovered');
      expect(discovered && 'contextWindow' in discovered ? discovered.contextWindow : 0).toBe(64000);
      // SAFETY: refreshModels only reads allowNetwork in this implementation.
      const offline = await refresh?.({ allowNetwork: false } as never);
      expect(offline?.map((model) => model.id)).toEqual(['configured']);
    } finally {
      server.close();
    }
  });

  test('small_model and share parsing', () => {
    expect(smallModelRef({ small_model: 'openai/gpt-mini' })).toEqual({ providerID: 'openai', id: 'gpt-mini' });
    expect(smallModelRef({ agents: { title: { model: { providerID: 'anthropic', model: 'haiku' } } } }))
      .toEqual({ providerID: 'anthropic', id: 'haiku' });
    expect(smallModelRef({})).toBeNull();
    expect(shareMode({ share: 'disabled' })).toBe('disabled');
    expect(shareMode({ share: 'auto' })).toBe('auto');
    expect(shareMode({})).toBe('manual');
  });
});

describe('formatter', () => {
  test('matching formatter runs with $FILE; disabled and non-matching do not', async () => {
    const dir = makeTempDir('oc-pi-parity-fmt-');
    const marker = path.join(dir, 'formatted.txt');
    writeConfig(dir, {
      formatter: {
        shout: {
          command: ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv[1])`, '$FILE'],
          extensions: ['.txt'],
        },
        off: { disabled: true, command: ['false'], extensions: ['.txt'] },
      },
    });
    const target = path.join(dir, 'a.txt');
    fs.writeFileSync(target, 'x');
    expect(await runFormattersForFile(dir, target)).toEqual(['shout']);
    expect(fs.readFileSync(marker, 'utf8')).toBe(target);
    expect(await runFormattersForFile(dir, path.join(dir, 'a.md'))).toEqual([]);
    expect(formatterTargetFiles('edit', { path: 'a.txt' })).toEqual(['a.txt']);
    expect(formatterTargetFiles('patch', { patchText: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }))
      .toEqual(['src/a.ts']);
  });
});

describe('rewind gitignore', () => {
  test('ignored files are captured, restored, and removed; node_modules stays out', async () => {
    const dir = makeGitRepo();
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'before\n');
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
    expect(await listIgnoredSnapshotFiles(dir)).toEqual(['ignored.txt']);
    const start = await captureGitTree(dir);
    expect(start).toBeTruthy();

    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'after\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const changed = await restoreGitTree(dir, start ?? '');
    expect(changed.sort()).toEqual(['a.txt', 'ignored.txt']);
    expect(fs.readFileSync(path.join(dir, 'ignored.txt'), 'utf8')).toBe('before\n');

    // A gitignored file created during the turn is removed by rewind.
    const emptyStart = await captureGitTree(dir);
    fs.rmSync(path.join(dir, 'ignored.txt'));
    const withoutIgnored = await captureGitTree(dir);
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'created\n');
    await restoreGitTree(dir, withoutIgnored ?? '');
    expect(fs.existsSync(path.join(dir, 'ignored.txt'))).toBe(false);
    expect(emptyStart).toBeTruthy();
  });
});

describe('prompt payload', () => {
  const pdfBuffer = (): Buffer => {
    const stream = zlib.deflateSync(Buffer.from('BT (Hello PDF world) Tj ET'));
    return Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 999 /Filter /FlateDecode >>\nstream\n'),
      stream,
      Buffer.from('\nendstream\nendobj\n%%EOF'),
    ]);
  };

  test('PDF text is extracted instead of dropped', () => {
    expect(extractPdfText(pdfBuffer())).toContain('Hello PDF world');
    const payload = buildPromptPayload({
      text: 'summarize',
      files: [{ uri: `data:application/pdf;base64,${pdfBuffer().toString('base64')}`, name: 'doc.pdf' }],
    });
    expect(payload.promptText).toContain('Hello PDF world');
    expect(payload.promptText).toContain('doc.pdf');
  });

  test('binary attachments are saved and referenced by path; json is inlined', () => {
    const agentDir = makeTempDir('oc-pi-parity-attach-');
    const binary = Buffer.from([0, 1, 2, 3, 255]);
    const payload = buildPromptPayload({
      text: 'look',
      files: [
        { uri: `data:application/octet-stream;base64,${binary.toString('base64')}`, name: 'blob.bin' },
        { uri: `data:application/json;base64,${Buffer.from('{"a":1}').toString('base64')}`, name: 'data.json' },
      ],
    }, { agentDir });
    expect(payload.promptText).toContain('Binary attachment (5 bytes)');
    expect(payload.promptText).toContain('openchamber-attachments');
    expect(payload.promptText).toContain('{"a":1}');
  });

  test('@agent mention delegates; unknown agent and skill fail tagged', () => {
    const dir = makeTempDir('oc-pi-parity-mention-');
    const payload = buildPromptPayload({
      text: '@explore find it',
      agents: [{ name: 'explore', mention: { start: 0, end: 8, text: '@explore' } }],
    }, { directory: dir });
    expect(payload.promptText).toContain('subagent tool');
    expect(payload.promptText).toContain('"explore"');
    expect(() => buildPromptPayload(
      { text: 'x', agents: [{ name: 'nope-agent' }] },
      { directory: dir },
    )).toThrow('Agent not found: nope-agent');
    expect(() => buildPromptPayload(
      { text: 'x', skills: [{ id: 'nope-skill' }] },
      { directory: dir, agentDir: makeTempDir('oc-pi-parity-agent2-') },
    )).toThrow('Skill not found: nope-skill');
  });

  test('skill attachment injects skill content; reference mention resolves', () => {
    const dir = makeTempDir('oc-pi-parity-skill-');
    const skillDir = path.join(dir, '.opencode', 'skills', 'audit');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: audit\ndescription: Audit things\n---\nAlways check the logs first.\n',
    );
    writeConfig(dir, { references: { docs: './docs' } });
    const payload = buildPromptPayload({
      text: 'go',
      skills: [{ id: 'audit' }],
      agents: [{ name: 'docs' }],
    }, { directory: dir, agentDir: makeTempDir('oc-pi-parity-agent3-') });
    expect(payload.promptText).toContain('<skill_content name="audit">');
    expect(payload.promptText).toContain('Always check the logs first.');
    expect(payload.promptText).toContain(path.join(dir, 'docs'));
  });
});

describe('engine HTTP parity', () => {
  test('reference, usage limits, stats, share policy, disabled providers, catalog refresh', async () => {
    const workDir = makeTempDir('oc-pi-parity-http-');
    const agentDir = makeTempDir('oc-pi-parity-http-agent-');
    writeConfig(workDir, {
      references: { docs: './docs' },
      share: 'disabled',
      disabled_providers: ['parity-off'],
      providers: {
        'parity-off': {
          settings: { baseURL: 'http://127.0.0.1:9/v1' },
          models: { m1: { name: 'M1' } },
        },
        'parity-on': {
          settings: { baseURL: 'http://127.0.0.1:9/v1' },
          models: { m2: { name: 'M2', variants: [{ id: 'fast' }] } },
        },
      },
    });
    const previousKey = process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    process.env.PI_OFFLINE = '1';
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const reference = await (await fetch(`${engine.url}/api/reference?directory=${encodeURIComponent(workDir)}`)).json();
      expect(reference.data).toHaveLength(1);
      expect(reference.data[0]).toMatchObject({ name: 'docs', source: { type: 'local' } });

      const limits = await (await fetch(`${engine.url}/api/experimental/usage/limits`)).json();
      expect(limits.data).toBeNull();

      const stats = await (await fetch(
        `${engine.url}/api/experimental/session/stats?tools=detail&timezone=UTC`,
      )).json();
      expect(stats.data).toMatchObject({ sessions: 0, steps: 0, tools: { mode: 'detail' } });
      expect(Array.isArray(stats.data.models)).toBe(true);
      expect(Array.isArray(stats.data.activity)).toBe(true);

      const providersData: unknown = (await (await fetch(
        `${engine.url}/api/provider?directory=${encodeURIComponent(workDir)}`,
      )).json()).data;
      const providers = Array.isArray(providersData) ? providersData.filter(isRecord) : [];
      const providerIDs = providers.map((provider) => provider.id);
      expect(providerIDs).toContain('parity-on');
      expect(providerIDs).not.toContain('parity-off');

      const modelsData: unknown = (await (await fetch(
        `${engine.url}/api/model?directory=${encodeURIComponent(workDir)}`,
      )).json()).data;
      const models = Array.isArray(modelsData) ? modelsData.filter(isRecord) : [];
      const parityModel = models.find((model) => model.providerID === 'parity-on');
      expect(parityModel?.variants).toEqual([{ id: 'fast' }]);
      expect(models.some((model) => model.providerID === 'parity-off')).toBe(false);

      const refresh = await fetch(`${engine.url}/api/model/refresh?directory=${encodeURIComponent(workDir)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(refresh.status).toBe(200);
      expect((await refresh.json()).data.models).toBeGreaterThan(0);

      const sessionRes = await fetch(`${engine.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: workDir }),
      });
      const sessionID = String((await sessionRes.json()).data.id);
      const share = await fetch(`${engine.url}/api/session/${sessionID}/share`, { method: 'POST' });
      expect(share.status).toBe(403);

      const context = await (await fetch(
        `${engine.url}/api/experimental/session/${sessionID}/context/usage`,
      )).json();
      expect(context.data).toMatchObject({ sessionID, estimatedTotal: 0 });
      expect(context.data.window.limit).toBeGreaterThan(0);
      expect(Array.isArray(context.data.buckets)).toBe(true);
    } finally {
      await engine.stop();
      if (previousKey !== undefined) process.env.OPENCODE_API_KEY = previousKey;
    }
  });

  test('share auto on create, manual share/unshare round trip', async () => {
    const workDir = makeTempDir('oc-pi-parity-share-');
    const agentDir = makeTempDir('oc-pi-parity-share-agent-');
    writeConfig(workDir, { share: 'auto' });
    process.env.PI_OFFLINE = '1';
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const created = (await (await fetch(`${engine.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: workDir }),
      })).json()).data;
      expect(created.share).toMatchObject({ mode: 'auto' });
      const unshare = await fetch(`${engine.url}/api/session/${created.id}/share`, { method: 'DELETE' });
      expect(unshare.status).toBe(204);
      const after = (await (await fetch(`${engine.url}/api/session/${created.id}`)).json()).data;
      expect(after.share).toBeUndefined();
      const share = await fetch(`${engine.url}/api/session/${created.id}/share`, { method: 'POST' });
      expect(share.status).toBe(200);
      expect((await share.json()).data).toMatchObject({ mode: 'manual', sessionID: created.id });
    } finally {
      await engine.stop();
    }
  });
});
