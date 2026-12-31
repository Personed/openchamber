import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { isRecord } from '../shared/object-guards.js';
import {
  PiEventHub,
  PiModelsAndAuthRuntime,
  createOpenCodeFreeTierProvider,
  createPiWebBridge,
  hasExplicitOpenCodeAuth,
  mapPiStopReason,
  mapPiToolNameToWire,
  piUsageToTokens,
  startPiEngineServer,
} from './index.js';
import { toJsonObject } from './contracts.js';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const parseJsonObject = async (res: Response): Promise<JsonObject> => {
  const parsed: unknown = JSON.parse(await res.text());
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object response, received ${String(parsed)}`);
  }
  return toJsonObject(parsed);
};

const unwrapDataObject = async (res: Response): Promise<JsonObject> => {
  const body = await parseJsonObject(res);
  const data = body.data;
  if (!isRecord(data)) {
    throw new Error(`Expected object in response.data, received ${String(data)}`);
  }
  return toJsonObject(data);
};

const unwrapDataArray = async (res: Response): Promise<JsonValue[]> => {
  const body = await parseJsonObject(res);
  const data = body.data;
  if (!Array.isArray(data)) {
    throw new Error(`Expected array in response.data, received ${String(data)}`);
  }
  return data;
};

const readWireModelInputCost = (model: JsonObject): number => {
  if (!Array.isArray(model.cost) || model.cost.length === 0) return 0;
  const first = model.cost[0];
  return isRecord(first) ? Number(first.input ?? 0) : 0;
};

const readWireModelOutputCost = (model: JsonObject): number => {
  if (!Array.isArray(model.cost) || model.cost.length === 0) return 0;
  const first = model.cost[0];
  return isRecord(first) ? Number(first.output ?? 0) : 0;
};

const waitForHubEvent = (hub: PiEventHub, eventType: string): Promise<void> =>
  new Promise((resolve) => {
    const unsubscribe = hub.subscribe((event) => {
      if (event.type === eventType) {
        unsubscribe();
        resolve();
      }
    });
  });

const createStubExtensionApi = (
  onToolCall: (handler: (event: { toolName: string; input: JsonObject }) => Promise<JsonObject | undefined>) => void,
  onRegisterTool: (name: string, execute: (id: string, params: JsonObject) => Promise<JsonObject>) => void,
): ExtensionAPI => {
  /* SAFETY: Object.create(null) supplies an untyped target for the minimal ExtensionAPI stub in unit tests */
  return Object.assign(Object.create(null), {
    on: (
      eventName: string,
      handler: (event: { toolName: string; input: JsonObject }) => Promise<JsonObject | undefined>,
    ) => {
      if (eventName === 'tool_call') onToolCall(handler);
    },
    registerTool: (tool: { name: string; execute: (id: string, params: JsonObject) => Promise<JsonObject> }) => {
      onRegisterTool(tool.name, tool.execute);
    },
  });
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('OpenCode free-tier provider gating', () => {
  test('hasExplicitOpenCodeAuth rejects empty and public fallback keys', () => {
    const cleanEnv: NodeJS.ProcessEnv = {};
    expect(hasExplicitOpenCodeAuth(undefined, cleanEnv)).toBe(false);
    expect(hasExplicitOpenCodeAuth({ type: 'api_key', key: '' }, cleanEnv)).toBe(false);
    expect(hasExplicitOpenCodeAuth({ type: 'api_key', key: '   ' }, cleanEnv)).toBe(false);
    expect(hasExplicitOpenCodeAuth({ type: 'api_key', key: 'public' }, cleanEnv)).toBe(false);
    expect(hasExplicitOpenCodeAuth({ type: 'api_key', key: 'sk-oc-real-key-123' }, cleanEnv)).toBe(true);
    expect(hasExplicitOpenCodeAuth(undefined, { OPENCODE_API_KEY: 'sk-env-123' })).toBe(true);
  });

  test('createOpenCodeFreeTierProvider exposes free Zen models without auth and unlocks paid models with auth', () => {
    const provider = createOpenCodeFreeTierProvider();
    expect(provider.id).toBe('opencode');
    expect(provider.name).toBe('OpenCode Zen');
    expect(provider.filterModels).toBeDefined();

    const sampleModels = [
      { id: 'free-model', name: 'Free', api: 'openai-completions', provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
      { id: 'paid-model', name: 'Paid', api: 'openai-completions', provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', reasoning: false, input: ['text'], cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
    ] as const;

    if (provider.filterModels) {
      /* SAFETY: test inspects provider.filterModels callback with minimal Model descriptors */
      const freeOnly = provider.filterModels(sampleModels as never, { type: 'api_key', key: 'public' });
      expect(freeOnly.map((m) => m.id)).toEqual(['free-model']);
      /* SAFETY: test inspects provider.filterModels callback with minimal Model descriptors */
      const allWithKey = provider.filterModels(sampleModels as never, { type: 'api_key', key: 'sk-real' });
      expect(allWithKey.map((m) => m.id)).toEqual(['free-model', 'paid-model']);
    }
  });

  test('server marks opencode enabled without an API key and gates paid opencode models until connected', async () => {
    const workDir = makeTempDir('oc-pi-free-work-');
    const agentDir = makeTempDir('oc-pi-free-agent-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });

    try {
      const providersRes = await fetch(`${engine.url}/api/provider`);
      expect(providersRes.status).toBe(200);
      const providers = await unwrapDataArray(providersRes);
      const opencodeProvider = providers.find((entry) => isRecord(entry) && entry.id === 'opencode');
      expect(isRecord(opencodeProvider)).toBe(true);
      if (isRecord(opencodeProvider)) {
        expect(opencodeProvider.activation).toBe('enabled');
      }

      const modelsRes = await fetch(`${engine.url}/api/model`);
      expect(modelsRes.status).toBe(200);
      const models = (await unwrapDataArray(modelsRes)).filter(isRecord).map(toJsonObject);
      const opencodeModels = models.filter((model) => model.providerID === 'opencode');
      expect(opencodeModels.length).toBeGreaterThan(0);

      const freeOpenCode = opencodeModels.filter(
        (model) => readWireModelInputCost(model) === 0 && readWireModelOutputCost(model) === 0,
      );
      expect(freeOpenCode.length).toBeGreaterThan(0);
      for (const freeModel of freeOpenCode) {
        expect(freeModel.enabled).toBe(true);
      }

      const paidOpenCode = opencodeModels.filter((model) => readWireModelInputCost(model) > 0);
      if (paidOpenCode.length > 0) {
        for (const paid of paidOpenCode) {
          expect(paid.enabled).toBe(false);
        }
      }

      const configured = await engine.models.getConfiguredProviderSet();
      const defaultModel = await engine.models.pickDefaultModel(false, configured);
      expect(defaultModel).not.toBeNull();
      expect(defaultModel?.provider).toBe('opencode');

      const connectRes = await fetch(`${engine.url}/api/integration/opencode/connect/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'sk-opencode-test-key' }),
      });
      expect(connectRes.status).toBe(204);
      expect(await engine.models.hasExplicitOpenCodeKey()).toBe(true);

      const credsRes = await fetch(`${engine.url}/api/credential`);
      expect(credsRes.status).toBe(200);
      const creds = await unwrapDataArray(credsRes);
      const opencodeCred = creds.find((entry) => isRecord(entry) && entry.integrationID === 'opencode');
      expect(isRecord(opencodeCred)).toBe(true);
      const opencodeCredID = isRecord(opencodeCred) ? String(opencodeCred.id ?? 'cred_opencode') : 'cred_opencode';

      const disconnectRes = await fetch(`${engine.url}/api/credential/${encodeURIComponent(opencodeCredID)}`, {
        method: 'DELETE',
      });
      expect(disconnectRes.status).toBe(204);
      expect(await engine.models.hasExplicitOpenCodeKey()).toBe(false);
    } finally {
      await engine.stop();
    }
  });
});

