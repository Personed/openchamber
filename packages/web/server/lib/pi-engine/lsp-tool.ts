import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import { toJsonObject, toJsonValue } from './contracts.js';
import { resolvePluginOptions } from './plugin-discovery.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export const LSP_OPERATIONS = [
  'goToDefinition',
  'findReferences',
  'hover',
  'documentSymbol',
  'workspaceSymbol',
  'goToImplementation',
  'prepareCallHierarchy',
  'incomingCalls',
  'outgoingCalls',
] as const;

export type LspOperation = (typeof LSP_OPERATIONS)[number];

export interface LspServerSpec {
  name: string;
  command: string[];
  extensions: string[];
  env: Record<string, string>;
  initialization: JsonObject;
}

const REQUEST_TIMEOUT_MS = 30_000;
const IDLE_DISPOSE_MS = 60_000;
const MAX_OUTPUT_CHARS = 50_000;

const BUILTIN_SERVERS: LspServerSpec[] = [
  { name: 'typescript', command: ['typescript-language-server', '--stdio'], extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'], env: {}, initialization: {} },
  { name: 'pyright', command: ['pyright-langserver', '--stdio'], extensions: ['.py', '.pyi'], env: {}, initialization: {} },
  { name: 'rust-analyzer', command: ['rust-analyzer'], extensions: ['.rs'], env: {}, initialization: {} },
  { name: 'gopls', command: ['gopls'], extensions: ['.go'], env: {}, initialization: {} },
  { name: 'clangd', command: ['clangd'], extensions: ['.c', '.h', '.cpp', '.hpp', '.cc', '.hh'], env: {}, initialization: {} },
];

interface ConfiguredLspServers {
  servers: LspServerSpec[];
  disabled: boolean;
}

const configuredServers = (directory: string): ConfiguredLspServers => {
  let raw: unknown;
  try {
    const merged = readConfigLayers(directory).mergedConfig;
    raw = isRecord(merged) ? merged.lsp : undefined;
  } catch {
    return { servers: [], disabled: false };
  }
  if (raw === false) return { servers: [], disabled: true };
  if (!isRecord(raw)) return { servers: [], disabled: false };
  const servers: LspServerSpec[] = [];
  for (const [name, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || entry.disabled === true) continue;
    const command = Array.isArray(entry.command)
      ? entry.command.filter((part): part is string => isString(part) && part.length > 0)
      : [];
    if (command.length === 0) continue;
    const extensions = Array.isArray(entry.extensions)
      ? entry.extensions.filter((part): part is string => isString(part)).map((part) => (part.startsWith('.') ? part : `.${part}`))
      : [];
    const env: Record<string, string> = {};
    if (isRecord(entry.env)) {
      for (const [key, value] of Object.entries(entry.env)) {
        if (!isString(value)) continue;
        try {
          const resolved = resolvePluginOptions({ value }, directory).value;
          if (isString(resolved)) env[key] = resolved;
        } catch {
          void 0;
        }
      }
    }
    servers.push({
      name,
      command,
      extensions,
      env,
      initialization: isRecord(entry.initialization) ? toJsonObject(entry.initialization) : {},
    });
  }
  return { servers, disabled: false };
};

export const resolveLspServer = (
  directory: string,
  filePath: string,
  override?: LspServerSpec | undefined,
): LspServerSpec => {
  if (override) return override;
  const { servers, disabled } = configuredServers(directory);
  if (disabled) throw new Error('lsp is disabled in the OpenCode config');
  const extension = path.extname(filePath).toLowerCase();
  const configured = servers.find((server) => server.extensions.length === 0 || server.extensions.includes(extension));
  if (configured) return configured;
  const builtin = BUILTIN_SERVERS.find((server) => server.extensions.includes(extension));
  if (builtin) return builtin;
  throw new Error(
    `No LSP server configured for ${extension || 'this file'}; add one under "lsp" in the OpenCode config `
    + '(the Pi engine does not download language servers)',
  );
};

interface PendingRequest {
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
}

class LspClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly opened = new Set<string>();
  private ready: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private failed: Error | null = null;

  private readonly spec: LspServerSpec;
  private readonly directory: string;

  constructor(spec: LspServerSpec, directory: string) {
    this.spec = spec;
    this.directory = directory;
    const [program, ...args] = spec.command;
    this.child = spawn(program ?? '', args, {
      cwd: directory,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stderr.on('data', () => undefined);
    this.child.on('error', (error) => this.fail(new Error(
      `LSP server ${spec.name} could not start (${spec.command.join(' ')}): ${error.message}`,
    )));
    this.child.on('exit', (code) => {
      if (this.pending.size > 0) this.fail(new Error(`LSP server ${spec.name} exited with code ${code ?? 'unknown'}`));
    });
  }

  private fail(error: Error): void {
    this.failed = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = this.buffer.subarray(0, headerEnd).toString('utf8');
      const length = Number.parseInt(/content-length:\s*(\d+)/i.exec(header)?.[1] ?? '', 10);
      if (!Number.isFinite(length)) {
        this.fail(new Error(`LSP server ${this.spec.name} sent a malformed header`));
        return;
      }
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      this.buffer = this.buffer.subarray(bodyStart + length);
      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }
      if (!isRecord(message)) continue;
      if (isNumber(message.id) && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (isRecord(message.error)) {
          pending?.reject(new Error(`LSP ${this.spec.name}: ${asNonEmptyString(message.error.message) ?? 'request failed'}`));
        } else {
          pending?.resolve(toJsonValue(message.result ?? null));
        }
      } else if (isString(message.method) && message.id !== undefined) {
        this.send({ jsonrpc: '2.0', id: toJsonValue(message.id), result: null });
      }
    }
  }

  private send(payload: JsonObject): void {
    const body = JSON.stringify(payload);
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  private request(method: string, params: JsonObject): Promise<JsonValue> {
    if (this.failed) return Promise.reject(this.failed);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP ${this.spec.name} ${method} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private async ensureReady(): Promise<void> {
    this.ready ??= (async () => {
      await this.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(this.directory).href,
        capabilities: {
          textDocument: {
            definition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ['markdown', 'plaintext'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            implementation: { linkSupport: true },
            callHierarchy: {},
          },
          workspace: { symbol: {} },
        },
        initializationOptions: this.spec.initialization,
      });
      this.notify('initialized', {});
    })();
    await this.ready;
  }

  private openDocument(filePath: string): string {
    const uri = pathToFileURL(filePath).href;
    if (!this.opened.has(uri)) {
      this.opened.add(uri);
      let text = '';
      try {
        text = fs.readFileSync(filePath, 'utf8');
      } catch {
        text = '';
      }
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: path.extname(filePath).slice(1) || 'plaintext', version: 1, text },
      });
    }
    return uri;
  }

  async run(operation: LspOperation, filePath: string, line: number, character: number, query: string): Promise<JsonValue> {
    this.touch();
    await this.ensureReady();
    const uri = this.openDocument(filePath);
    const position = { line: Math.max(0, line - 1), character: Math.max(0, character - 1) };
    const textDocument = { uri };
    switch (operation) {
      case 'goToDefinition':
        return this.request('textDocument/definition', { textDocument, position });
      case 'goToImplementation':
        return this.request('textDocument/implementation', { textDocument, position });
      case 'findReferences':
        return this.request('textDocument/references', { textDocument, position, context: { includeDeclaration: true } });
      case 'hover':
        return this.request('textDocument/hover', { textDocument, position });
      case 'documentSymbol':
        return this.request('textDocument/documentSymbol', { textDocument });
      case 'workspaceSymbol':
        return this.request('workspace/symbol', { query });
      case 'prepareCallHierarchy':
      case 'incomingCalls':
      case 'outgoingCalls': {
        const prepared = await this.request('textDocument/prepareCallHierarchy', { textDocument, position });
        if (operation === 'prepareCallHierarchy') return prepared;
        const items = Array.isArray(prepared) ? prepared.filter(isRecord) : [];
        const results: JsonValue[] = [];
        for (const item of items) {
          results.push(await this.request(
            operation === 'incomingCalls' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls',
            { item: toJsonObject(item) },
          ));
        }
        return results;
      }
      default:
        throw new Error(`Unknown lsp operation: ${operation}`);
    }
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), IDLE_DISPOSE_MS);
    this.idleTimer.unref?.();
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    clients.delete(clientKey(this.spec, this.directory));
    try {
      this.child.kill();
    } catch {
      void 0;
    }
  }
}

