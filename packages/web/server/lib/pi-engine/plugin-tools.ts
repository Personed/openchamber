import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { OPENCHAMBER_TOOL_FILES_KEY, toJsonObject, toJsonValue } from './contracts.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export interface PluginToolContext {
  sessionID: string;
  directory: string;
  id: string;
  messageID?: string | undefined;
  agent?: string | undefined;
  signal?: AbortSignal | undefined;
  progress: (metadata: JsonObject) => void;
}

export type PluginToolResult =
  | string
  | Array<Record<string, JsonObject[string]>>
  | {
      content?: string | Array<Record<string, JsonObject[string]>> | undefined;
      output?: JsonObject[string];
      metadata?: JsonObject | undefined;
      title?: string | undefined;
    };

export interface PluginToolDefinition {
  name: string;
  description: string;
  input?: JsonObject | undefined;
  args?: JsonObject | undefined;
  options?: JsonObject | undefined;
  execute: (input: JsonObject, context: PluginToolContext) => Promise<PluginToolResult> | PluginToolResult;
}

type PluginToolExecute = PluginToolDefinition['execute'];

const isPluginToolExecute = (value: PluginToolExecute | undefined): value is PluginToolExecute =>
  typeof value === 'function';

export interface PluginToolEditor {
  add: (definition: PluginToolDefinition) => void;
  remove: (name: string) => void;
  get: (name: string) => PluginToolDefinition | undefined;
  update: (name: string, update: (definition: PluginToolDefinition) => void) => void;
}

export interface PluginToolRegistry {
  editor: PluginToolEditor;
  definitions: Map<string, PluginToolDefinition>;
  removed: Set<string>;
}

export const createPluginToolRegistry = (): PluginToolRegistry => {
  const definitions = new Map<string, PluginToolDefinition>();
  const removed = new Set<string>();
  return {
    definitions,
    removed,
    editor: {
      add: (definition) => {
        if (!isRecord(definition) || !asNonEmptyString(definition.name)) return;
        if (!isPluginToolExecute(definition.execute)) return;
        definitions.set(definition.name, definition);
        removed.delete(definition.name);
      },
      remove: (name) => {
        definitions.delete(name);
        removed.add(name);
      },
      get: (name) => definitions.get(name),
      update: (name, update) => {
        const definition = definitions.get(name);
        if (definition) update(definition);
      },
    },
  };
};

const parametersFor = (definition: PluginToolDefinition): JsonObject => {
  const input = definition.input;
  if (isRecord(input) && input.type === 'object') return toJsonObject(input);
  if (isRecord(definition.args)) {
    const properties: JsonObject = {};
    for (const key of Object.keys(definition.args)) properties[key] = {};
    return { type: 'object', properties, additionalProperties: true };
  }
  return { type: 'object', properties: {}, additionalProperties: true };
};

type PiToolContent = Array<
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
>;

interface ConvertedPluginToolResult {
  content: PiToolContent;
  details: JsonObject;
}

const convertResult = <Result>(result: Result): ConvertedPluginToolResult => {
  if (isString(result)) return { content: [{ type: 'text', text: result }], details: {} };
  if (Array.isArray(result)) return convertResult({ content: result });
  if (!isRecord(result)) {
    return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }], details: {} };
  }
  const details: JsonObject = isRecord(result.metadata) ? toJsonObject(result.metadata) : {};
  if (isString(result.title)) details.title = result.title;
  if (result.output !== undefined && !isString(result.content)) {
    details.output = toJsonValue(result.output);
  }
  const rawContent = result.content ?? result.output ?? '';
  if (isString(rawContent)) return { content: [{ type: 'text', text: rawContent }], details };
  const content: PiToolContent = [];
  const files: JsonObject[] = [];
  if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      if (!isRecord(part)) continue;
      if (part.type === 'text' && isString(part.text)) {
        content.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && isString(part.data)) {
        content.push({ type: 'image', data: part.data, mimeType: asNonEmptyString(part.mimeType) ?? 'image/png' });
      } else if (part.type === 'file') {
        const uri = asNonEmptyString(part.uri)
          ?? (isString(part.data) ? `data:${asNonEmptyString(part.mime) ?? 'application/octet-stream'};base64,${part.data}` : null);
        if (!uri) continue;
        const file: JsonObject = { type: 'file', uri };
        if (isString(part.name)) file.name = part.name;
        if (isString(part.mime)) file.mime = part.mime;
        files.push(file);
      }
    }
  }
  if (files.length > 0) details[OPENCHAMBER_TOOL_FILES_KEY] = toJsonValue(files);
  if (content.length === 0) content.push({ type: 'text', text: '' });
  return { content, details };
};

export const pluginToolsToCustomTools = (
  registry: PluginToolRegistry,
  sessionID: string,
  directory: string,
): CustomToolEntry[] => [...registry.definitions.values()].map((definition) => ({
  name: definition.name,
  label: definition.name,
  description: definition.description || definition.name,
  /* SAFETY: parametersFor returns a JSON schema object, as Pi tool parameters require. */
  parameters: parametersFor(definition) as never,
  execute: async (toolCallId, params, signal, onUpdate) => {
    const result = await definition.execute(toJsonObject(params), {
      sessionID,
      directory,
      id: toolCallId,
      signal,
      progress: (metadata) => onUpdate?.({ content: [{ type: 'text', text: '' }], details: metadata }),
    });
    return convertResult(result);
  },
}));

export const registerReturnedPluginTools = <Returned>(
  registry: PluginToolRegistry,
  returned: Returned,
): void => {
  if (!isRecord(returned) || !isRecord(returned.tool)) return;
  for (const [name, raw] of Object.entries(returned.tool)) {
    if (!isRecord(raw)) continue;
    /* SAFETY: a returned definition is read field by field below. */
    const candidate = raw as Partial<PluginToolDefinition>;
    if (!isPluginToolExecute(candidate.execute)) continue;
    registry.editor.add({
      name: asNonEmptyString(candidate.name) ?? name,
      description: asNonEmptyString(candidate.description) ?? name,
      input: isRecord(candidate.input) ? toJsonObject(candidate.input) : undefined,
      args: isRecord(candidate.args) ? toJsonObject(candidate.args) : undefined,
      execute: candidate.execute,
    });
  }
};
