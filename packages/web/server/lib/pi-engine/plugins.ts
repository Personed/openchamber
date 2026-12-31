import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { CreateAgentSessionOptions, ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { OPENCHAMBER_TOOL_FILES_KEY, toJsonObject, toJsonValue } from './contracts.js';
import { captureProviderErrorBody, mapPiToolNameToWire, toolFilesFromDetails } from './events.js';
import { discoverPlugins, resolvePluginOptions, type PluginDiscoveryOptions } from './plugin-discovery.js';
import {
  createPluginToolRegistry,
  pluginToolsToCustomTools,
  registerReturnedPluginTools,
  type PluginToolDefinition,
  type PluginToolEditor,
} from './plugin-tools.js';

export { discoverOpenCodePluginEntries } from './plugin-discovery.js';

interface PluginContentPart {
  type: string;
  text?: string | undefined;
  name?: string | undefined;
  mime?: string | undefined;
  uri?: string | undefined;
  data?: string | undefined;
  mimeType?: string | undefined;
  id?: string | undefined;
  arguments?: JsonObject | undefined;
}

interface PluginToolAfterEvent {
  tool: string;
  status: string;
  input: JsonObject;
  sessionID: string;
  callID: string;
  result: { content: PluginContentPart[] };
}

interface PluginContextPart {
  type: string;
  text?: string;
  name?: string;
  callID?: string | undefined;
  input?: JsonObject | undefined;
  result?: { type: string; value?: string | PluginContentPart[] | undefined } | undefined;
}

interface PluginContextMessage {
  role: string;
  content: PluginContextPart[];
}

interface PluginContextEvent {
  sessionID: string;
  messages: PluginContextMessage[];
}

interface PluginHttpEvent {
  kind: string;
  sessionID: string;
  providerID?: string;
  response: Response;
}

interface PluginHttpRequestEvent {
  kind: string;
  sessionID: string;
  providerID?: string;
  request: Request;
}

interface PluginToolBeforeEvent {
  tool: string;
  input: JsonObject;
  sessionID: string;
  callID: string;
}

interface PluginPromptEvent {
  sessionID: string;
  text: string;
  delivery?: string;
}

type ToolAfterHandler = (event: PluginToolAfterEvent) => Promise<void> | void;
type ToolBeforeHandler = (event: PluginToolBeforeEvent) => Promise<void> | void;
type ContextHandler = (event: PluginContextEvent) => Promise<void> | void;
type HttpHandler = (event: PluginHttpEvent) => Promise<void> | void;
type HttpRequestHandler = (event: PluginHttpRequestEvent) => Promise<void> | void;
type PromptHandler = (event: PluginPromptEvent) => Promise<void> | void;

interface PluginSyntheticInput {
  sessionID?: string;
  id?: string;
  text?: string;
  description?: string;
  metadata?: JsonObject;
  resume?: boolean;
  delivery?: string;
}

interface PluginContext {
  directory: string;
  location: { directory: string };
  sessionID: string;
  options: JsonObject;
  tool: {
    hook: {
      (name: 'execute.before', handler: ToolBeforeHandler): () => void;
      (name: 'execute.after', handler: ToolAfterHandler): () => void;
    };
    transform: (transform: (tools: PluginToolEditor) => Promise<void> | void) => Promise<{ dispose: () => void }>;
    reload: () => Promise<void>;
  };
  session: {
    hook: {
      (name: 'context' | 'compaction' | 'generate', handler: ContextHandler): () => void;
      (name: 'prompt', handler: PromptHandler): () => void;
      (name: 'http.response', handler: HttpHandler, options?: { providerID?: string }): () => void;
      (name: 'http.request', handler: HttpRequestHandler, options?: { providerID?: string }): () => void;
    };
    get: (input: { sessionID?: string }) => Promise<{ location: { directory: string } }>;
    move: (input: { sessionID?: string; directory?: string }) => Promise<void>;
    synthetic: (input: PluginSyntheticInput) => Promise<JsonObject>;
  };
}

type ReturnedHookLike = (input: JsonObject, output: JsonObject) => Promise<void> | void;
type PluginSetupReturn = void | {
  tool?: Record<string, Partial<PluginToolDefinition>> | undefined;
  'tool.execute.before'?: ReturnedHookLike | undefined;
  'tool.execute.after'?: ReturnedHookLike | undefined;
};
type PluginSetup = (ctx: PluginContext, options: JsonObject) => Promise<PluginSetupReturn> | PluginSetupReturn;

interface HttpHook {
  handler: HttpHandler;
  providerID?: string | undefined;
}

interface HttpRequestHook {
  handler: HttpRequestHandler;
  providerID?: string | undefined;
}

export interface OpenCodePluginCallbacks {
  getSession: (sessionID: string) => { location: { directory: string } } | undefined;
  moveSession: (sessionID: string, directory: string) => Promise<void> | void;
  synthetic: (sessionID: string, body: JsonObject) => Promise<JsonObject>;
  getProviderID: (sessionID: string) => string | undefined;
}

export interface LoadedOpenCodePlugins {
  factory: ExtensionFactory;
  count: number;
  tools: NonNullable<CreateAgentSessionOptions['customTools']>;
  removedTools: string[];
  failures: Array<{ plugin: string; error: string }>;
  dispose: () => void;
}

interface PluginHooks {
  toolBefore: ToolBeforeHandler[];
  toolAfter: ToolAfterHandler[];
  context: ContextHandler[];
  prompt: PromptHandler[];
  httpResponse: HttpHook[];
  httpRequest: HttpRequestHook[];
}

interface PluginModule {
  default?: unknown;
  setup?: unknown;
  server?: unknown;
  plugin?: unknown;
}

const importPluginModule = async (entry: string): Promise<PluginModule> => {
  const stat = fs.statSync(entry);
  const url = pathToFileURL(entry);
  url.searchParams.set('mtime', String(Math.floor(stat.mtimeMs)));
  url.searchParams.set('size', String(stat.size));
  const loaded: unknown = await import(url.href);
  if (!isRecord(loaded)) return {};
  return {
    default: loaded.default,
    setup: loaded.setup,
    server: loaded.server,
    plugin: loaded.plugin,
  };
};

const isPluginSetup = (value: unknown): value is PluginSetup => typeof value === 'function';

const pluginSetupFunction = (loaded: PluginModule): PluginSetup | null => {
  const candidate = loaded.default ?? loaded.setup ?? loaded.server ?? loaded.plugin;
  if (isPluginSetup(candidate)) return candidate;
  if (isRecord(candidate) && isPluginSetup(candidate.setup)) {
    const setup = candidate.setup;
    return (ctx, options) => setup.call(candidate, ctx, options);
  }
  return null;
};

interface HttpRegistryEntry {
  hooks: HttpHook[];
  requestHooks: HttpRequestHook[];
  getProviderID: (sessionID: string) => string | undefined;
}

const httpRegistry = new Map<string, HttpRegistryEntry>();
let originalFetch: typeof fetch | null = null;
let installedFetch: typeof fetch | null = null;

const installHttpResponseHook = (): void => {
  if (installedFetch && globalThis.fetch === installedFetch) return;
  originalFetch = globalThis.fetch;
  const baseFetch = originalFetch;
  installedFetch = async (input, init) => {
    let sessionID: string | null = null;
    try {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      sessionID = headers.get('x-opencode-session-id');
    } catch {
      sessionID = null;
    }
    const entry = sessionID ? httpRegistry.get(sessionID) : undefined;
    if (!sessionID || !entry) {
      return baseFetch(input, init);
    }
    const providerID = entry.getProviderID(sessionID);
    let hookedRequest: Request | null = null;
    if (entry.requestHooks.length > 0) {
      const requestEvent: PluginHttpRequestEvent = {
        kind: 'primary',
        sessionID,
        /* SAFETY: init is the fetch init this wrapper received. */
        request: new Request(input, init as RequestInit),
      };
      if (providerID) requestEvent.providerID = providerID;
      for (const hook of entry.requestHooks) {
        if (hook.providerID && providerID && hook.providerID !== providerID) continue;
        try {
          await hook.handler(requestEvent);
        } catch (error) {
          console.warn('[pi-engine] OpenCode plugin http.request hook failed:', error);
        }
      }
      hookedRequest = requestEvent.request;
    }
    const response = hookedRequest
      ? await baseFetch(hookedRequest)
      : await baseFetch(input, init);
    const event: PluginHttpEvent = {
      kind: 'primary',
      sessionID,
      response,
    };
    if (providerID) event.providerID = providerID;
    for (const hook of entry.hooks) {
      if (hook.providerID && providerID && hook.providerID !== providerID) continue;
      try {
        await hook.handler(event);
      } catch (error) {
        console.warn('[pi-engine] OpenCode plugin http.response hook failed:', error);
      }
    }
    if (event.response.status >= 400) {
      try {
        captureProviderErrorBody(sessionID, event.response.status, await event.response.clone().text());
      } catch {
        void 0;
      }
    }
    return event.response;
  };
  globalThis.fetch = installedFetch;
};

const uninstallHttpResponseHookIfIdle = (): void => {
  if (httpRegistry.size > 0) return;
  if (installedFetch && originalFetch && globalThis.fetch === installedFetch) {
    globalThis.fetch = originalFetch;
  }
  installedFetch = null;
  originalFetch = null;
};

const textFromContent = (
  content: string | ReadonlyArray<PluginContentPart> | undefined,
): string => {
  if (isString(content)) return content;
  if (!content) return '';
  return content
    .filter((part) => part.type === 'text' && isString(part.text))
    .map((part) => part.text ?? '')
    .join('\n');
};

const contentPartsFromMessage = (
  content: string | ReadonlyArray<PluginContentPart> | undefined,
): PluginContentPart[] => {
  if (isString(content)) return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts: PluginContentPart[] = [];
  for (const part of content) {
    if (!isRecord(part) || !isString(part.type)) continue;
    const converted: PluginContentPart = { type: part.type };
    if (isString(part.text)) converted.text = part.text;
    if (isString(part.name)) converted.name = part.name;
    if (isString(part.mime)) converted.mime = part.mime;
    if (isString(part.uri)) converted.uri = part.uri;
    if (isString(part.data)) converted.data = part.data;
    if (isString(part.mimeType)) converted.mimeType = part.mimeType;
    if (isString(part.id)) converted.id = part.id;
    if (isRecord(part.arguments)) converted.arguments = toJsonObject(part.arguments);
    parts.push(converted);
  }
  return parts;
};

interface ContextMessageRecord {
  role: string;
  content?: string | ReadonlyArray<PluginContentPart> | undefined;
  toolName?: string | undefined;
  toolCallId?: string | undefined;
  details?: JsonObject | undefined;
}

const toContextMessageRecord = <Message extends { role: string }>(
  message: Message,
): ContextMessageRecord => {
  /* SAFETY: Pi context messages carry the optional fields read here by role. */
  const record = message as Message & Partial<ContextMessageRecord>;
  return {
    role: record.role,
    content: record.content,
    toolName: record.toolName,
    toolCallId: record.toolCallId,
    details: isRecord(record.details) ? toJsonObject(record.details) : undefined,
  };
};

const buildContextView = (
  messages: ReadonlyArray<ContextMessageRecord>,
): PluginContextMessage[] => messages.map((message) => {
  if (message.role === 'toolResult') {
    const files = toolFilesFromDetails(message.details).map((file): PluginContentPart => ({
      type: 'file',
      name: isString(file.name) ? file.name : undefined,
      mime: isString(file.mime) ? file.mime : undefined,
      uri: isString(file.uri) ? file.uri : undefined,
    }));
    const rawContent = message.content;
    const text = textFromContent(contentPartsFromMessage(isString(rawContent) || Array.isArray(rawContent) ? rawContent : undefined));
    const result = files.length > 0
      ? {
          type: 'content',
          value: [
            ...(text ? [{ type: 'text', text }] : []),
            ...files,
          ],
        }
      : { type: 'text', value: text };
    return {
      role: 'tool',
      content: [{
        type: 'tool-result',
        name: mapPiToolNameToWire(isString(message.toolName) ? message.toolName : 'tool'),
        callID: isString(message.toolCallId) ? message.toolCallId : undefined,
        result,
      }],
    };
  }
  if (message.role === 'assistant') {
    const content: PluginContextPart[] = [];
    for (const part of contentPartsFromMessage(message.content)) {
      if (part.type === 'text' && part.text) {
        content.push({ type: 'text', text: part.text });
      } else if (part.type === 'toolCall') {
        content.push({
          type: 'tool-call',
          name: mapPiToolNameToWire(part.name ?? 'tool'),
          callID: part.id,
          input: part.arguments ?? {},
        });
      }
    }
    return { role: 'assistant', content };
  }
  const role = message.role === 'custom' ? 'synthetic' : (isString(message.role) ? message.role : 'user');
  const rawContent = message.content;
  const text = textFromContent(contentPartsFromMessage(isString(rawContent) || Array.isArray(rawContent) ? rawContent : undefined));
  return { role, content: text ? [{ type: 'text', text }] : [] };
});

type PluginToolResultContent = Array<
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
>;

interface PluginToolFile {
  type: string;
  uri: string;
  name?: string;
  mime?: string;
}

const createPluginExtensionFactory = (
  sessionID: string,
  hooks: PluginHooks,
): ExtensionFactory => (api: ExtensionAPI) => {
  if (hooks.toolAfter.length > 0) {
    api.on('tool_result', async (event) => {
      const initialContent: PluginContentPart[] = event.content.map((part) => (
        part.type === 'text'
          ? { type: 'text', text: part.text }
          : {
              type: 'file',
              mime: part.mimeType,
              uri: `data:${part.mimeType};base64,${part.data}`,
            }
      ));
      const eventDetails = isRecord(event.details) ? toJsonObject(event.details) : undefined;
      for (const file of toolFilesFromDetails(eventDetails)) {
        initialContent.push({
          type: 'file',
          name: isString(file.name) ? file.name : undefined,
          mime: isString(file.mime) ? file.mime : undefined,
          uri: isString(file.uri) ? file.uri : undefined,
        });
      }
      const pluginEvent: PluginToolAfterEvent = {
        tool: mapPiToolNameToWire(event.toolName),
        status: event.isError ? 'error' : 'completed',
        input: toJsonObject(event.input),
        sessionID,
        callID: event.toolCallId,
        result: { content: initialContent },
      };
      for (const handler of hooks.toolAfter) {
        try {
          await handler(pluginEvent);
        } catch (error) {
          console.warn('[pi-engine] OpenCode plugin execute.after hook failed:', error);
        }
      }
      const content: PluginToolResultContent = [];
      const files: PluginToolFile[] = [];
      for (const part of pluginEvent.result.content) {
        if (part.type === 'text' && isString(part.text)) {
          content.push({ type: 'text', text: part.text });
        } else if (part.type === 'image' && isString(part.data)) {
          content.push({
            type: 'image',
            data: part.data,
            mimeType: part.mimeType ?? 'image/png',
          });
        } else if (part.type === 'file') {
          const uri = asNonEmptyString(part.uri)
            ?? (isString(part.data)
              ? `data:${part.mime ?? 'application/octet-stream'};base64,${part.data}`
              : null);
          if (!uri) continue;
          const file: PluginToolFile = { type: 'file', uri };
          if (part.name) file.name = part.name;
          if (part.mime) file.mime = part.mime;
          files.push(file);
        }
      }
      const details: JsonObject = eventDetails ? { ...eventDetails } : {};
      if (files.length > 0) details[OPENCHAMBER_TOOL_FILES_KEY] = toJsonValue(files);
      else delete details[OPENCHAMBER_TOOL_FILES_KEY];
      const changed = {
        content,
        details,
        isError: pluginEvent.status === 'error'
          ? true
          : (pluginEvent.status === 'completed' ? false : event.isError),
      };
      return event.structuredContent === undefined
        ? changed
        : { ...changed, structuredContent: event.structuredContent };
    });
  }

  if (hooks.toolBefore.length > 0) {
    api.on('tool_call', async (event) => {
      const pluginEvent: PluginToolBeforeEvent = {
        tool: mapPiToolNameToWire(event.toolName),
        input: toJsonObject(event.input),
        sessionID,
        callID: event.toolCallId,
      };
      for (const handler of hooks.toolBefore) {
        try {
          await handler(pluginEvent);
        } catch (error) {
          return {
            block: true,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
      /* SAFETY: Pi tool inputs are mutable records; plugin input replaces them in place. */
      const target = event.input as Record<string, JsonObject[string]>;
      for (const key of Object.keys(target)) {
        if (!(key in pluginEvent.input)) delete target[key];
      }
      Object.assign(target, pluginEvent.input);
      return undefined;
    });
  }

  if (hooks.prompt.length > 0) {
    api.on('input', async (event) => {
      const pluginEvent: PluginPromptEvent = { sessionID, text: event.text };
      if (event.streamingBehavior) {
        pluginEvent.delivery = event.streamingBehavior === 'followUp' ? 'queue' : 'steer';
      }
      for (const handler of hooks.prompt) {
        try {
          await handler(pluginEvent);
        } catch (error) {
          console.warn('[pi-engine] OpenCode plugin prompt hook failed:', error);
        }
      }
      return pluginEvent.text === event.text
        ? undefined
        : { action: 'transform' as const, text: pluginEvent.text };
    });
  }

  if (hooks.context.length > 0) {
    api.on('context', async (event) => {
      const pluginEvent: PluginContextEvent = {
        sessionID,
        messages: buildContextView(event.messages.map(toContextMessageRecord)),
      };
      for (const handler of hooks.context) {
        try {
          await handler(pluginEvent);
        } catch (error) {
          console.warn('[pi-engine] OpenCode plugin context hook failed:', error);
        }
      }
      let changed = false;
      const messages = event.messages.map((message, index) => {
        if (!isRecord(message) || message.role !== 'toolResult') return message;
        const viewMessage = pluginEvent.messages[index];
        const part = viewMessage?.content.find((candidate) => candidate.type === 'tool-result');
        if (!part?.result) return message;
        let replacement: string | null = null;
        if (part.result.type === 'text' && isString(part.result.value)) {
          replacement = part.result.value;
        } else if (part.result.type === 'content' && Array.isArray(part.result.value)) {
          replacement = part.result.value
            .filter((item) => item.type === 'text' && isString(item.text))
            .map((item) => item.text ?? '')
            .join('\n');
        }
        if (replacement === null || replacement === textFromContent(contentPartsFromMessage(isString(message.content) || Array.isArray(message.content) ? message.content : undefined))) {
          return message;
        }
        changed = true;
        const replacementMessage = {
          ...message,
          content: [{ type: 'text' as const, text: replacement }],
        };
        if (isRecord(message.details)) {
          const details = toJsonObject(message.details);
          delete details[OPENCHAMBER_TOOL_FILES_KEY];
          replacementMessage.details = JSON.parse(JSON.stringify(details));
        }
        return replacementMessage;
      });
      return changed ? { messages } : undefined;
    });
  }
};

export const loadOpenCodePlugins = async (options: {
  directory: string;
  sessionID: string;
  callbacks: OpenCodePluginCallbacks;
  discovery?: PluginDiscoveryOptions | undefined;
}): Promise<LoadedOpenCodePlugins> => {
  const hooks: PluginHooks = {
    toolBefore: [], toolAfter: [], context: [], prompt: [], httpResponse: [], httpRequest: [],
  };
  const registry = createPluginToolRegistry();
  const failures: Array<{ plugin: string; error: string }> = [];
  let loadedCount = 0;

  const sessionHook = (
    name: string,
    handler: ContextHandler | HttpHandler | HttpRequestHandler | PromptHandler,
    hookOptions?: { providerID?: string },
  ): (() => void) => {
    if (name === 'context' || name === 'compaction' || name === 'generate') {
      /* SAFETY: the hook name selects the context handler contract. */
      hooks.context.push(handler as ContextHandler);
    } else if (name === 'prompt') {
      /* SAFETY: the hook name selects the prompt handler contract. */
      hooks.prompt.push(handler as PromptHandler);
    } else if (name === 'http.response') {
      /* SAFETY: the hook name selects the HTTP response handler contract. */
      const hook: HttpHook = { handler: handler as HttpHandler };
      const providerID = hookOptions ? asNonEmptyString(hookOptions.providerID) : null;
      if (providerID) hook.providerID = providerID;
      hooks.httpResponse.push(hook);
    } else if (name === 'http.request') {
      /* SAFETY: the hook name selects the HTTP request handler contract. */
      const hook: HttpRequestHook = { handler: handler as HttpRequestHandler };
      const providerID = hookOptions ? asNonEmptyString(hookOptions.providerID) : null;
      if (providerID) hook.providerID = providerID;
      hooks.httpRequest.push(hook);
    }
    return () => {};
  };

  const createContext = (pluginOptions: JsonObject): PluginContext => ({
    directory: options.directory,
    location: { directory: options.directory },
    sessionID: options.sessionID,
    options: pluginOptions,
    tool: {
      hook: (name, handler) => {
        if (name === 'execute.before') {
          /* SAFETY: the hook name selects the execute.before handler contract. */
          hooks.toolBefore.push(handler as ToolBeforeHandler);
        }
        if (name === 'execute.after') {
          /* SAFETY: the hook name selects the execute.after handler contract. */
          hooks.toolAfter.push(handler as ToolAfterHandler);
        }
        return () => {};
      },
      transform: async (transform) => {
        await transform(registry.editor);
        return { dispose: () => {} };
      },
      reload: async () => {},
    },
    session: {
      hook: sessionHook,
      get: async (input) => {
        const targetID = asNonEmptyString(input.sessionID) ?? options.sessionID;
        const session = options.callbacks.getSession(targetID);
        if (!session) throw new Error(`Session ${targetID} not found`);
        return session;
      },
      move: async (input) => {
        const targetID = asNonEmptyString(input.sessionID) ?? options.sessionID;
        const directory = asNonEmptyString(input.directory);
        if (!directory) throw new Error('directory is required');
        await options.callbacks.moveSession(targetID, directory);
      },
      synthetic: async (input) => {
        const targetID = asNonEmptyString(input.sessionID) ?? options.sessionID;
        const body: JsonObject = {};
        const id = asNonEmptyString(input.id);
        if (id) body.id = id;
        body.text = input.text ?? '';
        const description = asNonEmptyString(input.description);
        if (description) body.description = description;
        if (input.metadata) body.metadata = input.metadata;
        if (input.resume !== undefined) body.resume = input.resume;
        if (input.delivery === 'steer' || input.delivery === 'queue') body.delivery = input.delivery;
        return options.callbacks.synthetic(targetID, body);
      },
    },
  });

  for (const plugin of discoverPlugins(options.directory, options.discovery)) {
    if (!plugin.entryPath) {
      failures.push({ plugin: plugin.key, error: plugin.error ?? 'Plugin entrypoint not found' });
      continue;
    }
    try {
      const pluginOptions = resolvePluginOptions(
        plugin.options,
        plugin.optionsBaseDir,
        options.discovery?.env,
      );
      const loaded = await importPluginModule(plugin.entryPath);
      const setup = pluginSetupFunction(loaded);
      if (!setup) {
        failures.push({ plugin: plugin.key, error: 'Plugin exports no setup function' });
        continue;
      }
      const returned = await setup(createContext(pluginOptions), pluginOptions);
      registerReturnedPluginTools(registry, returned);
      registerReturnedPluginHooks(hooks, returned);
      loadedCount += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ plugin: plugin.key, error: message.slice(0, 500) });
      console.warn(`[pi-engine] Failed to load OpenCode plugin ${plugin.key}:`, message);
    }
  }

  const registryEntry: HttpRegistryEntry = {
    hooks: hooks.httpResponse,
    requestHooks: hooks.httpRequest,
    getProviderID: options.callbacks.getProviderID,
  };
  httpRegistry.set(options.sessionID, registryEntry);
  installHttpResponseHook();

  return {
    factory: createPluginExtensionFactory(options.sessionID, hooks),
    count: loadedCount,
    tools: pluginToolsToCustomTools(registry, options.sessionID, options.directory),
    removedTools: [...registry.removed],
    failures,
    dispose: () => {
      if (httpRegistry.get(options.sessionID) === registryEntry) {
        httpRegistry.delete(options.sessionID);
        uninstallHttpResponseHookIfIdle();
      }
    },
  };
};

type ReturnedHook = (input: JsonObject, output: ReturnedHookOutput) => Promise<void> | void;
interface ReturnedHookOutput {
  args?: JsonObject | undefined;
  title?: string | undefined;
  output?: string | undefined;
  metadata?: JsonObject | undefined;
}

const isReturnedHook = (value: ReturnedHook | undefined): value is ReturnedHook =>
  typeof value === 'function';

const registerReturnedPluginHooks = <Returned>(hooks: PluginHooks, returned: Returned): void => {
  if (!isRecord(returned)) return;
  /* SAFETY: a returned hook is checked with isReturnedHook before it runs. */
  const before = returned['tool.execute.before'] as ReturnedHook | undefined;
  if (isReturnedHook(before)) {
    hooks.toolBefore.push(async (event) => {
      const output = { args: event.input };
      await before(
        { tool: event.tool, sessionID: event.sessionID, callID: event.callID },
        output,
      );
      event.input = toJsonObject(output.args);
    });
  }
  /* SAFETY: a returned hook is checked with isReturnedHook before it runs. */
  const after = returned['tool.execute.after'] as ReturnedHook | undefined;
  if (isReturnedHook(after)) {
    hooks.toolAfter.push(async (event) => {
      const output = {
        title: '',
        output: event.result.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text ?? '')
          .join('\n'),
        metadata: {},
      };
      await after(
        { tool: event.tool, sessionID: event.sessionID, callID: event.callID, args: event.input },
        output,
      );
      event.result.content = [
        { type: 'text', text: output.output ?? '' },
        ...event.result.content.filter((part) => part.type !== 'text'),
      ];
    });
  }
};
