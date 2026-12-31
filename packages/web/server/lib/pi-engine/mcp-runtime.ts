import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  createMcpExtension,
  type ExtensionFactory,
  type LoadedMcpConfig,
  type McpServerConfig as PiMcpServerConfig,
} from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { isNumber, isRecord, isString } from '../shared/object-guards.js';
import {
  collectMcpServerConfigs,
  probeMcpServer,
  type McpServerConfig,
} from './mcp-probe.js';

export interface McpServerStatus {
  status: 'connected' | 'disabled' | 'failed' | 'needs_auth';
  error?: string | undefined;
}

export class McpConnectionState {
  private readonly statuses = new Map<string, McpServerStatus>();
  private readonly writes = new Map<string, number>();
  private epoch = 0;

  private key(directory: string, name: string): string {
    return `${directory}\0${name}`;
  }

  get(directory: string, name: string): McpServerStatus | undefined {
    return this.statuses.get(this.key(directory, name));
  }

  isDisconnected(directory: string, name: string): boolean {
    return this.get(directory, name)?.status === 'disabled';
  }

  write(directory: string, name: string, value: McpServerStatus): void {
    const key = this.key(directory, name);
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
    this.statuses.set(key, value);
  }

  clear(): void {
    this.epoch += 1;
    this.statuses.clear();
  }

  async probeAndStore(
    directory: string,
    cfg: McpServerConfig,
  ): Promise<McpServerStatus> {
    const key = this.key(directory, cfg.name);
    const epoch = this.epoch;
    const writes = this.writes.get(key) ?? 0;
    const probed = await probeMcpServer(cfg, directory);
    if (epoch === this.epoch && writes === (this.writes.get(key) ?? 0)) {
      this.write(directory, cfg.name, probed);
      return probed;
    }
    return this.statuses.get(key) ?? probed;
  }
}

const toPiServerConfig = (
  cfg: McpServerConfig,
  directory: string,
  state: McpConnectionState,
): PiMcpServerConfig | null => {
  if (cfg.policyDenied) return null;
  const enabled = !cfg.disabled && !state.isDisconnected(directory, cfg.name);
  const exposure = cfg.codemode ? 'codemode' as const : 'direct' as const;
  const timeout = cfg.executionTimeoutMs ?? cfg.startupTimeoutMs;
  if (cfg.type === 'remote') {
    if (!cfg.url) return null;
    const config: PiMcpServerConfig = {
      type: 'http',
      url: cfg.url,
      enabled,
      exposure,
    };
    if (cfg.headers) config.headers = cfg.headers;
    if (timeout) config.timeout = timeout;
    if (cfg.oauth) config.oauth = cfg.oauth;
    return config;
  }
  const [command, ...args] = cfg.command ?? [];
  if (!command) return null;
  const config: PiMcpServerConfig = {
    type: 'stdio',
    command,
    args,
    enabled,
    exposure,
  };
  if (cfg.env) config.env = cfg.env;
  if (cfg.cwd) config.cwd = cfg.cwd;
  if (timeout) config.timeout = timeout;
  return config;
};

export const loadPiMcpConfig = (
  directory: string,
  state: McpConnectionState,
): LoadedMcpConfig => {
  const servers: LoadedMcpConfig['servers'] = [];
  for (const cfg of collectMcpServerConfigs(directory)) {
    const config = toPiServerConfig(cfg, directory, state);
    if (config) servers.push({ name: cfg.name, config, source: 'opencode-config', scope: 'project' });
  }
  return { servers, errors: [] };
};

export const createPiMcpExtensionFactory = (
  getDirectory: () => string,
  state: McpConnectionState,
): ExtensionFactory => createMcpExtension({
  loadConfig: () => loadPiMcpConfig(getDirectory(), state),
  updateConfig: () => {},
});

interface McpRpcClient {
  request: (method: string, params?: JsonObject) => Promise<JsonObject>;
  notify: (method: string) => Promise<void>;
  close: () => void;
}

const PROTOCOL_VERSION = '2025-03-26';
const CLIENT_INFO = { name: 'openchamber', version: '1.0.0' };

const rpcErrorMessage = (error: JsonValue | undefined): string => {
  if (isRecord(error) && isString(error.message)) return error.message;
  return 'MCP request failed';
};

const createStdioClient = (cfg: McpServerConfig, directory: string): McpRpcClient => {
  const [bin, ...args] = cfg.command ?? [];
  if (!bin) throw new Error('Missing MCP server command');
  const timeoutMs = cfg.startupTimeoutMs ?? 10_000;
  const child: ChildProcessWithoutNullStreams = spawn(bin, args, {
    cwd: cfg.cwd ?? directory,
    env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextID = 1;
  let buffer = '';
  const pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const failAll = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  child.on('error', (error) => failAll(error));
  child.on('exit', (code) => failAll(new Error(`MCP process exited (${code ?? 'null'})`)));
  child.stderr.on('data', () => {});
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: JsonValue;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || !isNumber(parsed.id)) continue;
      const entry = pending.get(parsed.id);
      if (!entry) continue;
      pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.error) entry.reject(new Error(rpcErrorMessage(parsed.error)));
      else entry.resolve(isRecord(parsed.result) ? parsed.result : {});
    }
  });
  const send = (payload: JsonObject) => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };
  return {
    request: (method, params) => new Promise((resolve, reject) => {
      const id = nextID;
      nextID += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ jsonrpc: '2.0', id, method, params: params ?? {} });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }),
    notify: async (method) => {
      send({ jsonrpc: '2.0', method });
    },
    close: () => {
      failAll(new Error('MCP client closed'));
      try {
        child.kill('SIGTERM');
      } catch {
        void 0;
      }
    },
  };
};