describe('PiModelsAndAuthRuntime and routes', () => {
  test('handles model catalogs, credential CRUD, and generate endpoint validation', async () => {
    const workDir = makeTempDir('oc-pi-models-work-');
    const agentDir = makeTempDir('oc-pi-models-agent-');
    const events = new PiEventHub();
    const models = await PiModelsAndAuthRuntime.create({ agentDir, defaultDirectory: workDir, events });
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });

    try {
      const modelRes = await fetch(`${engine.url}/api/model`);
      expect(modelRes.status).toBe(200);
      const modelList = await unwrapDataArray(modelRes);
      expect(modelList.length).toBeGreaterThan(0);

      const defaultRes = await fetch(`${engine.url}/api/model/default`);
      expect(defaultRes.status).toBe(200);
      const defaultBody = await unwrapDataObject(defaultRes);
      expect(Boolean(defaultBody.providerID)).toBe(true);

      const createCred = await fetch(`${engine.url}/api/credential`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          integrationID: 'openai',
          value: { type: 'key', key: 'sk-test-openai' },
          label: 'Primary OpenAI',
        }),
      });
      expect(createCred.status).toBe(200);
      const created = await unwrapDataObject(createCred);
      const credID = String(created.id ?? '');
      expect(credID.length).toBeGreaterThan(0);

      const activateRes = await fetch(`${engine.url}/api/credential/${encodeURIComponent(credID)}/activate`, {
        method: 'POST',
      });
      expect(activateRes.status).toBe(204);

      const deleteCred = await fetch(`${engine.url}/api/credential/${encodeURIComponent(credID)}`, {
        method: 'DELETE',
      });
      expect(deleteCred.status).toBe(204);

      const genTextBad = await fetch(`${engine.url}/api/experimental/generate/text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(genTextBad.status).toBe(400);

      const genDecBad = await fetch(`${engine.url}/api/experimental/generate/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(genDecBad.status).toBe(400);

      const integrationRes = await fetch(`${engine.url}/api/integration`);
      expect(integrationRes.status).toBe(200);
      const integrations = await unwrapDataArray(integrationRes);
      expect(integrations.some((item) => isRecord(item) && item.id === 'opencode')).toBe(true);
    } finally {
      await models.dispose();
      await engine.stop();
    }
  });
});

