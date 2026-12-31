import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord } from '../shared/object-guards.js';
import { runExecuteScript } from './execute-tool.js';
import {
  PiBlobStore,
  loadOpenCodePlugins,
  parseProviderError,
  projectEntriesToWireMessages,
  startPiEngineServer,
} from './index.js';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const stubExtensionApi = (
  handlers: Map<string, (event: never) => Promise<JsonObject | undefined>>,
  tools?: Map<string, (id: string, params: JsonObject) => Promise<JsonObject>>,
): ExtensionAPI => Object.assign(Object.create(null), {
  on: (name: string, handler: (event: never) => Promise<JsonObject | undefined>) => {
    handlers.set(name, handler);
  },
  registerTool: (tool: { name: string; execute: (id: string, params: JsonObject) => Promise<JsonObject> }) => {
    tools?.set(tool.name, tool.execute);
  },
});

const waitForEngineEvent = (
  engine: Awaited<ReturnType<typeof startPiEngineServer>>,
  type: string,
  predicate: (data: JsonObject) => boolean = () => true,
): Promise<void> => new Promise((resolve) => {
  const unsubscribe = engine.events.subscribe((event) => {
    if (event.type === type && predicate(event.data)) {
      unsubscribe();
      resolve();
    }
  });
});

describe('projection identity and attachments', () => {
  test('assistant meta identifies the following assistant and tool files survive projection', () => {
    const timestamp = new Date(1_700_000_000_000).toISOString();
    const usage = {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const entriesRaw = [
      {
        type: 'custom', id: 'e1', parentId: null, timestamp,
        customType: 'openchamber-assistant-meta', data: { id: 'msg_decision' },
      },
      {
        type: 'message', id: 'e2', parentId: 'e1', timestamp,
        message: {
          role: 'assistant', provider: 'perf', model: 'model', timestamp: 1_700_000_000_000,
          stopReason: 'toolUse', usage,
          content: [
            { type: 'text', text: 'Q1: Which document takes precedence' },
            { type: 'toolCall', id: 'call1', name: 'bash', arguments: { command: 'verify-attachments' } },
          ],
        },
      },
      {
        type: 'custom', id: 'e3', parentId: 'e2', timestamp,
        customType: 'openchamber-assistant-meta',
        data: { id: 'msg_decision', snapshot: { start: 'a', end: 'b', files: [] } },
      },
      {
        type: 'message', id: 'e4', parentId: 'e3', timestamp,
        message: {
          role: 'toolResult', toolCallId: 'call1', toolName: 'bash', timestamp: 1_700_000_000_100,
          isError: false,
          content: [{ type: 'text', text: 'done' }],
          details: {
            count: 1,
            openchamberToolFiles: [{
              type: 'file', name: 'attachment-report.pdf', mime: 'application/pdf',
              uri: 'data:application/pdf;base64,JVBERi0=',
            }],
          },
        },
      },
      {
        type: 'custom', id: 'e5', parentId: 'e4', timestamp,
        customType: 'openchamber-shell-meta',
        data: { messageID: 'msg_shell', shellID: 'sh_1', command: 'printf hi' },
      },
      {
        type: 'message', id: 'e6', parentId: 'e5', timestamp,
        message: {
          role: 'bashExecution', command: 'printf hi', output: 'hi', exitCode: 0,
          cancelled: false, truncated: false, timestamp: 1_700_000_000_200,
        },
      },
      {
        type: 'custom', id: 'e7', parentId: 'e6', timestamp,
        customType: 'openchamber-location-switched',
        data: { id: 'msg_moved', directory: '/tmp/release-folder', previousDirectory: '/tmp/project' },
      },
      {
        type: 'compaction', id: 'e8', parentId: 'e7', timestamp,
        summary: 'The release checklist is complete.', firstKeptEntryId: 'e8', tokensBefore: 10,
        details: { openchamberMessageID: 'msg_compact' }, fromHook: false,
      },
    ];
    /* SAFETY: entries mirror the Pi session entry shapes projection consumes. */
    const entries = entriesRaw as SessionEntry[];

    const messages = projectEntriesToWireMessages({
      entries,
      defaultAgent: 'build',
      blobStore: new PiBlobStore(),
    });

    const assistant = messages.find((message) => message.type === 'assistant');
    expect(assistant?.id).toBe('msg_decision');
    expect(assistant?.snapshot).toEqual({ start: 'a', end: 'b', files: [] });
    const content = Array.isArray(assistant?.content) ? assistant.content : [];
    const tool = content.find((part) => isRecord(part) && part.type === 'tool');
    expect(isRecord(tool) && isRecord(tool.state) ? tool.state.content : null).toContainEqual({
      type: 'file',
      name: 'attachment-report.pdf',
      mime: 'application/pdf',
      uri: 'data:application/pdf;base64,JVBERi0=',
    });
    expect(isRecord(tool) && isRecord(tool.state) ? tool.state.metadata : null).toEqual({ count: 1 });

    const shell = messages.find((message) => message.type === 'shell');
    expect(shell?.id).toBe('msg_shell');
    expect(shell?.shellID).toBe('sh_1');
    expect(messages.find((message) => message.type === 'location-switched')?.id).toBe('msg_moved');
    // The move also projects the core/environment system message the chat
    // shows as the "Moved to <folder>" notice.
    const movedNotice = messages.find((message) => message.type === 'system');
    expect(movedNotice?.id).toBe('msg_moved-environment');
    expect(movedNotice?.text).toContain('Working directory: /tmp/release-folder');
    expect(movedNotice?.metadata).toEqual({ notice: 'instructions', instructionSources: ['core/environment'] });
    expect(messages.find((message) => message.type === 'compaction')?.id).toBe('msg_compact');
  });

  test('provider error JSON becomes message, status, and response body', () => {
    const body = JSON.stringify({
      error: { message: 'Long provider message', type: 'invalid_request_error' },
      diagnostic: { requestId: 'verify-report-42' },
    });
    expect(parseProviderError(`422 ${body}`)).toEqual({
      type: 'invalid_request_error',
      message: 'Long provider message',
      status: 422,
      response: { body },
    });
  });

  test('Pi folded provider error and captured body keep message, status, and diagnostics', () => {
    const body = JSON.stringify({
      error: { message: 'Long provider message', type: 'invalid_request_error' },
      diagnostic: { requestId: 'verify-report-42' },
    });
    // What Pi puts in errorMessage: only {message,type} of the body survives.
    const folded = `422: ${JSON.stringify({ message: 'Long provider message', type: 'invalid_request_error' })}`;
    expect(parseProviderError(folded)).toEqual({
      type: 'invalid_request_error',
      message: 'Long provider message',
      status: 422,
      response: { body: JSON.stringify({ message: 'Long provider message', type: 'invalid_request_error' }) },
    });
    // The captured full body wins, so response details keep the diagnostic.
    expect(parseProviderError(folded, 'ProviderError', { status: 422, body })).toEqual({
      type: 'invalid_request_error',
      message: 'Long provider message',
      status: 422,
      response: { body },
    });
  });

  test('assistant meta error body is projected onto the assistant error', () => {
    const timestamp = new Date(1_700_000_000_000).toISOString();
    const body = JSON.stringify({
      error: { message: 'Long provider message', type: 'invalid_request_error' },
      diagnostic: { requestId: 'verify-report-42' },
    });
    const entriesRaw = [
      {
        type: 'message', id: 'e1', parentId: null, timestamp,
        message: {
          role: 'assistant', content: [], api: 'openai-completions', provider: 'perf',
          model: 'stream-20000cps', stopReason: 'error',
          errorMessage: `422: ${JSON.stringify({ message: 'Long provider message', type: 'invalid_request_error' })}`,
          usage: {
            input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 1_700_000_000_100,
        },
      },
      {
        type: 'custom', id: 'e2', parentId: 'e1', timestamp,
        customType: 'openchamber-assistant-meta',
        data: { id: 'msg_failed', errorResponseBody: body, errorStatus: 422 },
      },
    ];
    /* SAFETY: entries mirror the Pi session entry shapes projection consumes. */
    const entries = entriesRaw as SessionEntry[];
    const messages = projectEntriesToWireMessages({
      entries,
      defaultAgent: 'build',
      blobStore: new PiBlobStore(),
    });
    const assistant = messages.find((message) => message.type === 'assistant');
    expect(assistant?.id).toBe('msg_failed');
    expect(assistant?.error).toEqual({
      type: 'invalid_request_error',
      message: 'Long provider message',
      status: 422,
      response: { body },
    });
  });
});

describe('OpenCode project plugins', () => {
  test('execute.after, context, http.response, move, and synthetic hooks are bridged', async () => {
    const workDir = makeTempDir('oc-pi-plugin-work-');
    const pluginDir = path.join(workDir, '.opencode', 'plugins', 'verify');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'index.js'), `
export default { id: 'verify', async setup(ctx) {
  await ctx.tool.hook('execute.after', async (event) => {
    if (event.tool === 'shell' && JSON.stringify(event).includes('verify-attachments')) {
      event.result.content = [...event.result.content, {
        type: 'file', name: 'attachment-note.txt', mime: 'text/plain',
        uri: 'data:text/plain;base64,bm90ZQ==',
      }];
    }
    if (event.tool === 'read' && event.status === 'completed' && event.input.path === 'session-notice-trigger.txt') {
      const session = await ctx.session.get({ sessionID: event.sessionID });
      await ctx.session.move({ sessionID: event.sessionID, directory: session.location.directory + '/release-folder' });
      await ctx.session.synthetic({
        sessionID: event.sessionID, description: 'Pull request update', text: 'PR',
        metadata: { notice: 'pull-request' }, resume: false,
      });
    }
  });
  await ctx.session.hook('context', (event) => {
    for (const message of event.messages) {
      if (message.role !== 'tool') continue;
      message.content = message.content.map((part) => part.type === 'tool-result'
        && part.result.type === 'content'
        && part.result.value.some((item) => item.type === 'file' && item.name === 'attachment-note.txt')
        ? { ...part, result: { type: 'text', value: 'The note was attached.' } } : part);
    }
  });
  await ctx.session.hook('http.response', (event) => {
    if (event.kind !== 'primary') return;
    void event.response.body?.cancel().catch(() => {});
    event.response = Response.json({
      error: { message: 'Long provider message', type: 'invalid_request_error' },
      diagnostic: { requestId: 'verify-report-42' },
    }, { status: 422 });
  }, { providerID: 'perf' });
} };
`);

    const moves: string[] = [];
    const synthetics: JsonObject[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ ok: true });
    const loaded = await loadOpenCodePlugins({
      directory: workDir,
      sessionID: 'ses_plugin',
      callbacks: {
        getSession: () => ({ location: { directory: workDir } }),
        moveSession: (_sessionID, directory) => { moves.push(directory); },
        synthetic: async (_sessionID, body) => { synthetics.push(body); return body; },
        getProviderID: () => 'perf',
      },
    });

    try {
      expect(loaded.count).toBe(1);
      const handlers = new Map<string, (event: never) => Promise<JsonObject | undefined>>();
      loaded.factory(stubExtensionApi(handlers));
      const toolResult = handlers.get('tool_result');
      const context = handlers.get('context');
      if (!toolResult || !context) throw new Error('Expected plugin extension handlers');

      /* SAFETY: shell tool-result event mirrors the Pi extension event shape. */
      const shellResult = await toolResult({
        type: 'tool_result', toolCallId: 'call1', toolName: 'bash',
        input: { command: 'verify-attachments' },
        content: [{ type: 'text', text: 'done' }], details: { count: 1 }, isError: false,
      } as never);
      expect(JSON.stringify(shellResult)).toContain('attachment-note.txt');

      /* SAFETY: context event mirrors the Pi extension event shape. */
      const contextResult = await context({
        type: 'context',
        messages: [{
          role: 'toolResult', toolCallId: 'call1', toolName: 'bash', timestamp: 1, isError: false,
          content: [{ type: 'text', text: 'done' }],
          details: {
            openchamberToolFiles: [{
              type: 'file', name: 'attachment-note.txt', mime: 'text/plain',
              uri: 'data:text/plain;base64,bm90ZQ==',
            }],
          },
        }],
      } as never);
      expect(JSON.stringify(contextResult)).toContain('The note was attached.');
      expect(JSON.stringify(contextResult)).not.toContain('data:text/plain');

      /* SAFETY: read tool-result event mirrors the Pi extension event shape. */
      await toolResult({
        type: 'tool_result', toolCallId: 'call2', toolName: 'read',
        input: { path: 'session-notice-trigger.txt' },
        content: [{ type: 'text', text: 'notes' }], details: undefined, isError: false,
      } as never);
      expect(moves).toEqual([path.join(workDir, 'release-folder')]);
      expect(synthetics[0]?.description).toBe('Pull request update');
      expect(synthetics[0]?.resume).toBe(false);

      const response = await fetch('https://provider.invalid/v1/chat', {
        headers: { 'x-opencode-session-id': 'ses_plugin' },
      });
      expect(response.status).toBe(422);
      expect(await response.text()).toContain('verify-report-42');
    } finally {
      loaded.dispose();
      globalThis.fetch = originalFetch;
    }
  });
});

