import path from 'node:path';
import type { OpenCodeCompatibility } from '../opencode/compatibility.js';
import type { createOpenCodeResolutionRuntime } from '../opencode/opencode-resolution-runtime.js';
import type { OpenCodeUpgradeCapability } from '../opencode/upgrade-capability.js';
import type { LimitFailoverDecision } from '../limit-failover/runtime.js';
import type { LimitReport } from '../limit-failover/policy.js';
import type { Application } from '../shared/http-contracts.js';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { PI_CODING_AGENT_VERSION, toJsonValue, type SessionWireModelRef } from './contracts.js';
import { runExecuteScript } from './execute-tool.js';
import { startPiEngineServer, type PiEngineInstance } from './server.js';

export type PiResolutionSnapshot = Awaited<ReturnType<ReturnType<typeof createOpenCodeResolutionRuntime>['getOpenCodeResolutionSnapshot']>>;

export interface PiWebBridgeSettings {
  agentControlToolEnabled?: boolean | undefined;
  agentScheduleToolEnabled?: boolean | undefined;
  agentWebToolEnabled?: boolean | undefined;
  agentMemoryToolEnabled?: boolean | undefined;
  agentKnowledgeToolEnabled?: boolean | undefined;
  agentNotifyToolEnabled?: boolean | undefined;
  agentRenderToolEnabled?: boolean | undefined;
  agentSecretToolEnabled?: boolean | undefined;
  agentImageToolEnabled?: boolean | undefined;
  agentUsageToolEnabled?: boolean | undefined;
  agentTerminalToolEnabled?: boolean | undefined;
  agentActionsToolEnabled?: boolean | undefined;
  agentWorkflowToolEnabled?: boolean | undefined;
  opencodeBinary?: unknown;
}

export interface PiWebBridgeAgentToolPayload {
  tool: string;
  input: JsonObject;
  sessionID: string;
  messageID?: string | undefined;
  callID?: string | undefined;
  contextDirectory?: string | undefined;
  onAccepted?: (() => void) | undefined;
}

export interface PiWebBridgeRestartOptions {
  whileStopped?: (() => Promise<void>) | undefined;
}

export interface PiWebBridgeRefreshResult {
  reloaded: boolean;
  external: boolean;
}

export interface PiWebBridgeDependencies {
  dataDir: string;
  ensurePassword: () => Promise<string | null>;
  getDefaultDirectory: () => Promise<string | null>;
  readSettings: () => Promise<PiWebBridgeSettings | null>;
  setOpenCodePort: (port: number) => void;
  getExpressApp: () => Application | null;
  setupProxy: (app: Application) => void;
  markReady: (ready: boolean) => void;
  clearError: () => void;
  setLastError: (error: string | null) => void;
  setRestarting: (value: boolean) => void;
  isShuttingDown: () => boolean;
  useExternalServer: () => boolean;
  onStarted: () => void;
  onRestarted: () => void;
  executeAgentTool: (payload: PiWebBridgeAgentToolPayload) => Promise<object>;
  decideLimitFailover: (report: LimitReport) => Promise<LimitFailoverDecision>;
  settleLimitFailover: (ticket: string, applied: boolean) => void;
  fallbackStart: (beginOrphanSweeps: () => AbortSignal) => Promise<void>;
  fallbackWaitForReady: (timeoutMs?: number, intervalMs?: number) => Promise<void>;
  fallbackRestart: (reason?: string, options?: PiWebBridgeRestartOptions) => Promise<boolean>;
  fallbackRefresh: (reason?: string) => Promise<PiWebBridgeRefreshResult>;
  fallbackCompatibility: () => Promise<OpenCodeCompatibility>;
  fallbackResolutionSnapshot: (settings: { opencodeBinary?: unknown } | null) => Promise<PiResolutionSnapshot>;
  fallbackUpgradeCapability: () => OpenCodeUpgradeCapability;
  fallbackTriggerHealthCheck: () => Promise<void>;
  prepareManagedConfig?: (() => Promise<ReadonlyArray<string>>) | undefined;
}

const ACTION_TOOL_PARAMETERS: JsonObject = {
  type: 'object',
  properties: {
    action: { type: 'string', description: 'OpenChamber action name to execute' },
    directory: { type: 'string', description: 'Absolute directory path' },
    projectId: { type: 'string', description: 'Project identifier' },
    sessionId: { type: 'string', description: 'Session identifier' },
    prompt: { type: 'string', description: 'Prompt text' },
    title: { type: 'string', description: 'Title or name' },
    query: { type: 'string', description: 'Search query' },
    path: { type: 'string', description: 'File or resource path' },
  },
  required: ['action'],
  additionalProperties: true,
};

