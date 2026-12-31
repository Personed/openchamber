import crypto from 'node:crypto';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { isNumber, isRecord, isString } from '../shared/object-guards.js';
import { resolveDirectoryFromRequest, type PiToolExecutor, type SessionWireModelRef } from './contracts.js';
import { PiEventHub } from './events.js';
import { PiModelsAndAuthRuntime } from './models-and-auth.js';
import { PiPermissionsAndForms } from './permissions-and-forms.js';
import { PiResourcesHandler } from './resources.js';
import { PiBlobStore } from './session-projection.js';
import { PiSessionRuntime } from './session-runtime.js';
import { ShellJobsRuntime } from './shell-jobs.js';
import { createSubagentRunner } from './subagent-tool.js';
import { McpConnectionState } from './mcp-runtime.js';

export interface StartPiEngineOptions {
  defaultDirectory: string;
  agentDir?: string | undefined;
  extraSkillDirs?: ReadonlyArray<string> | undefined;
  host?: string | undefined;
  port?: number | undefined;
  password?: string | undefined;
  inMemorySessions?: boolean | undefined;
  onTurnFailed?: ((input: {
    sessionID: string;
    directory: string;
    providerID: string;
    modelID: string;
    errorMessage: string;
  }) => Promise<SessionWireModelRef | null>) | undefined;
}

export interface PiEngineInstance {
  readonly port: number;
  readonly url: string;
  readonly server: Server;
  readonly events: PiEventHub;
  readonly models: PiModelsAndAuthRuntime;
  readonly permissions: PiPermissionsAndForms;
  readonly sessions: PiSessionRuntime;
  readonly blobStore: PiBlobStore;
  registerCustomTool: (spec: {
    name: string;
    label: string;
    description: string;
    parameters: JsonObject;
    executor: PiToolExecutor;
  }) => void;
  stop: () => Promise<void>;
}

const verifyBasicAuth = (headerValue: string | undefined, password: string): boolean => {
  if (!headerValue || !headerValue.startsWith('Basic ')) return false;
  try {
    const decoded = Buffer.from(headerValue.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const candidate = colon >= 0 ? decoded.slice(colon + 1) : decoded;
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(password, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

export const startPiEngineServer = async (options: StartPiEngineOptions): Promise<PiEngineInstance> => {
  const defaultDirectory = path.resolve(options.defaultDirectory);
  const agentDir = options.agentDir
    ? path.resolve(options.agentDir)
    : path.join(os.homedir(), '.pi', 'agent');
  const events = new PiEventHub();
  const blobStore = new PiBlobStore();
  const models = await PiModelsAndAuthRuntime.create({
    agentDir,
    defaultDirectory,
    events,
  });
  const permissions = new PiPermissionsAndForms({
    agentDir,
    defaultDirectory,
    events,
  });
  const shellJobs = new ShellJobsRuntime(events);
  const mcpState = new McpConnectionState();
  let sessionsRef: PiSessionRuntime | null = null;
  const subagentRunner = createSubagentRunner(() => {
    if (!sessionsRef) throw new Error('Session runtime is not initialized');
    return sessionsRef;
  });
  const sessionDeps: Parameters<typeof PiSessionRuntime['prototype']['createSession']> extends never ? never : import('./session-runtime.js').SessionRuntimeDependencies = {
    agentDir,
    defaultDirectory,
    events,
    models,
    permissions,
    blobStore,
    shellJobs,
    subagentRunner,
    mcpState,
  };
  if (options.inMemorySessions !== undefined) sessionDeps.inMemorySessions = options.inMemorySessions;
  if (options.onTurnFailed !== undefined) sessionDeps.onTurnFailed = options.onTurnFailed;
  const sessions = new PiSessionRuntime(sessionDeps);
  sessionsRef = sessions;

  let boundPort = 0;
  let boundUrl = '';

  const resources = new PiResourcesHandler({
    agentDir,
    defaultDirectory,
    events,
    models,
    sessions,
    shellJobs,
    getServerUrl: () => boundUrl,
    extraSkillDirs: options.extraSkillDirs,
    mcpState,
  });

  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.raw({ type: 'application/octet-stream', limit: '25mb' }));

  app.use((req: Request, res: Response, next) => {
    if (options.password && !verifyBasicAuth(req.headers.authorization, options.password)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  });

  const dispatchRoute = async (req: Request, res: Response): Promise<void> => {
    const pathname = req.path || '/';
    if (req.method === 'GET' && pathname === '/api/event') {
      const hasExplicitScope = Boolean(
        req.headers?.['x-opencode-directory']
        || (isString(req.query?.directory) && req.query.directory.trim()),
      );
      const filterDir = hasExplicitScope
        ? resolveDirectoryFromRequest(req, defaultDirectory)
        : undefined;
      events.handleSseRequest(req, res, filterDir);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/global/event') {
      events.handleSseRequest(req, res, undefined);
      return;
    }

    if (await models.handleRequest(req, res, pathname)) return;
    if (await permissions.handleRequest(req, res, pathname)) return;
    if (await sessions.handleRequest(req, res, pathname)) return;
    if (await resources.handleRequest(req, res, pathname)) return;

    res.status(404).json({ error: `Not found: ${req.method} ${pathname}` });
  };

  app.use(async (req: Request, res: Response) => {
    try {
      await dispatchRoute(req, res);
    } catch (error) {
      if (res.headersSent) return;
      const status = isRecord(error) && isNumber(error.statusCode) ? error.statusCode : 500;
      const message = error instanceof Error ? error.message : String(error);
      const tag = isRecord(error) && isString(error._tag) ? error._tag : undefined;
      res.status(status).json(tag ? { _tag: tag, message, error: message } : { error: message });
    }
  });

  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(requestedPort, host, () => {
      resolve(srv);
    });
    srv.on('error', reject);
  });

  const addr = server.address();
  boundPort = isRecord(addr) && isNumber(addr.port) ? addr.port : requestedPort;
  boundUrl = `http://${host}:${boundPort}`;

  const stop = async (): Promise<void> => {
    events.dispose();
    resources.dispose();
    await sessions.dispose();
    await models.dispose();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  };

  return {
    port: boundPort,
    url: boundUrl,
    server,
    events,
    models,
    permissions,
    sessions,
    blobStore,
    registerCustomTool: (spec) => permissions.registerCustomTool(spec),
    stop,
  };
};