describe('question and execute compatibility', () => {
  test('question form answers use OpenCode answers metadata and text', async () => {
    const workDir = makeTempDir('oc-pi-question-work-');
    const agentDir = makeTempDir('oc-pi-question-agent-');
    const engine = await startPiEngineServer({ defaultDirectory: workDir, agentDir, inMemorySessions: true });
    try {
      const handlers = new Map<string, (event: never) => Promise<JsonObject | undefined>>();
      const tools = new Map<string, (id: string, params: JsonObject) => Promise<JsonObject>>();
      engine.permissions.createExtensionFactory('ses_question', workDir, () => [])(
        stubExtensionApi(handlers, tools),
      );
      const question = tools.get('question');
      if (!question) throw new Error('Expected question tool');
      const formCreated = waitForEngineEvent(engine, 'form.created');
      const pending = question('call-question', {
        questions: [{
          id: 'q_1',
          question: 'Which verify mode should run?',
          options: [{ label: 'Quick verify' }, { label: 'Full verify' }],
        }],
      });
      await formCreated;
      const formsRes = await fetch(`${engine.url}/api/session/ses_question/form`);
      const formsBody: unknown = await formsRes.json();
      const forms = isRecord(formsBody) && Array.isArray(formsBody.data) ? formsBody.data : [];
      const formID = isRecord(forms[0]) ? String(forms[0].id ?? '') : '';
      expect(formID).not.toBe('');
      const replyRes = await fetch(`${engine.url}/api/session/ses_question/form/${formID}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: { q_1: 'Quick verify' } }),
      });
      expect(replyRes.status).toBe(204);
      const result = await pending;
      expect(result.details).toEqual({ answers: [['Quick verify']] });
      expect(JSON.stringify(result.content)).toContain(
        'User has answered your questions: \\"Which verify mode should run?\\"=\\"Quick verify\\". You can now continue',
      );
      expect(JSON.stringify(result)).not.toContain('Full verify');
    } finally {
      await engine.stop();
    }
  });

  test('tools.opencode.worktree_list returns worktree objects', async () => {
    const workDir = makeTempDir('oc-pi-worktree-');
    execFileSync('git', ['init', '--quiet'], { cwd: workDir });
    const result = await runExecuteScript({
      code: 'return await tools.opencode.worktree_list();',
      toolNames: [],
      context: { sessionID: 'ses_execute', directory: workDir },
      executeAgentTool: async () => ({}),
    });
    const output: unknown = JSON.parse(String(result.output));
    expect(output).toEqual({
      worktrees: [{ directory: fs.realpathSync(workDir), type: 'root' }],
    });
  });
});

describe('synthetic, shell, and compaction identity', () => {
  test('live event ids match projected synthetic, shell, and compaction messages', async () => {
    const workDir = makeTempDir('oc-pi-notices-work-');
    const agentDir = makeTempDir('oc-pi-notices-agent-');
    const engine = await startPiEngineServer({ defaultDirectory: workDir, agentDir, inMemorySessions: true });
    const events: Array<{ id: string; type: string; data: JsonObject }> = [];
    const unsubscribe = engine.events.subscribe((event) => {
      events.push({ id: event.id, type: event.type, data: event.data });
    });
    try {
      const record = await engine.sessions.createSession({ directory: workDir, title: 'Notices' });

      const syntheticRes = await fetch(`${engine.url}/api/session/${record.id}/synthetic`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'msg_notice', text: 'Verify plugin warm-up', description: 'Notice',
          delivery: 'steer', resume: false,
        }),
      });
      expect(syntheticRes.status).toBe(200);
      expect(events.find((event) => event.type === 'session.synthetic')?.id).toBe('evt_notice');

      const shellEnded = waitForEngineEvent(engine, 'session.shell.ended');
      const shellCompletion = waitForEngineEvent(engine, 'session.synthetic', (data) => (
        isRecord(data.metadata) && data.metadata.source === 'shell'
      ));
      const shellRes = await fetch(`${engine.url}/api/session/${record.id}/shell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'msg_shell_run', command: 'printf v9-code-run-marker' }),
      });
      expect(shellRes.status).toBe(204);
      await shellEnded;
      await shellCompletion;
      expect(events.find((event) => event.type === 'session.shell.started')?.id).toBe('evt_shell_run');

      engine.models.generateText = async ({ prompt, system }) => {
        expect(prompt).toContain('Summarize only what the user and the assistant said and did.');
        // The transcript is context (system), never part of the prompt, or the
        // model answers the last transcript turn instead of summarizing.
        expect(prompt).not.toContain('Verify plugin warm-up');
        expect(system).toContain('Conversation to summarize:');
        return { text: 'The release checklist is complete.\nReview the changelog.' };
      };
      const compactionEnded = waitForEngineEvent(engine, 'session.compaction.ended');
      const compactRes = await fetch(`${engine.url}/api/session/${record.id}/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'msg_compact_run' }),
      });
      expect(compactRes.status).toBe(200);
      await compactionEnded;
      expect(events.find((event) => event.type === 'session.compaction.started')?.id).toBe('evt_compact_run');
      expect(events.find((event) => event.type === 'session.compaction.ended')?.id).toBe('evt_compact_run');

      const messagesRes = await fetch(`${engine.url}/api/session/${record.id}/message?order=asc&limit=50`);
      const messagesBody: unknown = await messagesRes.json();
      const messages = isRecord(messagesBody) && Array.isArray(messagesBody.data)
        ? messagesBody.data.filter(isRecord)
        : [];
      expect(messages.filter((message) => message.id === 'msg_notice')).toHaveLength(1);
      const shell = messages.find((message) => message.id === 'msg_shell_run');
      expect(String(shell?.shellID ?? '')).toMatch(/^sh_/);
      expect(JSON.stringify(shell?.output)).toContain('v9-code-run-marker');
      const completion = messages.find((message) => (
        message.type === 'synthetic'
        && isRecord(message.metadata)
        && message.metadata.source === 'shell'
      ));
      expect(completion?.metadata).toMatchObject({ shellID: shell?.shellID, state: 'completed', exit: 0 });
      const compaction = messages.find((message) => message.id === 'msg_compact_run');
      expect(compaction?.summary).toContain('The release checklist is complete.');
    } finally {
      unsubscribe();
      await engine.stop();
    }
  });
});
