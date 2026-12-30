import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { parseModelSelection } from '../opencode/config-v2.js';
import { toJsonObject, type SessionRecord } from './contracts.js';
import type { PiEventHub } from './events.js';
import type { PiSessionRuntime } from './session-runtime.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export interface SubagentToolRunner {
  runSubagent: (options: {
    parentSessionID: string;
    directory: string;
    agent?: string | undefined;
    description?: string | undefined;
    prompt: string;
    model?: string | undefined;
    signal?: AbortSignal | undefined;
    onSessionCreated: (sessionID: string) => void;
  }) => Promise<{ sessionID: string; output: string; aborted: boolean }>;
}

type SubagentRunState = 'completed' | 'error' | 'cancelled';

const escapeAttribute = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('\n', ' ');

type SubagentSessions = Pick<PiSessionRuntime, 'getRecord' | 'createSession' | 'enqueueOrRunPrompt' | 'enqueueOrRunSynthetic' | 'readSessionEntries'>;

const lastAssistantText = (sessions: SubagentSessions, child: SessionRecord): string => {
  const entries = sessions.readSessionEntries(child);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === 'message' && entry.message.role === 'assistant') {
      return entry.message.content
        .filter((part) => part.type === 'text' && isString(part.text))
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
        .trim();
    }
  }
  return '';
};

export const createSubagentRunner = (
  getSessions: () => SubagentSessions,
  events: PiEventHub,
): SubagentToolRunner => ({
  runSubagent: async (options) => {
    const sessions = getSessions();
    const parent = sessions.getRecord(options.parentSessionID);
    const parsedModel = options.model ? parseModelSelection(options.model) : null;
    const description = options.description ?? 'Subagent';
    const createInput: Parameters<PiSessionRuntime['createSession']>[0] = {
      directory: options.directory,
      parentID: options.parentSessionID,
      title: description,
      agent: options.agent ?? 'general',
    };
    if (parsedModel) {
      createInput.model = parsedModel.variant
        ? { providerID: parsedModel.providerID, id: parsedModel.modelID, variant: parsedModel.variant }
        : { providerID: parsedModel.providerID, id: parsedModel.modelID };
    } else if (parent?.model) {
      createInput.model = { ...parent.model };
    }
    if (parent?.permissions) {
      createInput.permissions = parent.permissions.map((rule) => ({ ...rule }));
    }
    const child = await sessions.createSession(createInput);
    options.onSessionCreated(child.id);

    let settled = false;
    const deliverReport = (state: SubagentRunState, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      const parentRecord = sessions.getRecord(options.parentSessionID);
      if (!parentRecord) return;
      const output = lastAssistantText(sessions, child);
      const body = state === 'completed'
        ? output || '(no output)'
        : state === 'cancelled'
          ? 'The subagent was cancelled.'
          : errorMessage || output || 'The subagent failed.';
      const text = `<background-result kind="subagent" sessionID="${child.id}" state="${state}" description="${escapeAttribute(description)}">\n${body}\n</background-result>`;
      void sessions.enqueueOrRunSynthetic(parentRecord, {
        text,
        description,
        metadata: { source: 'subagent', childID: child.id, agent: child.agent, state },
      }).catch((error) => {
        console.warn('[pi-engine] Failed to deliver subagent report:', error instanceof Error ? error.message : String(error));
      });
    };
    const unsubscribe = events.subscribe((evt) => {
      if (evt.data.sessionID !== child.id) return;
      if (evt.type === 'session.execution.succeeded' || evt.type === 'session.idle') {
        deliverReport('completed');
      } else if (evt.type === 'session.execution.interrupted') {
        deliverReport('cancelled');
      } else if (evt.type === 'session.execution.failed' || evt.type === 'session.error') {
        const error = isRecord(evt.data.error) ? asNonEmptyString(evt.data.error.message) : null;
        deliverReport('error', error ?? undefined);
      }
    });

    try {
      await sessions.enqueueOrRunPrompt(child, { text: options.prompt });
    } catch (error) {
      settled = true;
      unsubscribe();
      throw error;
    }

    return {
      sessionID: child.id,
      output: `Subagent started in the background. Its result will arrive as a background report when it finishes; do not wait for it in this turn.\n\n<task_metadata>\nsession_id: ${child.id}\n</task_metadata>`,
      aborted: false,
    };
  },
});

const subagentParameters = {
  type: 'object',
  properties: {
    agent: { type: 'string', description: 'Subagent name' },
    description: { type: 'string', description: 'Short task summary' },
    prompt: { type: 'string', description: 'Prompt for the subagent' },
    model: { type: 'string', description: 'Optional model override (provider/model)' },
  },
  required: ['prompt'],
};

export const createSubagentToolDefinition = (
  parentSessionID: string,
  directory: string,
  runner: SubagentToolRunner,
): CustomToolEntry => ({
  name: 'subagent',
  label: 'Subagent',
  description: 'Delegate a task to a subagent session. The subagent runs in the background and its result arrives as a background report when it finishes.',
  /* SAFETY: Type.Object produces a TypeBox schema compatible with CustomToolEntry parameters. */
  parameters: subagentParameters as never,
  execute: async (_toolCallId, params, signal, onUpdate) => {
    const raw = isRecord(params) ? toJsonObject(params) : {};
    const prompt = asNonEmptyString(raw.prompt) ?? '';
    const agent = asNonEmptyString(raw.agent) ?? undefined;
    const description = asNonEmptyString(raw.description) ?? undefined;
    const model = asNonEmptyString(raw.model) ?? undefined;

    const result = await runner.runSubagent({
      parentSessionID,
      directory,
      agent,
      description,
      prompt,
      model,
      signal,
      onSessionCreated: (sessionID) => {
        onUpdate?.({
          content: [{ type: 'text', text: 'Subagent started.' }],
          details: { status: 'running', sessionID },
        });
      },
    });

    return {
      content: [{
        type: 'text',
        text: result.output,
      }],
      details: { status: 'running', sessionID: result.sessionID },
    };
  },
});
