import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { parseModelSelection } from '../opencode/config-v2.js';
import { toJsonObject } from './contracts.js';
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

export const createSubagentRunner = (
  getSessions: () => PiSessionRuntime,
  events: PiEventHub,
): SubagentToolRunner => ({
  runSubagent: async (options) => {
    const sessions = getSessions();
    const parsedModel = options.model ? parseModelSelection(options.model) : null;
    const createInput: Parameters<PiSessionRuntime['createSession']>[0] = {
      directory: options.directory,
      parentID: options.parentSessionID,
      title: options.description ?? 'Subagent',
    };
    if (options.agent) createInput.agent = options.agent;
    if (parsedModel) {
      createInput.model = parsedModel.variant
        ? { providerID: parsedModel.providerID, id: parsedModel.modelID, variant: parsedModel.variant }
        : { providerID: parsedModel.providerID, id: parsedModel.modelID };
    }
    const child = await sessions.createSession(createInput);
    options.onSessionCreated(child.id);

    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe = () => {};
      const finish = (aborted: boolean) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        options.signal?.removeEventListener('abort', onAbort);
        const entries = sessions.readSessionEntries(child);
        let output = '';
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const e = entries[i];
          if (e?.type === 'message' && e.message.role === 'assistant') {
            output = e.message.content
              .filter((p) => p.type === 'text' && isString(p.text))
              .map((p) => (p.type === 'text' ? p.text : ''))
              .join('\n');
            break;
          }
        }
        resolve({ sessionID: child.id, output, aborted });
      };
      const onAbort = () => {
        void sessions.interruptSession(child).finally(() => finish(true));
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      unsubscribe = events.subscribe((evt) => {
        if (evt.data.sessionID !== child.id) return;
        if (evt.type === 'session.execution.succeeded' || evt.type === 'session.idle') finish(false);
        else if (evt.type === 'session.execution.failed' || evt.type === 'session.execution.interrupted' || evt.type === 'session.error') finish(true);
      });
      void sessions.enqueueOrRunPrompt(child, { text: options.prompt });
    });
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
  description: 'Delegate a task to a subagent session.',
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
          details: { sessionID },
        });
      },
    });

    return {
      content: [{
        type: 'text',
        text: `${result.output}\n\n<task_metadata>\nsession_id: ${result.sessionID}\n</task_metadata>`,
      }],
      details: { sessionID: result.sessionID },
    };
  },
});