describe('PiSessionRuntime, events, tool mapping, and resource endpoints', () => {
  test('maps Pi tool names, usage tokens, and stop reasons accurately', () => {
    expect(mapPiToolNameToWire('bash')).toBe('shell');
    expect(mapPiToolNameToWire('find')).toBe('glob');
    expect(mapPiToolNameToWire('read')).toBe('read');

    expect(piUsageToTokens({
      input: 10,
      output: 20,
      cacheRead: 5,
      cacheWrite: 3,
      totalTokens: 38,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })).toEqual({
      input: 10,
      output: 20,
      reasoning: 0,
      cache: { read: 5, write: 3 },
    });

    expect(mapPiStopReason('stop')).toBe('stop');
    expect(mapPiStopReason('length')).toBe('length');
    expect(mapPiStopReason('toolUse')).toBe('tool-calls');
    expect(mapPiStopReason('aborted')).toBe('error');
    expect(mapPiStopReason('error')).toBe('error');
  });

  test('runs full session HTTP lifecycle, SSE events, custom tools, and resource endpoints', async () => {
    const workDir = makeTempDir('oc-pi-sess-work-');
    const secondDir = makeTempDir('oc-pi-sess-second-');
    const agentDir = makeTempDir('oc-pi-sess-agent-');
    fs.writeFileSync(path.join(workDir, 'hello.txt'), 'world\n');

    execFileSync('git', ['init', '-q'], { cwd: workDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir });
    execFileSync('git', ['add', 'hello.txt'], { cwd: workDir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: workDir });

    const password = 'pi-test-password';
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const headers = { Authorization: authHeader, 'Content-Type': 'application/json' };
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      password,
      inMemorySessions: true,
    });

    const sseController = new AbortController();
    const collectedSse: string[] = [];

    try {
      let registeredSeen = false;
      engine.registerCustomTool({
        name: 'custom_probe',
        label: 'Custom Probe',
        description: 'Test custom tool registration',
        parameters: { type: 'object', properties: {} },
        executor: async () => {
          registeredSeen = true;
          return { ok: true };
        },
      });
      expect(registeredSeen).toBe(false);

      const unauthRes = await fetch(`${engine.url}/api/info`);
      expect(unauthRes.status).toBe(401);

      const infoRes = await fetch(`${engine.url}/api/info`, { headers: { Authorization: authHeader } });
      expect(infoRes.status).toBe(200);
      const info = await parseJsonObject(infoRes);
      expect(info.engine).toBe('pi');

      const sseRes = await fetch(`${engine.url}/api/event`, {
        headers: { Authorization: authHeader },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      expect(reader).toBeDefined();

      const readPump = (async () => {
        if (!reader) return;
        const decoder = new TextDecoder();
        while (true) {
          const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (chunk.done || !chunk.value) break;
          collectedSse.push(decoder.decode(chunk.value));
          if (collectedSse.join('').includes('session.renamed')) break;
        }
      })();

      const createRes = await fetch(`${engine.url}/api/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Test Session', directory: workDir }),
      });
      expect(createRes.status).toBe(200);
      const created = await unwrapDataObject(createRes);
      const sessionID = String(created.id ?? '');
      expect(sessionID.length).toBeGreaterThan(0);

      const patchRes = await fetch(`${engine.url}/api/session/${sessionID}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ title: 'Updated Pi Session' }),
      });
      expect(patchRes.status).toBe(204);

      const getRes = await fetch(`${engine.url}/api/session/${sessionID}`, {
        headers: { Authorization: authHeader },
      });
      expect(getRes.status).toBe(200);
      const fetched = await unwrapDataObject(getRes);
      expect(fetched.title).toBe('Updated Pi Session');

      await readPump;
      sseController.abort();
      const sseText = collectedSse.join('');
      expect(sseText).toContain('server.connected');
      expect(sseText).toContain('session.created');
      expect(sseText).toContain('session.renamed');

      const agentSwitch = await fetch(`${engine.url}/api/session/${sessionID}/agent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ agent: 'plan' }),
      });
      expect(agentSwitch.status).toBe(204);

      const modelSwitch = await fetch(`${engine.url}/api/session/${sessionID}/model`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: { providerID: 'opencode', modelID: 'big-pickle' } }),
      });
      expect(modelSwitch.status).toBe(204);

      const forkRes = await fetch(`${engine.url}/api/session/${sessionID}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(forkRes.status).toBe(200);
      const forked = await unwrapDataObject(forkRes);
      const forkMeta = isRecord(forked.fork) ? forked.fork : {};
      expect(String(forkMeta.sessionID ?? '')).toBe(sessionID);
      expect(String(forked.title ?? '')).toContain('(fork #1)');

      const moveRes = await fetch(`${engine.url}/api/session/${sessionID}/move`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ directory: secondDir }),
      });
      expect(moveRes.status).toBe(204);

      const movedCheck = await unwrapDataObject(
        await fetch(`${engine.url}/api/session/${sessionID}`, { headers: { Authorization: authHeader } }),
      );
      const movedDir = isRecord(movedCheck.location) ? movedCheck.location.directory : undefined;
      expect(movedDir).toBe(fs.realpathSync(secondDir));

      const shellEnded = waitForHubEvent(engine.events, 'session.shell.ended');
      const shellRes = await fetch(`${engine.url}/api/session/${sessionID}/shell`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command: 'echo pi-shell-ok' }),
      });
      expect(shellRes.status).toBe(204);
      await shellEnded;

      const msgsRes = await fetch(`${engine.url}/api/session/${sessionID}/message`, {
        headers: { Authorization: authHeader },
      });
      expect(msgsRes.status).toBe(200);
      const msgsBody = await parseJsonObject(msgsRes);
      const projectedMessages = Array.isArray(msgsBody.data) ? msgsBody.data : [];
      expect(projectedMessages.length).toBeGreaterThan(0);

      const inboxRes = await fetch(`${engine.url}/api/session/${sessionID}/inbox`, {
        headers: { Authorization: authHeader },
      });
      expect(inboxRes.status).toBe(200);

      const revertRes = await fetch(`${engine.url}/api/session/${sessionID}/revert/conversation-only`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ messageID: 'nonexistent-msg' }),
      });
      expect(revertRes.status).toBe(200);
      expect((await parseJsonObject(revertRes)).data).toEqual({
        messageID: 'nonexistent-msg',
        partID: 'openchamber:conversation-revert:v1',
        files: [],
      });

      const unrevertRes = await fetch(`${engine.url}/api/session/${sessionID}/revert`, {
        method: 'DELETE',
        headers: { Authorization: authHeader },
      });
      expect(unrevertRes.status).toBe(204);

      const listRes = await fetch(`${engine.url}/api/session`, { headers: { Authorization: authHeader } });
      expect(listRes.status).toBe(200);
      const list = await unwrapDataArray(listRes);
      expect(list.length).toBeGreaterThanOrEqual(2);

      const vcsRes = await fetch(`${engine.url}/api/vcs?directory=${encodeURIComponent(workDir)}`, {
        headers: { Authorization: authHeader },
      });
      expect(vcsRes.status).toBe(200);

      const fsListRes = await fetch(`${engine.url}/api/fs/list?directory=${encodeURIComponent(workDir)}`, {
        headers: { Authorization: authHeader },
      });
      expect(fsListRes.status).toBe(200);
      const entries = await unwrapDataArray(fsListRes);
      expect(entries.some((entry) => isRecord(entry) && entry.path === 'hello.txt')).toBe(true);

      const fsWriteRes = await fetch(`${engine.url}/api/experimental/fs/write`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ directory: workDir, path: 'written.txt', content: 'pi-write' }),
      });
      expect(fsWriteRes.status).toBe(200);

      const fsReadRes = await fetch(`${engine.url}/api/fs/read/written.txt?directory=${encodeURIComponent(workDir)}`, {
        headers: { Authorization: authHeader },
      });
      expect(fsReadRes.status).toBe(200);
      expect(await fsReadRes.text()).toBe('pi-write');

      const [verRes, skillRes, agentRes, cmdRes, configRes] = await Promise.all([
        fetch(`${engine.url}/api/version`, { headers: { Authorization: authHeader } }),
        fetch(`${engine.url}/api/skill`, { headers: { Authorization: authHeader } }),
        fetch(`${engine.url}/api/agent`, { headers: { Authorization: authHeader } }),
        fetch(`${engine.url}/api/command`, { headers: { Authorization: authHeader } }),
        fetch(`${engine.url}/api/config`, { headers: { Authorization: authHeader } }),
      ]);
      expect(verRes.status).toBe(200);
      expect(skillRes.status).toBe(200);
      expect(agentRes.status).toBe(200);
      expect(cmdRes.status).toBe(200);
      expect(configRes.status).toBe(200);

      const delRes = await fetch(`${engine.url}/api/session/${sessionID}`, {
        method: 'DELETE',
        headers: { Authorization: authHeader },
      });
      expect(delRes.status).toBe(204);

      const lingeringSseController = new AbortController();
      const lingeringSse = await fetch(`${engine.url}/api/event`, {
        headers: { Authorization: authHeader },
        signal: lingeringSseController.signal,
      });
      expect(lingeringSse.status).toBe(200);
      await engine.stop();
      lingeringSseController.abort();
    } finally {
      sseController.abort();
      await engine.stop();
    }
  });
});