interface CustomToolDefinition {
  name: string;
  label: string;
  description: string;
}

const classifyLimitErrorType = (message: string): string | null => {
  const lower = message.toLowerCase();
  if (lower.includes('free limit') || lower.includes('free-tier limit')) return 'provider.free-limit';
  if (lower.includes('quota') || lower.includes('credit') || lower.includes('exhausted') || lower.includes('usage limit')) {
    return 'provider.quota';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('429')) {
    return 'provider.quota';
  }
  return null;
};

const enabledToolDefinitions = (settings: PiWebBridgeSettings | null): CustomToolDefinition[] => {
  const list: CustomToolDefinition[] = [];
  if (settings?.agentControlToolEnabled !== false) {
    list.push({
      name: 'openchamber',
      label: 'OpenChamber Control',
      description: 'Execute OpenChamber session, project, model, worktree, wait, and task control actions.',
    });
    list.push({
      name: 'openchamber_report',
      label: 'OpenChamber Report',
      description: 'Send a structured worker report back to the parent OpenChamber session.',
    });
  }
  if (settings?.agentScheduleToolEnabled !== false) {
    list.push({
      name: 'openchamber_schedule',
      label: 'OpenChamber Schedule',
      description: 'Create, list, update, run, and delete OpenChamber scheduled tasks.',
    });
  }
  if (settings?.agentWebToolEnabled !== false) {
    list.push({
      name: 'openchamber_web',
      label: 'OpenChamber Web',
      description: 'Control the built-in OpenChamber web browser automation tools.',
    });
  }
  if (settings?.agentMemoryToolEnabled === true) {
    list.push({
      name: 'openchamber_memory',
      label: 'OpenChamber Memory',
      description: 'Save, list, read, and delete OpenChamber global and project memories.',
    });
  }
  if (settings?.agentKnowledgeToolEnabled !== false) {
    list.push({
      name: 'openchamber_knowledge',
      label: 'OpenChamber Knowledge',
      description: 'Manage OpenChamber project plans, notes, and todos.',
    });
  }
  if (settings?.agentNotifyToolEnabled === true) {
    list.push({
      name: 'openchamber_notify',
      label: 'OpenChamber Notify',
      description: 'Send a desktop or mobile notification through OpenChamber.',
    });
  }
  if (settings?.agentRenderToolEnabled !== false) {
    list.push({
      name: 'openchamber_render',
      label: 'OpenChamber Render',
      description: 'Render interactive pages and forms in OpenChamber.',
    });
  }
  if (settings?.agentSecretToolEnabled !== false) {
    list.push({
      name: 'openchamber_secret',
      label: 'OpenChamber Secret',
      description: 'Request, use, list, or forget scoped secrets via OpenChamber.',
    });
  }
  if (settings?.agentImageToolEnabled === true) {
    list.push({
      name: 'openchamber_image',
      label: 'OpenChamber Image',
      description: 'Generate or edit images via OpenChamber.',
    });
  }
  if (settings?.agentUsageToolEnabled === true) {
    list.push({
      name: 'openchamber_usage',
      label: 'OpenChamber Usage',
      description: 'Read provider usage quotas and billing statistics from OpenChamber.',
    });
  }
  if (settings?.agentTerminalToolEnabled === true) {
    list.push({
      name: 'openchamber_terminal',
      label: 'OpenChamber Terminal',
      description: 'Run and inspect commands in OpenChamber terminals.',
    });
  }
  if (settings?.agentActionsToolEnabled === true) {
    list.push({
      name: 'openchamber_actions',
      label: 'OpenChamber Actions',
      description: 'Run configured project actions in OpenChamber.',
    });
  }
  if (settings?.agentWorkflowToolEnabled === true) {
    list.push({
      name: 'openchamber_workflow',
      label: 'OpenChamber Workflow',
      description: 'Manage multi-round OpenChamber workflows.',
    });
    list.push({
      name: 'openchamber_workflow_answer',
      label: 'OpenChamber Workflow Answer',
      description: 'Answer or finish an OpenChamber workflow step.',
    });
  }
  return list;
};

export interface PiWebBridgeCloseHandle {
  close: () => Promise<void>;
}