const clients = new Map<string, LspClient>();
const clientKey = (spec: LspServerSpec, directory: string): string =>
  `${directory}\0${spec.name}\0${spec.command.join(' ')}`;

export const disposeLspClients = (): void => {
  for (const client of [...clients.values()]) client.dispose();
};

export interface LspToolOptions {
  directory: string;
  server?: LspServerSpec | undefined;
}

export const runLspOperation = async (
  params: JsonObject,
  options: LspToolOptions,
): Promise<{ output: string; details: JsonObject }> => {
  const operation = LSP_OPERATIONS.find((candidate) => candidate === params.operation);
  if (!operation) {
    throw new Error(`lsp operation must be one of: ${LSP_OPERATIONS.join(', ')}`);
  }
  const rawPath = asNonEmptyString(params.filePath ?? params.path ?? params.file);
  if (!rawPath) throw new Error('lsp requires a filePath');
  const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(options.directory, rawPath);
  const line = isNumber(params.line) ? params.line : 1;
  const character = isNumber(params.character) ? params.character : 1;
  const query = asNonEmptyString(params.query) ?? '';
  const spec = resolveLspServer(options.directory, filePath, options.server);
  const key = clientKey(spec, options.directory);
  let client = clients.get(key);
  if (!client) {
    client = new LspClient(spec, options.directory);
    clients.set(key, client);
  }
  const result = await client.run(operation, filePath, line, character, query);
  let output = JSON.stringify(result ?? null, null, 2);
  let truncated = false;
  if (output.length > MAX_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n[lsp output truncated]`;
    truncated = true;
  }
  return {
    output,
    details: { server: spec.name, operation, filePath, truncated },
  };
};

const lspParameters = {
  type: 'object',
  properties: {
    operation: {
      type: 'string',
      enum: [...LSP_OPERATIONS],
      description: 'LSP operation to perform',
    },
    filePath: { type: 'string', description: 'Path to the file (absolute or relative to the workspace)' },
    line: { type: 'number', description: 'Line number (1-based)' },
    character: { type: 'number', description: 'Character offset (1-based)' },
    query: { type: 'string', description: 'Symbol query for workspaceSymbol' },
  },
  required: ['operation', 'filePath'],
};

export const createLspToolDefinition = (options: LspToolOptions): CustomToolEntry => ({
  name: 'lsp',
  label: 'Language Server',
  description:
    'Query the language server for definitions, references, hover, symbols, implementations, and call hierarchy. '
    + 'Positions are 1-based.',
  /* SAFETY: plain JSON schema, as Pi tool parameters require. */
  parameters: lspParameters as never,
  execute: async (_toolCallId, params) => {
    const result = await runLspOperation(isRecord(params) ? toJsonObject(params) : {}, options);
    return {
      content: [{ type: 'text', text: result.output }],
      details: result.details,
    };
  },
});