describe('PiPermissionsAndForms and createPiWebBridge', () => {
  test('handles once/always/reject permissions and interactive question forms via HTTP routes', async () => {
    const workDir = makeTempDir('oc-pi-perm-work-');
    const agentDir = makeTempDir('oc-pi-perm-agent-');
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });

    try {
      const handlers: Array<(event: { toolName: string; input: JsonObject }) => Promise<JsonObject | undefined>> = [];
      const tools = new Map<string, (id: string, params: JsonObject) => Promise<JsonObject>>();

      const sessionID = 'sess-perm-1';
      const factory = engine.permissions.createExtensionFactory(sessionID, workDir, () => [
        { action: 'shell', resource: 'ls*', effect: 'ask' },
      ]);
      factory(
        createStubExtensionApi(
          (handler) => handlers.push(handler),
          (name, execute) => tools.set(name, execute),
        ),
      );

      expect(handlers.length).toBe(1);
      const toolCall = handlers[0];
      if (!toolCall) throw new Error('Expected tool_call handler');

      const onceAsked = waitForHubEvent(engine.events, 'permission.asked');
      const oncePending = toolCall({ toolName: 'bash', input: { command: 'ls -la' } });
      await onceAsked;
      const pendingOnce = await unwrapDataArray(await fetch(`${engine.url}/api/session/${sessionID}/permission`));
      expect(pendingOnce.length).toBe(1);
      const permOnceID = isRecord(pendingOnce[0]) ? String(pendingOnce[0].id ?? '') : '';
      const replyOnceRes = await fetch(`${engine.url}/api/session/${sessionID}/permission/${permOnceID}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'once' }),
      });
      expect(replyOnceRes.status).toBe(204);
      expect(await oncePending).toBeUndefined();

      const alwaysAsked = waitForHubEvent(engine.events, 'permission.asked');
      const alwaysPending = toolCall({ toolName: 'bash', input: { command: 'ls -la' } });
      await alwaysAsked;
      const pendingAlways = await unwrapDataArray(await fetch(`${engine.url}/api/session/${sessionID}/permission`));
      const permAlwaysID = isRecord(pendingAlways[0]) ? String(pendingAlways[0].id ?? '') : '';
      const replyAlwaysRes = await fetch(`${engine.url}/api/session/${sessionID}/permission/${permAlwaysID}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'always' }),
      });
      expect(replyAlwaysRes.status).toBe(204);
      expect(await alwaysPending).toBeUndefined();

      const savedRules = await unwrapDataArray(await fetch(`${engine.url}/api/permission/saved`));
      expect(savedRules.length).toBe(1);

      expect(await toolCall({ toolName: 'bash', input: { command: 'ls -la' } })).toBeUndefined();

      const askRmFactory = engine.permissions.createExtensionFactory('sess-perm-reject', workDir, () => [
        { action: 'shell', resource: 'rm**', effect: 'ask' },
      ]);
      const rejectHandlers: Array<(event: { toolName: string; input: JsonObject }) => Promise<JsonObject | undefined>> = [];
      askRmFactory(
        createStubExtensionApi(
          (handler) => rejectHandlers.push(handler),
          () => {},
        ),
      );
      const rejectHandler = rejectHandlers[0];
      if (!rejectHandler) throw new Error('Expected reject tool_call handler');
      const rejectAsked = waitForHubEvent(engine.events, 'permission.asked');
      const rejectCall = rejectHandler({ toolName: 'bash', input: { command: 'rm -rf /tmp/y' } });
      await rejectAsked;
      const pendingReject = await unwrapDataArray(await fetch(`${engine.url}/api/session/sess-perm-reject/permission`));
      const permRejectID = isRecord(pendingReject[0]) ? String(pendingReject[0].id ?? '') : '';
      const rejectReplyRes = await fetch(`${engine.url}/api/session/sess-perm-reject/permission/${permRejectID}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', message: 'Not allowed' }),
      });
      expect(rejectReplyRes.status).toBe(204);
      const rejectResult = await rejectCall;
      expect(rejectResult?.block).toBe(true);

      const questionExec = tools.get('question');
      expect(questionExec).toBeDefined();
      if (questionExec) {
        const formAsked = waitForHubEvent(engine.events, 'form.created');
        const formPending = questionExec('tool-q1', {
          questions: [{ id: 'choice', header: 'Choice', question: 'Pick one', options: [{ label: 'Alpha' }] }],
        });
        await formAsked;
        const forms = await unwrapDataArray(await fetch(`${engine.url}/api/session/${sessionID}/form`));
        expect(forms.length).toBe(1);
        const formID = isRecord(forms[0]) ? String(forms[0].id ?? '') : '';
        const formReplyRes = await fetch(`${engine.url}/api/session/${sessionID}/form/${formID}/reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ answers: [['Alpha']] }),
        });
        expect(formReplyRes.status).toBe(204);
        const formResult = await formPending;
        expect(JSON.stringify(formResult)).toContain('Alpha');
      }
    } finally {
      await engine.stop();
    }
  });

  test('createPiWebBridge manages startup, readiness, compatibility, and shutdown', async () => {
    const dataDir = makeTempDir('oc-pi-bridge-data-');
    const workDir = makeTempDir('oc-pi-bridge-work-');
    let boundPort = 0;
    let readyState = false;
    let startedCount = 0;

    const bridge = createPiWebBridge({
      dataDir,
      ensurePassword: async () => 'bridge-secret',
      getDefaultDirectory: async () => workDir,
      readSettings: async () => ({}),
      setOpenCodePort: (port) => { boundPort = port; },
      getExpressApp: () => null,
      setupProxy: () => {},
      markReady: (ready) => { readyState = ready; },
      clearError: () => {},
      setLastError: () => {},
      setRestarting: () => {},
      isShuttingDown: () => false,
      useExternalServer: () => false,
      onStarted: () => { startedCount += 1; },
      onRestarted: () => {},
      executeAgentTool: async () => ({ ok: true }),
      decideLimitFailover: async () => ({ action: 'none' }),
      settleLimitFailover: () => {},
      fallbackStart: async () => { throw new Error('fallbackStart must not run'); },
      fallbackWaitForReady: async () => {},
      fallbackRestart: async () => false,
      fallbackRefresh: async () => ({ reloaded: false, external: false }),
      fallbackCompatibility: async () => ({
        state: 'unavailable',
        version: null,
        binary: null,
        installation: 'bundled',
        minimumVersion: '2.0.0',
        canInstall: false,
      }),
      fallbackResolutionSnapshot: async () => { throw new Error('fallbackResolutionSnapshot must not run'); },
      fallbackUpgradeCapability: () => ({ supported: false, manager: 'openchamber', reason: 'bundled' }),
      fallbackTriggerHealthCheck: async () => {},
    });

    try {
      await bridge.startAtStartup(() => new AbortController().signal);
      await bridge.waitForReady(5000, 50);
      expect(readyState).toBe(true);
      expect(boundPort).toBeGreaterThan(0);
      expect(startedCount).toBe(1);

      const compat = await bridge.getCompatibility();
      expect(compat.state).toBe('compatible');
      expect(compat.installation).toBe('bundled');
      expect(compat.canInstall).toBe(false);

      const resolution = await bridge.getResolutionSnapshot({});
      expect(resolution.resolved).toBe('builtin-pi');
      expect(resolution.source).toBe('bundled');

      const upgradeCap = bridge.getUpgradeCapability();
      expect(upgradeCap.supported).toBe(false);
      expect(upgradeCap.reason).toBe('bundled');

      const refresh = await bridge.refreshAfterConfigChange('test');
      expect(refresh).toEqual({ reloaded: true, external: false });
    } finally {
      await bridge.stop();
    }
  });
});