export const createPiWebBridge = (deps: PiWebBridgeDependencies) => {
  let instance: PiEngineInstance | null = null;
  let startupPromise: Promise<void> | null = null;
  let bootedOnce = false;

  const isUsingInProcessEngine = () => !deps.useExternalServer();

  const registerToolsOnEngine = async (engine: PiEngineInstance): Promise<void> => {
    const settings = await deps.readSettings().catch(() => null);
    for (const def of enabledToolDefinitions(settings)) {
      engine.registerCustomTool({
        name: def.name,
        label: def.label,
        description: def.description,
        parameters: ACTION_TOOL_PARAMETERS,
        executor: async (input, context): Promise<JsonValue> => {
          const { parameters, ...rest } = input;
          const flattened = isRecord(parameters) ? { ...rest, ...parameters } : input;
          const payload: PiWebBridgeAgentToolPayload = {
            tool: def.name,
            input: flattened,
            sessionID: context.sessionID,
            contextDirectory: context.directory,
            onAccepted: () => context.onProgress?.({ [def.name]: { accepted: true } }),
          };
          if (isString(context.messageID)) payload.messageID = context.messageID;
          if (isString(context.callID)) payload.callID = context.callID;
          const result = await deps.executeAgentTool(payload);
          const wireResult = toJsonValue(result);
          return {
            output: JSON.stringify(wireResult),
            metadata: { openchamber: wireResult },
          };
        },
      });
    }
    engine.registerCustomTool({
      name: 'execute',
      label: 'Execute',
      description: 'Execute JavaScript code with OpenChamber tools.*',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string', description: 'Async JavaScript body' } },
        required: ['code'],
      },
      executor: async (input, context): Promise<JsonValue> => {
        const latestSettings = await deps.readSettings().catch(() => null);
        const toolNames = enabledToolDefinitions(latestSettings).map((d) => d.name);
        const code = isString(input.code) ? input.code : '';
        return runExecuteScript({
          code,
          toolNames,
          context,
          executeAgentTool: (payload) => deps.executeAgentTool(payload),
        });
      },
    });
  };

  const handleTurnFailed = async (input: {
    sessionID: string;
    directory: string;
    providerID: string;
    modelID: string;
    errorMessage: string;
  }): Promise<SessionWireModelRef | null> => {
    const errorType = classifyLimitErrorType(input.errorMessage);
    if (!errorType) return null;

    const currentEngine = instance;
    const wireCreds = currentEngine ? await currentEngine.models.listWireCredentials().catch(() => []) : [];
    const matchingCreds: Array<{ id: string; label: string }> = [];
    let activeCredentialID: string | undefined;
    for (const item of wireCreds) {
      if (!isRecord(item)) continue;
      if (item.integrationID !== input.providerID) continue;
      const id = isString(item.id) ? item.id : null;
      if (!id) continue;
      const label = isString(item.label) ? item.label : id;
      matchingCreds.push({ id, label });
      if (item.active === true) activeCredentialID = id;
    }

    const report: LimitReport = {
      sessionID: input.sessionID,
      providerID: input.providerID,
      modelID: input.modelID,
      error: {
        type: errorType,
        message: input.errorMessage,
        body: null,
      },
      proposed: { retry: false },
      credentials: matchingCreds,
    };
    if (activeCredentialID) report.activeCredentialID = activeCredentialID;

    const decision = await deps.decideLimitFailover(report).catch(() => ({ action: 'none' as const }));
    if (decision.action === 'retry') {
      return { providerID: input.providerID, id: input.modelID };
    }
    if (decision.action === 'switch-model') {
      deps.settleLimitFailover(decision.ticket, true);
      const next: SessionWireModelRef = {
        providerID: decision.model.providerID,
        id: decision.model.id,
      };
      if (isString(decision.model.variant)) next.variant = decision.model.variant;
      return next;
    }
    if (decision.action === 'use-credential') {
      deps.settleLimitFailover(decision.ticket, false);
    }
    return null;
  };

  const launchInProcess = async (isRestart: boolean): Promise<void> => {
    const defaultDirectory = (await deps.getDefaultDirectory()) || process.cwd();
    const password = await deps.ensurePassword();
    const agentDir = path.join(deps.dataDir, 'pi-agent');
    const extraSkillDirs = deps.prepareManagedConfig ? await deps.prepareManagedConfig() : [];
    const engine = await startPiEngineServer({
      defaultDirectory,
      agentDir,
      extraSkillDirs,
      host: '127.0.0.1',
      port: 0,
      password: password ?? undefined,
      onTurnFailed: handleTurnFailed,
    });
    await registerToolsOnEngine(engine);
    instance = engine;
    deps.setOpenCodePort(engine.port);
    deps.clearError();
    deps.markReady(true);
    const app = deps.getExpressApp();
    if (app) deps.setupProxy(app);
    if (isRestart) {
      deps.onRestarted();
    } else if (!bootedOnce) {
      bootedOnce = true;
      deps.onStarted();
    }
  };

  const startAtStartup = async (beginOrphanSweeps: () => AbortSignal): Promise<void> => {
    if (!isUsingInProcessEngine()) {
      await deps.fallbackStart(beginOrphanSweeps);
      return;
    }
    if (deps.isShuttingDown()) return;
    if (startupPromise) {
      await startupPromise;
      return;
    }
    startupPromise = (async () => {
      try {
        await launchInProcess(false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.setLastError(message);
        deps.markReady(false);
        console.error('[PiEngine] Failed to start in-process engine:', message);
      }
    })().finally(() => {
      startupPromise = null;
    });
    await startupPromise;
  };

  const waitForReady = async (timeoutMs?: number, intervalMs?: number): Promise<void> => {
    if (!isUsingInProcessEngine()) {
      await deps.fallbackWaitForReady(timeoutMs, intervalMs);
      return;
    }
    if (startupPromise) await startupPromise;
    if (!instance) {
      throw new Error('Pi Engine is not running');
    }
  };

  const stop = async (): Promise<void> => {
    if (startupPromise) {
      await startupPromise.catch(() => {});
    }
    const current = instance;
    instance = null;
    if (!current) return;
    await current.stop();
  };

  const restart = async (
    reason?: string,
    options?: PiWebBridgeRestartOptions,
  ): Promise<boolean> => {
    if (!isUsingInProcessEngine()) {
      return deps.fallbackRestart(reason, options);
    }
    deps.setRestarting(true);
    try {
      await stop();
      if (options?.whileStopped) {
        await options.whileStopped();
      }
      await launchInProcess(true);
      return true;
    } finally {
      deps.setRestarting(false);
    }
  };

  const refreshAfterConfigChange = async (reason?: string): Promise<PiWebBridgeRefreshResult> => {
    if (!isUsingInProcessEngine()) {
      return deps.fallbackRefresh(reason);
    }
    if (instance) {
      const directory = (await deps.getDefaultDirectory()) || process.cwd();
      await instance.models.syncConfigProviders(directory);
      await registerToolsOnEngine(instance);
    }
    return { reloaded: true, external: false };
  };

  const getCompatibility = async (): Promise<OpenCodeCompatibility> => {
    if (!isUsingInProcessEngine()) {
      return deps.fallbackCompatibility();
    }
    return {
      state: 'compatible',
      version: PI_CODING_AGENT_VERSION,
      installation: 'bundled',
      binary: null,
      minimumVersion: PI_CODING_AGENT_VERSION,
      canInstall: false,
    };
  };

  const getResolutionSnapshot = async (settings: { opencodeBinary?: unknown } | null): Promise<PiResolutionSnapshot> => {
    if (!isUsingInProcessEngine()) {
      return deps.fallbackResolutionSnapshot(settings);
    }
    return {
      configured: null,
      resolved: 'builtin-pi',
      resolvedDir: null,
      source: 'bundled',
      detectedNow: 'builtin-pi',
      detectedSourceNow: 'bundled',
      launchBinary: null,
      launchArgs: [],
      launchWrapperType: 'bundled-server',
      viaWsl: false,
      wslBinary: null,
      wslPath: null,
      wslDistro: null,
      node: process.execPath,
      bun: null,
    };
  };

  const getUpgradeCapability = (): OpenCodeUpgradeCapability => {
    if (!isUsingInProcessEngine()) {
      return deps.fallbackUpgradeCapability();
    }
    return {
      supported: false,
      manager: 'openchamber',
      reason: 'bundled',
    };
  };

  const triggerHealthCheck = async (): Promise<void> => {
    if (!isUsingInProcessEngine()) {
      await deps.fallbackTriggerHealthCheck();
      return;
    }
    if (instance) {
      deps.markReady(true);
      deps.clearError();
    }
  };

  const asCloseHandle = (): PiWebBridgeCloseHandle | null => {
    if (!instance) return null;
    return { close: stop };
  };

  const clearHandle = (): void => {
    instance = null;
  };

  return {
    isUsingInProcessEngine,
    getInstance: () => instance,
    startAtStartup,
    waitForReady,
    stop,
    restart,
    refreshAfterConfigChange,
    getCompatibility,
    getResolutionSnapshot,
    getUpgradeCapability,
    triggerHealthCheck,
    asCloseHandle,
    clearHandle,
  };
};