const parseRemoteRpcResponse = async (response: Response, id: number): Promise<JsonObject> => {
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  const candidates: JsonValue[] = [];
  if (contentType.includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      try {
        candidates.push(JSON.parse(trimmed.slice(5).trim()));
      } catch {
        continue;
      }
    }
  } else if (text.trim()) {
    candidates.push(JSON.parse(text));
  }
  for (const candidate of candidates) {
    if (isRecord(candidate) && candidate.id === id) {
      if (candidate.error) throw new Error(rpcErrorMessage(candidate.error));
      return isRecord(candidate.result) ? candidate.result : {};
    }
  }
  throw new Error('MCP response did not contain the request result');
};

const createRemoteClient = (cfg: McpServerConfig): McpRpcClient => {
  if (!cfg.url) throw new Error('Missing MCP server URL');
  const url = cfg.url;
  const timeoutMs = cfg.startupTimeoutMs ?? 10_000;
  let nextID = 1;
  let sessionID: string | null = null;
  const post = async (payload: JsonObject): Promise<Response> => {
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
      ...cfg.headers,
    });
    if (sessionID) headers.set('mcp-session-id', sessionID);
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const issued = response.headers.get('mcp-session-id');
    if (issued) sessionID = issued;
    return response;
  };
  return {
    request: async (method, params) => {
      const id = nextID;
      nextID += 1;
      const response = await post({ jsonrpc: '2.0', id, method, params: params ?? {} });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${response.status}`);
      }
      return parseRemoteRpcResponse(response, id);
    },
    notify: async (method) => {
      const response = await post({ jsonrpc: '2.0', method });
      await response.body?.cancel().catch(() => {});
    },
    close: () => {},
  };
};

const listAllPages = async (
  client: McpRpcClient,
  method: string,
  field: string,
): Promise<JsonObject[]> => {
  const out: JsonObject[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const params: JsonObject = cursor ? { cursor } : {};
    let result: JsonObject;
    try {
      result = await client.request(method, params);
    } catch {
      return out;
    }
    if (!isRecord(result)) return out;
    const items = result[field];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (isRecord(item)) out.push(item);
      }
    }
    cursor = isString(result.nextCursor) && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) return out;
  }
  return out;
};

export interface McpResourceCatalog {
  resources: JsonObject[];
  templates: JsonObject[];
}

const catalogForServer = async (
  cfg: McpServerConfig,
  directory: string,
): Promise<McpResourceCatalog> => {
  const client = cfg.type === 'remote' ? createRemoteClient(cfg) : createStdioClient(cfg, directory);
  try {
    await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    await client.notify('notifications/initialized');
    const [resources, templates] = await Promise.all([
      listAllPages(client, 'resources/list', 'resources'),
      listAllPages(client, 'resources/templates/list', 'resourceTemplates'),
    ]);
    return {
      resources: resources
        .filter((item) => isString(item.uri))
        .map((item) => {
          const entry: JsonObject = {
            server: cfg.name,
            name: isString(item.name) && item.name ? item.name : String(item.uri),
            uri: item.uri,
          };
          if (isString(item.description)) entry.description = item.description;
          if (isString(item.mimeType)) entry.mimeType = item.mimeType;
          return entry;
        }),
      templates: templates
        .filter((item) => isString(item.uriTemplate))
        .map((item) => {
          const entry: JsonObject = {
            server: cfg.name,
            name: isString(item.name) && item.name ? item.name : String(item.uriTemplate),
            uriTemplate: item.uriTemplate,
          };
          if (isString(item.description)) entry.description = item.description;
          if (isString(item.mimeType)) entry.mimeType = item.mimeType;
          return entry;
        }),
    };
  } finally {
    client.close();
  }
};

export const fetchMcpResourceCatalog = async (
  directory: string,
  state: McpConnectionState,
): Promise<McpResourceCatalog> => {
  const configs = collectMcpServerConfigs(directory).filter(
    (cfg) => !cfg.disabled && !cfg.policyDenied && !state.isDisconnected(directory, cfg.name),
  );
  const catalogs = await Promise.all(
    configs.map((cfg) => catalogForServer(cfg, directory).catch(() => ({ resources: [], templates: [] }))),
  );
  return {
    resources: catalogs.flatMap((catalog) => catalog.resources),
    templates: catalogs.flatMap((catalog) => catalog.templates),
  };
};
