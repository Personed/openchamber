import { spawn } from 'node:child_process';
import type { JsonObject } from '../shared/json-values.js';
import { isNumber, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';

export interface McpServerConfig {
  name: string;
  type: 'local' | 'remote';
  disabled: boolean;
  policyDenied: boolean;
  command?: string[] | undefined;
  url?: string | undefined;
  env?: Record<string, string> | undefined;
  headers?: Record<string, string> | undefined;
  cwd?: string | undefined;
  startupTimeoutMs?: number | undefined;
  executionTimeoutMs?: number | undefined;
  codemode?: boolean | undefined;
  oauth?: {
    clientId?: string | undefined;
    clientSecret?: string | undefined;
    scope?: string | undefined;
    callbackPort?: number | undefined;
    callbackUrl?: string | undefined;
    authServerMetadataUrl?: string | undefined;
  } | false | undefined;
}

export interface McpProbeResult {
  status: 'connected' | 'failed' | 'needs_auth';
  error?: string | undefined;
}

const isPolicyDenied = (mergedConfig: JsonObject, serverName: string): boolean => {
  if (!Array.isArray(mergedConfig.policies)) return false;
  for (const item of mergedConfig.policies) {
    if (!isRecord(item)) continue;
    if (item.action === 'mcp.use' && item.effect === 'deny') {
      const res = item.resource;
      if (res === serverName || res === '*') return true;
    }
  }
  return false;
};

export const collectMcpServerConfigs = (directory: string): McpServerConfig[] => {
  const layers = readConfigLayers(directory);
  const merged = layers.mergedConfig;
  const mcpObj = isRecord(merged.mcp) ? merged.mcp : {};
  const entries: Array<[string, JsonObject]> = [];

  if (isRecord(mcpObj.servers)) {
    for (const [name, raw] of Object.entries(mcpObj.servers)) {
      if (isRecord(raw)) entries.push([name, raw]);
    }
  }
  for (const [name, raw] of Object.entries(mcpObj)) {
    if (name === 'servers' || !isRecord(raw)) continue;
    if (raw.type || raw.command || raw.url) {
      entries.push([name, raw]);
    }
  }

  const out: McpServerConfig[] = [];
  for (const [name, raw] of entries) {
    const disabled = raw.disabled === true || raw.enabled === false;
    const policyDenied = isPolicyDenied(merged, name);
    const isRemote = raw.type === 'remote' || (isString(raw.url) && !Array.isArray(raw.command));
    const command = Array.isArray(raw.command)
      ? raw.command.filter((part): part is string => isString(part))
      : undefined;
    const env: Record<string, string> = {};
    if (isRecord(raw.environment)) {
      for (const [k, v] of Object.entries(raw.environment)) {
        if (isString(v)) env[k] = v;
      }
    }
    const item: McpServerConfig = {
      name,
      type: isRemote ? 'remote' : 'local',
      disabled,
      policyDenied,
    };
    if (command && command.length > 0) item.command = command;
    if (isString(raw.url)) item.url = raw.url;
    if (Object.keys(env).length > 0) item.env = env;
    if (isRecord(raw.headers)) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.headers)) {
        if (isString(v)) headers[k] = v;
      }
      if (Object.keys(headers).length > 0) item.headers = headers;
    }
    if (isString(raw.cwd) && raw.cwd.trim()) item.cwd = raw.cwd;
    const timeout = isRecord(raw.timeout) ? raw.timeout.startup : undefined;
    if (isNumber(timeout) && timeout > 0) item.startupTimeoutMs = timeout;
    const execution = isRecord(raw.timeout) ? raw.timeout.execution : undefined;
    if (isNumber(execution) && execution > 0) item.executionTimeoutMs = execution;
    if (raw.codemode === true) item.codemode = true;
    if (raw.oauth === false) {
      item.oauth = false;
    } else if (isRecord(raw.oauth)) {
      const oauth: NonNullable<Exclude<McpServerConfig['oauth'], false>> = {};
      if (isString(raw.oauth.client_id)) oauth.clientId = raw.oauth.client_id;
      if (isString(raw.oauth.client_secret)) oauth.clientSecret = raw.oauth.client_secret;
      if (isString(raw.oauth.scope)) oauth.scope = raw.oauth.scope;
      if (isNumber(raw.oauth.callback_port)) oauth.callbackPort = raw.oauth.callback_port;
      if (isString(raw.oauth.redirect_uri)) oauth.callbackUrl = raw.oauth.redirect_uri;
      if (isString(raw.oauth.auth_server_metadata_url)) oauth.authServerMetadataUrl = raw.oauth.auth_server_metadata_url;
      item.oauth = oauth;
    }
    out.push(item);
  }
  return out;
};

export const probeMcpServer = async (
  config: McpServerConfig,
  directory: string,
): Promise<McpProbeResult> => {
  if (config.type === 'remote') {
    if (!config.url) {
      return { status: 'failed', error: 'Missing MCP server URL' };
    }
    try {
      const response = await fetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...config.headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'openchamber', version: '1.0.0' },
          },
        }),
        signal: AbortSignal.timeout(config.startupTimeoutMs ?? 2500),
      });
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        return { status: 'needs_auth', error: 'Authorization required' };
      }
      if (!response.ok) {
        return { status: 'failed', error: `HTTP ${response.status}` };
      }
      return { status: 'connected' };
    } catch (error) {
      return {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const cmd = config.command;
  if (!cmd || cmd.length === 0) {
    return { status: 'failed', error: 'Missing MCP server command' };
  }
  const [bin, ...args] = cmd;
  if (!bin) return { status: 'failed', error: 'Missing MCP server command' };

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const finish = (result: McpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        void 0;
      }
      resolve(result);
    };

    const child = spawn(bin, args, {
      cwd: config.cwd ?? directory,
      env: config.env ? { ...process.env, ...config.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      finish({ status: 'failed', error: 'MCP initialize timed out' });
    }, config.startupTimeoutMs ?? 2500);

    child.on('error', (err) => {
      finish({ status: 'failed', error: err.message });
    });

    child.on('exit', (code) => {
      finish({ status: 'failed', error: `MCP process exited (${code ?? 'null'})` });
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (isRecord(parsed) && parsed.id === 1) {
            if (isRecord(parsed.error)) {
              finish({
                status: 'failed',
                error: isString(parsed.error.message) ? parsed.error.message : 'MCP initialize error',
              });
            } else {
              finish({ status: 'connected' });
            }
            return;
          }
        } catch {
          continue;
        }
      }
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'openchamber', version: '1.0.0' },
          },
        })}\n`,
      );
    } catch (error) {
      finish({ status: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
};
