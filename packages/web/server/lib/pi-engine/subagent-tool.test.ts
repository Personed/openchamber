import { describe, expect, test } from 'vitest';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import type { SessionRecord } from './contracts.js';
import type { PiSessionRuntime } from './session-runtime.js';
import { createSubagentRunner, createSubagentToolDefinition, deliverSubagentReport } from './subagent-tool.js';

const makeRecord = (overrides: Partial<SessionRecord>): SessionRecord => ({
  id: 'ses_parent',
  projectID: 'project',
  directory: '/tmp/project',
  title: 'Parent',
  agent: 'build',
  model: { providerID: 'perf', id: 'parent-model', variant: 'high' },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
  permissions: [{ action: 'read', resource: 'notes.secret', effect: 'ask' }],
  ...overrides,
});

const makeHarness = () => {
  const parent = makeRecord({});
  const records = new Map<string, SessionRecord>([[parent.id, parent]]);
  const createdInputs: Array<Parameters<PiSessionRuntime['createSession']>[0]> = [];
  const prompts: Array<{ sessionID: string; text: unknown }> = [];
  const synthetics: Array<{ sessionID: string; body: JsonObject; options: { awaitTurn?: boolean } | undefined }> = [];
  let childEntries: unknown[] = [];
  const sessions = {
    getRecord: (sessionID: string) => records.get(sessionID),
    createSession: async (input: Parameters<PiSessionRuntime['createSession']>[0]) => {
      createdInputs.push(input);
      const child = makeRecord({
        id: 'ses_child',
        title: input.title ?? 'Subagent',
        agent: input.agent ?? 'build',
      });
      if (input.parentID) child.parentID = input.parentID;
      if (input.model) child.model = input.model;
      if (input.permissions) child.permissions = input.permissions;
      records.set(child.id, child);
      return child;
    },
    enqueueOrRunPrompt: async (record: SessionRecord, body: JsonObject) => {
      prompts.push({ sessionID: record.id, text: body.text });
      return { id: 'msg_child', sessionID: record.id, time: { created: 1 }, type: 'user' as const, payload: {}, delivery: 'queue' as const };
    },
    enqueueOrRunSynthetic: async (record: SessionRecord, body: JsonObject, options?: { awaitTurn?: boolean }) => {
      synthetics.push({ sessionID: record.id, body, options });
      return { id: 'msg_report', sessionID: record.id, time: { created: 1 }, type: 'synthetic' as const, payload: {}, delivery: 'queue' as const };
    },
    /* SAFETY: test entries carry only the message fields the runner reads. */
    readSessionEntries: () => childEntries as SessionEntry[],
  };
  const runner = createSubagentRunner(() => sessions);
  return {
    parent,
    records,
    sessions,
    runner,
    createdInputs,
    prompts,
    synthetics,
    setChildEntries: (entries: unknown[]) => { childEntries = entries; },
  };
};

const launch = (harness: ReturnType<typeof makeHarness>, overrides: { model?: string } = {}) =>
  harness.runner.runSubagent({
    parentSessionID: 'ses_parent',
    directory: '/tmp/project',
    agent: 'general',
    description: 'Review the parser',
    prompt: 'Review the parser.',
    onSessionCreated: () => {},
    ...overrides,
  });

