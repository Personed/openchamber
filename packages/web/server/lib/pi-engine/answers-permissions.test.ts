import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { AgentSession, AgentSessionEvent, ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { PiEventHub } from './events.js';
import { runExecuteScript } from './execute-tool.js';
import { PiPermissionsAndForms, permissionRejectionReason } from './permissions-and-forms.js';
import { PiBlobStore, projectEntriesToWireMessages } from './session-projection.js';
import { createPiCompatTools } from './tool-compat.js';

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-answers-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

type ToolCallHandler = (event: { toolName: string; input: JsonObject }) => Promise<JsonObject | undefined>;

const captureToolCallHandler = (
  permissions: PiPermissionsAndForms,
  options: {
    directory: string;
    effect: 'ask' | 'deny';
    mode?: string;
  },
): ToolCallHandler => {
  let handler: ToolCallHandler | undefined;
  /* SAFETY: minimal ExtensionAPI stub; only on/registerTool are exercised. */
  const api = Object.assign(Object.create(null), {
    on: (eventName: string, fn: ToolCallHandler) => {
      if (eventName === 'tool_call') handler = fn;
    },
    registerTool: () => {},
  }) as ExtensionAPI;
  const factory = permissions.createExtensionFactory(
    'ses_test',
    options.directory,
    () => [{ action: 'read', resource: 'notes.secret', effect: options.effect }],
    undefined,
    () => options.mode,
  );
  factory(api);
  if (!handler) throw new Error('tool_call handler was not registered');
  return handler;
};

const askAndReply = async (
  handler: ToolCallHandler,
  permissions: PiPermissionsAndForms,
  hub: PiEventHub,
  decision: 'once' | 'reject',
  message?: string,
): Promise<JsonObject | undefined> => {
  const asked = new Promise<string>((resolve) => {
    const unsubscribe = hub.subscribe((event) => {
      if (event.type === 'permission.asked' && isString(event.data.id)) {
        unsubscribe();
        resolve(event.data.id);
      }
    });
  });
  const pending = handler({ toolName: 'read', input: { path: 'notes.secret' } });
  const requestID = await asked;
  expect(permissions.replyPermission('ses_test', requestID, decision, message)).toBe(true);
  return pending;
};

describe('permission rejection reaches the agent', () => {
  test('deny with a note blocks with the permission.rejected envelope and lets the turn continue', async () => {
    const directory = makeTempDir();
    const hub = new PiEventHub();
    const permissions = new PiPermissionsAndForms({ agentDir: directory, defaultDirectory: directory, events: hub });
    const handler = captureToolCallHandler(permissions, { directory, effect: 'ask' });

    const result = await askAndReply(handler, permissions, hub, 'reject', 'Use the public notes instead');

    expect(result).toEqual({
      block: true,
      reason: permissionRejectionReason('Use the public notes instead'),
    });
    expect(JSON.parse(String(result?.reason))).toEqual({
      error: { type: 'permission.rejected', message: 'Use the public notes instead' },
      content: [],
    });
  });

  test('deny without a note terminates the turn', async () => {
    const directory = makeTempDir();
    const hub = new PiEventHub();
    const permissions = new PiPermissionsAndForms({ agentDir: directory, defaultDirectory: directory, events: hub });
    const handler = captureToolCallHandler(permissions, { directory, effect: 'ask' });

    const result = await askAndReply(handler, permissions, hub, 'reject');

    expect(result?.block).toBe(true);
    expect(result?.terminate).toBe(true);
  });

  test('accept-everything mode runs what the rules would ask about, but a deny rule still blocks', async () => {
    const directory = makeTempDir();
    const hub = new PiEventHub();
    const permissions = new PiPermissionsAndForms({ agentDir: directory, defaultDirectory: directory, events: hub });

    const askHandler = captureToolCallHandler(permissions, { directory, effect: 'ask', mode: 'auto' });
    await expect(askHandler({ toolName: 'read', input: { path: 'notes.secret' } })).resolves.toBeUndefined();

    const denyHandler = captureToolCallHandler(permissions, { directory, effect: 'deny', mode: 'auto' });
    const denied = await denyHandler({ toolName: 'read', input: { path: 'notes.secret' } });
    expect(denied?.block).toBe(true);
    expect(JSON.parse(String(denied?.reason)).error.type).toBe('permission.rejected');
  });
});

describe('execute code mode', () => {
  test('tools.* hands the script JSON text it can parse', async () => {
    const result = await runExecuteScript({
      code: [
        "const listing = await tools.openchamber({ action: 'session.list', parameters: { query: 'Notice recipient' } })",
        'const recipient = JSON.parse(listing).data.sessions.find((session) => session.title === \'Notice recipient\')',
        'return recipient.id',
      ].join('\n'),
      toolNames: ['openchamber'],
      context: { sessionID: 'ses_sender', directory: '/tmp' },
      executeAgentTool: async () => ({
        schemaVersion: 1,
        ok: true,
        action: 'session.list',
        data: { sessions: [{ id: 'ses_recipient', title: 'Notice recipient' }] },
      }),
    });

    expect(result.output).toBe('ses_recipient');
  });

  test('long output is truncated with the whole output kept under tool-output', async () => {
    const result = await runExecuteScript({
      code: "return Array.from({ length: 6000 }, (_, index) => 'verify report line ' + index).join('\\n')",
      toolNames: [],
      context: { sessionID: 'ses_test', directory: '/tmp' },
      executeAgentTool: async () => ({}),
    });

    const metadata = isRecord(result.metadata) ? result.metadata : {};
    expect(metadata.truncated).toBe(true);
    expect(isString(metadata.outputPath)).toBe(true);
    expect(String(metadata.outputPath)).toContain('/tool-output/');
    expect(String(result.output).length).toBeLessThan(60_000);
    const kept = fs.readFileSync(String(metadata.outputPath), 'utf8');
    expect(kept).toContain('verify report line 5999');
    fs.rmSync(String(metadata.outputPath), { force: true });
  });

  test('an accepted subcall reports its running row so the chat can draw the page', async () => {
    const progress: JsonObject[] = [];
    await runExecuteScript({
      code: "return await tools.openchamber_render({ action: 'render.page', parameters: { title: 'Valid page', ui: 'root = Stack([])' } })",
      toolNames: ['openchamber_render'],
      context: {
        sessionID: 'ses_test',
        directory: '/tmp',
        onProgress: (metadata) => progress.push(metadata),
      },
      executeAgentTool: async (payload) => {
        payload.onAccepted?.();
        return { schemaVersion: 1, ok: true, action: 'render.page', data: { shown: true, title: 'Valid page' } };
      },
    });

    const accepted = progress.find((metadata) => {
      const calls = Array.isArray(metadata.toolCalls) ? metadata.toolCalls : [];
      const row = isRecord(calls[0]) ? calls[0] : {};
      const rowMetadata = isRecord(row.metadata) ? row.metadata : {};
      const render = isRecord(rowMetadata.openchamber_render) ? rowMetadata.openchamber_render : {};
      return row.status === 'running' && render.accepted === true && isString(rowMetadata.openchamberCallID);
    });
    expect(accepted).toBeDefined();
  });
});

describe('compat tools', () => {
  test('grep is registered and reports its match count', async () => {
    const directory = makeTempDir();
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'src', 'retry.ts'),
      'export const withRetry = () => withRetry;\nconst again = withRetry;\n',
    );
    const grep = createPiCompatTools(directory).find((tool) => tool.name === 'grep');
    expect(grep).toBeDefined();

    /* SAFETY: the stub context is unused by the grep tool. */
    const result = await grep?.execute(
      'call_grep',
      { pattern: 'withRetry', path: 'src' },
      undefined,
      undefined,
      Object.create(null),
    );

    const text = (result?.content ?? [])
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n');
    expect(text.startsWith('Found 2 matches\n')).toBe(true);
    expect(text).toContain('retry.ts:1:');
    expect(isRecord(result?.details) ? result.details.matches : undefined).toBe(2);
  });

  test('grep searches with the shipped ripgrep when no rg is on PATH and downloads are off', async () => {
    const directory = makeTempDir();
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src', 'retry.ts'), 'export const withRetry = 1;\n');
    const grep = createPiCompatTools(directory).find((tool) => tool.name === 'grep');
    expect(grep).toBeDefined();

    // A CI runner with no system ripgrep: PATH and Pi's own bin directory
    // hold no rg, and offline mode forbids Pi's GitHub download fallback.
    const saved = {
      PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PI_OFFLINE: process.env.PI_OFFLINE,
    };
    process.env.PATH = makeTempDir();
    process.env.PI_CODING_AGENT_DIR = makeTempDir();
    process.env.PI_OFFLINE = '1';
    try {
      /* SAFETY: the stub context is unused by the grep tool. */
      const result = await grep?.execute(
        'call_grep_offline',
        { pattern: 'withRetry', path: 'src' },
        undefined,
        undefined,
        Object.create(null),
      );
      const text = (result?.content ?? [])
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n');
      expect(text.startsWith('Found 1 match\n')).toBe(true);
      expect(text).toContain('retry.ts:1:');
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('a failed edit names oldString and the path as given', async () => {
    const directory = makeTempDir();
    fs.mkdirSync(path.join(directory, 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src', 'api', 'retry.ts'), 'export const retry = 1;\n');
    const edit = createPiCompatTools(directory).find((tool) => tool.name === 'edit');
    expect(edit).toBeDefined();

    await expect(edit?.execute(
      'call_edit',
      { path: 'src/api/retry.ts', oldString: 'verify-marker-not-present', newString: 'verify-marker-replaced' },
      undefined,
      undefined,
      Object.create(null),
    )).rejects.toThrow('Could not find oldString in src/api/retry.ts');
  });
});

describe('assistant end ordering', () => {
  test('onAssistantEnd runs after Pi persists the message, not during the event', async () => {
    const hub = new PiEventHub();
    let listener: ((event: AgentSessionEvent) => Promise<void>) | undefined;
    /* SAFETY: minimal AgentSession stub; only subscribe is exercised. */
    const session: AgentSession = Object.assign(Object.create(null), {
      subscribe: (fn: (event: AgentSessionEvent) => Promise<void>) => {
        listener = fn;
        return () => {};
      },
    });
    const ended: string[] = [];
    hub.attachSession(session, {
      sessionID: 'ses_test',
      directory: '/tmp',
      getAgent: () => 'build',
      getVariant: () => undefined,
      onAssistantEnd: (_message, assistantMessageID) => {
        ended.push(assistantMessageID);
      },
    });
    if (!listener) throw new Error('session listener was not registered');

    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'The final answer.' }],
      api: 'openai-completions',
      provider: 'perf',
      model: 'stream',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    const pending = listener({ type: 'message_end', message });
    expect(ended).toEqual([]);
    await pending;
    await Promise.resolve();
    expect(ended).toHaveLength(1);
  });
});

describe('session projection', () => {
  test('a late snapshot meta for an earlier step does not rename the final answer', () => {
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const assistant = (text: string, timestamp: number, stopReason: 'stop' | 'toolUse') => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
      api: 'openai-completions',
      provider: 'perf',
      model: 'stream',
      usage,
      stopReason,
      timestamp,
    });
    const entry = (id: string, value: JsonObject): SessionEntry => Object.assign(Object.create(null), {
      id,
      parentId: null,
      timestamp: new Date(1_700_000_000_000).toISOString(),
      ...value,
    });
    /* SAFETY: entries carry the fields the projection reads. */
    const entries = [
      entry('e1', { type: 'message', message: { role: 'user', content: 'Fix it.', timestamp: 1 } }),
      entry('e2', { type: 'message', message: assistant('Editing.', 2, 'toolUse') }),
      entry('e3', { type: 'custom', customType: 'openchamber-assistant-meta', data: { id: 'msg_step' } }),
      entry('e4', { type: 'message', message: assistant('The final answer.', 3, 'stop') }),
      entry('e5', { type: 'custom', customType: 'openchamber-assistant-meta', data: { id: 'msg_final' } }),
      entry('e6', {
        type: 'custom',
        customType: 'openchamber-assistant-meta',
        data: { id: 'msg_step', snapshot: { start: 'tree-start', end: 'tree-end', files: [] } },
      }),
    ];

    const messages = projectEntriesToWireMessages({
      entries,
      defaultAgent: 'build',
      blobStore: new PiBlobStore(),
    });

    const assistants = messages.filter((message) => message.type === 'assistant');
    expect(assistants.map((message) => message.id)).toEqual(['msg_step', 'msg_final']);
    expect(assistants[0]?.snapshot).toEqual({ start: 'tree-start', end: 'tree-end', files: [] });
    const finalContent = Array.isArray(assistants[1]?.content) ? assistants[1].content : [];
    expect(finalContent).toEqual([{ type: 'text', text: 'The final answer.' }]);
  });
});
