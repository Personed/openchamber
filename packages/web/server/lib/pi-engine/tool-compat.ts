import fs from 'node:fs';
import path from 'node:path';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  type CreateAgentSessionOptions,
} from '@earendil-works/pi-coding-agent';
import { createRipgrepResolver } from '../fs/ripgrep.js';
import type { JsonObject } from '../shared/json-values.js';
import { isBoolean, isRecord, isString } from '../shared/object-guards.js';
import { createPatchToolDefinition } from './patch-tool.js';
import type { ShellJobsRuntime } from './shell-jobs.js';
import { createSubagentToolDefinition, type SubagentToolRunner } from './subagent-tool.js';
import { createLspToolDefinition } from './lsp-tool.js';
import { createTodoWriteToolDefinition } from './todowrite-tool.js';
import { createWebFetchToolDefinition } from './webfetch-tool.js';
import { createWebSearchToolDefinition } from './websearch-tool.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

const buildCompatEditTool = (cwd: string): CustomToolEntry => {
  const baseEdit = createEditToolDefinition(cwd);
  const baseSchema = isRecord(baseEdit.parameters) ? baseEdit.parameters : {};
  const baseProps = isRecord(baseSchema.properties) ? baseSchema.properties : {};
  const compatParameters = {
    ...baseSchema,
    required: ['path'],
    properties: {
      ...baseProps,
      oldString: { type: 'string', description: 'Exact text to replace (single-edit alias).' },
      newString: { type: 'string', description: 'Replacement text (single-edit alias).' },
      oldText: { type: 'string', description: 'Exact text to replace (single-edit alias).' },
      newText: { type: 'string', description: 'Replacement text (single-edit alias).' },
    },
  };

  return {
    name: baseEdit.name,
    label: baseEdit.label,
    description: baseEdit.description,
    /* SAFETY: compatParameters extends baseEdit.parameters JSON schema with optional legacy string aliases. */
    parameters: compatParameters as typeof baseEdit.parameters,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      if (isRecord(params) && !Array.isArray(params.edits) && isString(params.path)) {
        const oldVal = isString(params.oldString)
          ? params.oldString
          : (isString(params.oldText) ? params.oldText : undefined);
        const newVal = isString(params.newString)
          ? params.newString
          : (isString(params.newText) ? params.newText : undefined);
        if (oldVal !== undefined && newVal !== undefined) {
          try {
            return await baseEdit.execute(
              toolCallId,
              { path: params.path, edits: [{ oldText: oldVal, newText: newVal }] },
              signal,
              onUpdate,
              ctx,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/^Could not find (?:the exact text|edits\[\d+\]) in /.test(message)) {
              throw new Error(
                `Could not find oldString in ${params.path}. It must match exactly, including whitespace and indentation.`,
              );
            }
            if (/^Found \d+ occurrences of (?:the text|edits\[\d+\]) in /.test(message)) {
              const occurrences = /^Found (\d+) occurrences/.exec(message)?.[1];
              throw new Error(
                `Found multiple matches for oldString in ${params.path} (${occurrences} occurrences). Provide more surrounding context to make the match unique.`,
              );
            }
            throw error;
          }
        }
      }
      return baseEdit.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
};

const shellParameters = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'Shell command to execute' },
    background: { type: 'boolean', description: 'Run command in background' },
  },
  required: ['command'],
};

const buildCompatShellTool = (
  cwd: string,
  sessionID: string,
  directory: string,
  shellJobs: ShellJobsRuntime,
): CustomToolEntry => ({
  name: 'shell',
  label: 'Shell',
  description: 'Execute a shell command in the workspace.',
  /* SAFETY: Type.Object produces a TypeBox schema compatible with CustomToolEntry parameters. */
  parameters: shellParameters as never,
  execute: async (toolCallId, params, signal, onUpdate) => {
    const raw = isRecord(params) ? params : {};
    const command = isString(raw.command) ? raw.command : '';
    const background = isBoolean(raw.background) ? raw.background : false;
    const outcome = await shellJobs.runToolShell({
      command,
      cwd,
      directory,
      sessionID,
      callID: toolCallId,
      background,
      signal,
      onStart: (shellID) => {
        onUpdate?.({
          content: [{ type: 'text', text: '' }],
          details: { shellID },
        });
      },
    });
    const details: JsonObject = {
      shellID: outcome.shellID,
      background: outcome.backgrounded,
    };
    if (outcome.backgrounded) details.status = 'running';
    if (outcome.exitCode !== null) details.exit = outcome.exitCode;
    return {
      content: [{ type: 'text', text: outcome.backgrounded ? 'Running in background.' : outcome.output }],
      details,
    };
  },
});