describe('subagent tool', () => {
  test('launches in the background, inheriting the parent model and permissions', async () => {
    const harness = makeHarness();
    const result = await launch(harness);

    expect(result.sessionID).toBe('ses_child');
    expect(result.aborted).toBe(false);
    expect(result.output).toContain('background');
    expect(harness.createdInputs).toEqual([{
      directory: '/tmp/project',
      parentID: 'ses_parent',
      title: 'Review the parser',
      agent: 'general',
      model: { providerID: 'perf', id: 'parent-model', variant: 'high' },
      permissions: [{ action: 'read', resource: 'notes.secret', effect: 'ask' }],
    }]);
    expect(harness.prompts).toEqual([{ sessionID: 'ses_child', text: 'Review the parser.' }]);
    expect(harness.synthetics).toEqual([]);
  });

  test('an explicit model overrides the inherited one', async () => {
    const harness = makeHarness();
    await launch(harness, { model: 'perf/wait-for-stop' });
    expect(harness.createdInputs[0]?.model).toEqual({ providerID: 'perf', id: 'wait-for-stop' });
  });

  test('delivers a completed background report to the parent when the child settles', async () => {
    const harness = makeHarness();
    await launch(harness);
    harness.setChildEntries([
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Review the parser.' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'The parser is fine.' }] } },
    ]);

    const child = harness.records.get('ses_child');
    expect(child).toBeTruthy();
    if (child) await deliverSubagentReport(harness.sessions, child, 'succeeded');

    expect(harness.synthetics).toHaveLength(1);
    expect(harness.synthetics[0]?.sessionID).toBe('ses_parent');
    expect(harness.synthetics[0]?.options).toEqual({ awaitTurn: false });
    expect(harness.synthetics[0]?.body.description).toBe('Review the parser');
    expect(harness.synthetics[0]?.body.metadata).toEqual({
      source: 'subagent',
      childID: 'ses_child',
      agent: 'general',
      state: 'completed',
    });
    expect(harness.synthetics[0]?.body.text).toBe(
      '<background-result kind="subagent" sessionID="ses_child" state="completed" description="Review the parser">\nThe parser is fine.\n</background-result>',
    );
  });

  test('reports a child created through the session API, not only tool launches', async () => {
    const harness = makeHarness();
    const child = makeRecord({
      id: 'ses_api_child',
      parentID: 'ses_parent',
      title: 'Notes subagent',
      agent: 'build',
    });
    harness.records.set(child.id, child);
    harness.setChildEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'The notes file is written.' }] } },
    ]);

    await deliverSubagentReport(harness.sessions, child, 'succeeded');

    expect(harness.synthetics).toHaveLength(1);
    expect(harness.synthetics[0]?.sessionID).toBe('ses_parent');
    expect(harness.synthetics[0]?.body.description).toBe('Notes subagent');
    expect(harness.synthetics[0]?.body.metadata).toEqual({
      source: 'subagent',
      childID: 'ses_api_child',
      agent: 'build',
      state: 'completed',
    });
    expect(String(harness.synthetics[0]?.body.text)).toContain('The notes file is written.');
  });

  test('a parentless session reports nowhere', async () => {
    const harness = makeHarness();
    await deliverSubagentReport(harness.sessions, harness.parent, 'succeeded');
    expect(harness.synthetics).toEqual([]);
  });

  test('reports cancellation when the child is interrupted', async () => {
    const harness = makeHarness();
    await launch(harness);

    const child = harness.records.get('ses_child');
    expect(child).toBeTruthy();
    if (child) await deliverSubagentReport(harness.sessions, child, 'interrupted');

    expect(harness.synthetics).toHaveLength(1);
    expect(harness.synthetics[0]?.body.metadata).toMatchObject({ source: 'subagent', state: 'cancelled' });
    expect(String(harness.synthetics[0]?.body.text)).toContain('state="cancelled"');
    expect(String(harness.synthetics[0]?.body.text)).toContain('The subagent was cancelled.');
  });

  test('reports the provider error when the child fails', async () => {
    const harness = makeHarness();
    await launch(harness);

    const child = harness.records.get('ses_child');
    expect(child).toBeTruthy();
    if (child) await deliverSubagentReport(harness.sessions, child, 'failed', 'provider down');

    expect(harness.synthetics).toHaveLength(1);
    expect(harness.synthetics[0]?.body.metadata).toMatchObject({ source: 'subagent', state: 'error' });
    expect(String(harness.synthetics[0]?.body.text)).toContain('provider down');
  });

  test('tool definition returns running metadata so the row tracks the child', async () => {
    const harness = makeHarness();
    const tool = createSubagentToolDefinition('ses_parent', '/tmp/project', harness.runner);
    const updates: unknown[] = [];
    const result = await tool.execute(
      'call_1',
      { agent: 'general', description: 'Review the parser', prompt: 'Review the parser.' },
      undefined,
      (update) => { updates.push(update); },
      /* SAFETY: the subagent tool never reads the extension context. */
      undefined as never,
    );
    expect(result.details).toEqual({ status: 'running', sessionID: 'ses_child' });
    expect(updates).toEqual([{
      content: [{ type: 'text', text: 'Subagent started.' }],
      details: { status: 'running', sessionID: 'ses_child' },
    }]);
  });
});