const ripgrepResolver = createRipgrepResolver({ fs, path });

const ensureRipgrepOnPath = async (): Promise<void> => {
  const binary = await ripgrepResolver.resolveRipgrepBinary();
  if (!binary) return;
  const directory = path.dirname(binary);
  const entries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (!entries.includes(directory)) {
    process.env.PATH = [directory, ...entries].join(path.delimiter);
  }
};

const buildCompatGrepTool = (cwd: string): CustomToolEntry => {
  const baseGrep = createGrepToolDefinition(cwd);
  return {
    name: baseGrep.name,
    label: baseGrep.label,
    description: baseGrep.description,
    parameters: baseGrep.parameters,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      await ensureRipgrepOnPath();
      /* SAFETY: params is validated by Pi's tool runner against baseGrep.parameters before execute is called. */
      const result = await baseGrep.execute(toolCallId, params as never, signal, onUpdate, ctx);
      const text = result.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n');
      const matches = text === 'No matches found'
        ? 0
        : text.split('\n').filter((line) => /^.+?:\d+:/.test(line)).length;
      const header = matches === 1 ? 'Found 1 match' : `Found ${matches} matches`;
      const content = matches === 0
        ? result.content
        : result.content.map((part, index) => (
          index === 0 && part.type === 'text' ? { ...part, text: `${header}\n${part.text}` } : part
        ));
      return { ...result, content, details: { ...result.details, matches } };
    },
  };
};

const aliasHeadlessTool = (
  name: string,
  base: ReturnType<typeof createBashToolDefinition> | ReturnType<typeof createFindToolDefinition>,
): CustomToolEntry => ({
  name,
  label: base.label,
  description: base.description,
  parameters: base.parameters,
  execute: (toolCallId, params, signal, onUpdate, ctx) =>
    /* SAFETY: params is validated by Pi's tool runner against base.parameters before execute is called. */
    base.execute(toolCallId, params as never, signal, onUpdate, ctx),
});

export interface PiCompatToolsOptions {
  cwd: string;
  sessionID?: string | undefined;
  directory?: string | undefined;
  shellJobs?: ShellJobsRuntime | undefined;
  subagentRunner?: SubagentToolRunner | undefined;
  authPath?: string | undefined;
}

export const createPiCompatTools = (
  input: string | PiCompatToolsOptions,
): NonNullable<CreateAgentSessionOptions['customTools']> => {
  const opts: PiCompatToolsOptions = isString(input) ? { cwd: input } : input;
  const tools: NonNullable<CreateAgentSessionOptions['customTools']> = [
    buildCompatEditTool(opts.cwd),
    opts.shellJobs && opts.sessionID
      ? buildCompatShellTool(opts.cwd, opts.sessionID, opts.directory ?? opts.cwd, opts.shellJobs)
      : aliasHeadlessTool('shell', createBashToolDefinition(opts.cwd)),
    aliasHeadlessTool('glob', createFindToolDefinition(opts.cwd)),
    buildCompatGrepTool(opts.cwd),
    createPatchToolDefinition(opts.cwd),
    createWebFetchToolDefinition(),
    createWebSearchToolDefinition({
      directory: opts.directory ?? opts.cwd,
      authPath: opts.authPath,
    }),
    createLspToolDefinition({ directory: opts.directory ?? opts.cwd }),
  ];
  if (opts.sessionID) tools.push(createTodoWriteToolDefinition(opts.sessionID));
  if (opts.subagentRunner && opts.sessionID) {
    tools.push(createSubagentToolDefinition(opts.sessionID, opts.directory ?? opts.cwd, opts.subagentRunner));
  }
  return tools;
};

export const buildSessionCustomTools = (
  options: PiCompatToolsOptions,
  plugins: { tools: NonNullable<CreateAgentSessionOptions['customTools']>; removedTools: string[] },
): NonNullable<CreateAgentSessionOptions['customTools']> => [
  ...createPiCompatTools(options).filter((tool) => !plugins.removedTools.includes(tool.name)
    && !plugins.tools.some((pluginTool) => pluginTool.name === tool.name)),
  ...plugins.tools,
];
