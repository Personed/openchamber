import fs from 'node:fs';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ContextUsage,
  type CreateAgentSessionOptions,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { Api, ImageContent, Model } from '@earendil-works/pi-ai';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { nextEngineId, projectIdForDirectory, toJsonObject, toWireSessionCreatedEvent, ZERO_TOKENS, type PermissionRule, type SessionRecord, type SessionWireModelRef } from './contracts.js';
import { assistantMetaData, piUsageToTokens, type PiEventHub } from './events.js';
import { sessionThinkingLevel } from './model-helpers.js';
import type { PiModelsAndAuthRuntime } from './models-and-auth.js';
import type { PiPermissionsAndForms } from './permissions-and-forms.js';
import { PiBlobStore, projectEntriesToWireMessages } from './session-projection.js';
import { handleSessionHttpRequest } from './session-routes.js';
import type { ShellJobsRuntime } from './shell-jobs.js';
import { captureGitTree, finalizeStepSnapshot, snapshotsEnabled } from './snapshots.js';
import { changeConversationRevert, clearSessionRevert, commitSessionRevert, stageSessionRevert, type ConversationRevertResult, type SessionRevertContext } from './session-revert.js';
import { buildPromptPayload, computeSessionStats, formatProjectedTranscript, listSessionProjects, loadSessionIndex, persistSessionIndex, type SessionStatsQuery } from './session-store.js';
import { autoShareEnabled, materializeGitReferences, sessionSystemInstructions } from './config-parity.js';
import { deliverSubagentReport, type SubagentToolRunner } from './subagent-tool.js';
import { loadOpenCodePlugins } from './plugins.js';
import {
  compactPiSession,
  deliverPiSynthetic,
  enqueueOrRunPiCompaction,
  enqueueOrRunPiSynthetic,
  movePiSession,
  runPiSessionShell,
  type SessionOperationDependencies,
} from './session-operations.js';
import { buildSessionCustomTools } from './tool-compat.js';
import { abortSessionWithin } from './session-abort.js';
import { SessionInstructions } from './session-instructions.js';
import { applyAgentToolsToSession, resolveAgent, switchSessionAgent } from './agents.js';
import { createPiMcpExtensionFactory, McpConnectionState } from './mcp-runtime.js';

export interface InboxItem {
  id: string;
  sessionID: string;
  time: { created: number };
  type: 'user' | 'synthetic' | 'compaction';
  payload: JsonObject;
  delivery: 'steer' | 'queue';
  images?: ImageContent[];
  promptText?: string;
}

export interface LiveSessionEntry {
  session: AgentSession;
  sessionManager: SessionManager;
  unsubscribe: () => void;
  disposePlugins?: (() => void) | undefined;
  busy: boolean;
  turnStartSnapshot?: string | undefined;
  agentRemovedTools: Set<string>;
}

export interface SessionRuntimeDependencies {
  agentDir: string;
  defaultDirectory: string;
  events: PiEventHub;
  models: PiModelsAndAuthRuntime;
  permissions: PiPermissionsAndForms;
  blobStore: PiBlobStore;
  shellJobs?: ShellJobsRuntime | undefined;
  subagentRunner?: SubagentToolRunner | undefined;
  mcpState?: McpConnectionState | undefined;
  inMemorySessions?: boolean | undefined;
  abortTimeoutMs?: number | undefined;
  onTurnFailed?: ((input: { sessionID: string; directory: string; providerID: string; modelID: string; errorMessage: string }) => Promise<SessionWireModelRef | null>) | undefined;
}

export class PiSessionRuntime {
  readonly deps: SessionRuntimeDependencies;
  private readonly sessionsDir: string;
  private readonly indexPath: string;
  private readonly records = new Map<string, SessionRecord>();
  private readonly live = new Map<string, LiveSessionEntry>();
  private readonly inboxes = new Map<string, InboxItem[]>();
  private readonly instructions = new SessionInstructions((sessionID, delta, text) => {
    const payload: JsonObject = { sessionID, delta };
    if (text !== undefined) payload.text = text;
    this.deps.events.emit('session.instructions.updated', payload, {
      directory: this.records.get(sessionID)?.directory ?? this.deps.defaultDirectory,
      durableSessionID: sessionID,
    });
  });
  private readonly waitResolvers = new Map<string, Set<() => void>>();
  private readonly fallbackMcpState = new McpConnectionState();

  constructor(deps: SessionRuntimeDependencies) {
    this.deps = deps;
    this.sessionsDir = path.join(deps.agentDir, 'openchamber-sessions');
    this.indexPath = path.join(this.sessionsDir, 'index.json');
    this.loadIndex();
  }

  private loadIndex(): void {
    loadSessionIndex(this.indexPath, this.deps.defaultDirectory, this.records);
  }

  private persistIndex(): void {
    if (this.deps.inMemorySessions) return;
    persistSessionIndex(this.sessionsDir, this.indexPath, this.records);
  }

  private resolveSessionFile(sessionID: string): string {
    return path.join(this.sessionsDir, `${sessionID}.jsonl`);
  }

  private openSessionManager(record: SessionRecord): SessionManager {
    if (this.deps.inMemorySessions) {
      return SessionManager.inMemory(record.directory);
    }
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const file = record.sessionFile ?? this.resolveSessionFile(record.id);
    record.sessionFile = file;
    if (fs.existsSync(file)) {
      return SessionManager.open(file, this.sessionsDir);
    }
    const mgr = SessionManager.create(record.directory, this.sessionsDir);
    const createdFile = mgr.getSessionFile();
    if (createdFile) record.sessionFile = createdFile;
    return mgr;
  }

  allRecords(): SessionRecord[] {
    return Array.from(this.records.values());
  }

  getRecord(sessionID: string): SessionRecord | undefined {
    return this.records.get(sessionID);
  }

  isSessionBusy(sessionID: string): boolean {
    return Boolean(this.live.get(sessionID)?.busy);
  }

  getContextUsage(sessionID: string): ContextUsage | undefined {
    return this.live.get(sessionID)?.session.getContextUsage();
  }

  getInbox(sessionID: string): InboxItem[] {
    return this.inboxes.get(sessionID) ?? [];
  }

  listInstructions(sessionID: string): Array<{ key: string; content: string }> {
    return this.instructions.list(sessionID);
  }

  putInstruction(sessionID: string, key: string, content: string): void {
    this.instructions.put(sessionID, key, content);
  }

  deleteInstruction(sessionID: string, key: string): void {
    this.instructions.delete(sessionID, key);
  }

  async waitForIdle(sessionID: string): Promise<void> {
    const live = this.live.get(sessionID);
    if (!live?.busy) return;
    await new Promise<void>((resolve) => {
      const set = this.waitResolvers.get(sessionID) ?? new Set();
      set.add(resolve);
      this.waitResolvers.set(sessionID, set);
    });
  }

  async ensureLiveSession(record: SessionRecord): Promise<LiveSessionEntry> {
    const existing = this.live.get(record.id);
    if (existing) return existing;

    void materializeGitReferences(record.directory, this.deps.agentDir).catch(() => {});
    const sessionManager = this.openSessionManager(record);
    const settingsManager = this.deps.inMemorySessions
      ? SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true } })
      : SettingsManager.create(record.directory, this.deps.agentDir);

    const extFactory = this.deps.permissions.createExtensionFactory(
      record.id,
      record.directory,
      () => record.permissions ?? [],
      () => sessionSystemInstructions(this.instructions.get(record.id), record.directory, this.deps.agentDir),
      () => { const p = record.metadata?.permissions; return isRecord(p) ? asNonEmptyString(p.mode) ?? undefined : undefined; },
      () => resolveAgent(record.directory, record.agent),
    );

    const plugins = await loadOpenCodePlugins({
      directory: record.directory,
      sessionID: record.id,
      callbacks: {
        getSession: (sessionID) => {
          const target = this.records.get(sessionID);
          return target ? { location: { directory: target.directory } } : undefined;
        },
        moveSession: (sessionID, directory) => {
          const target = this.records.get(sessionID);
          if (!target) throw new Error(`Session ${sessionID} not found`);
          this.moveSession(target, directory);
        },
        synthetic: async (sessionID, body) => {
          const target = this.records.get(sessionID);
          if (!target) throw new Error(`Session ${sessionID} not found`);
          return toJsonObject(await this.enqueueOrRunSynthetic(target, { delivery: 'steer', ...body }));
        },
        getProviderID: (sessionID) => this.records.get(sessionID)?.model?.providerID,
      },
    });

    const loader = new DefaultResourceLoader({
      cwd: record.directory,
      agentDir: this.deps.agentDir,
      settingsManager,
      extensionFactories: [plugins.factory, createPiMcpExtensionFactory(() => record.directory, this.deps.mcpState ?? this.fallbackMcpState), extFactory],
    });
    await loader.reload();

    let model: Model<Api> | undefined;
    if (record.model) {
      model = this.deps.models.resolvePiModel(record.model.providerID, record.model.id) ?? undefined;
    }
    if (!model) {
      model = (await this.deps.models.resolveDefaultPiModel()) ?? undefined;
      if (model && !record.model) {
        record.model = { providerID: model.provider, id: model.id };
      }
    }

    const createOpts: CreateAgentSessionOptions = {
      cwd: record.directory,
      agentDir: this.deps.agentDir,
      modelRuntime: this.deps.models.modelRuntime,
      thinkingLevel: sessionThinkingLevel(record.model?.variant),
      resourceLoader: loader,
      sessionManager,
      settingsManager,
      customTools: buildSessionCustomTools({
        cwd: record.directory, sessionID: record.id, directory: record.directory,
        shellJobs: this.deps.shellJobs, subagentRunner: this.deps.subagentRunner,
        authPath: this.deps.models.authPath,
      }, plugins),
    };
    if (model) createOpts.model = model;

    const { session } = await createAgentSession(createOpts);
    await session.bindExtensions({ mode: 'print', onError: (error) => console.warn('[pi-engine] Extension error:', error instanceof Error ? error.message : String(error)) });

    const entry: LiveSessionEntry = {
      session,
      sessionManager,
      unsubscribe: () => {},
      disposePlugins: plugins.dispose,
      busy: false,
      agentRemovedTools: new Set(),
    };
    applyAgentToolsToSession(entry, resolveAgent(record.directory, record.agent));

    entry.unsubscribe = this.deps.events.attachSession(session, {
      sessionID: record.id,
      directory: record.directory,
      getAgent: () => record.agent,
      getVariant: () => record.model?.variant,
      getStartSnapshot: () => entry.turnStartSnapshot,
      onAssistantEnd: (assistantMsg, assistantMessageID) => {
        sessionManager.appendCustomEntry(
          'openchamber-assistant-meta',
          assistantMetaData(assistantMessageID, assistantMsg.stopReason, record.id),
        );
        const usageTokens = piUsageToTokens(assistantMsg.usage);
        record.tokens = {
          input: record.tokens.input + usageTokens.input,
          output: record.tokens.output + usageTokens.output,
          reasoning: record.tokens.reasoning + usageTokens.reasoning,
          cache: {
            read: record.tokens.cache.read + usageTokens.cache.read,
            write: record.tokens.cache.write + usageTokens.cache.write,
          },
        };
        record.cost += assistantMsg.usage?.cost?.total ?? 0;
        record.time.updated = Date.now();
        this.persistIndex();
        this.deps.events.emit(
          'session.usage.updated',
          {
            sessionID: record.id,
            cost: record.cost,
            tokens: {
              input: record.tokens.input,
              output: record.tokens.output,
              reasoning: record.tokens.reasoning,
              cache: { read: record.tokens.cache.read, write: record.tokens.cache.write },
            },
          },
          { directory: record.directory },
        );
      },
      onToolFilesTouched: (assistantMessageID, touchedFiles) => {
        const startSnap = entry.turnStartSnapshot;
        if (!startSnap) return;
        return finalizeStepSnapshot({ directory: record.directory, startTree: startSnap, touchedFiles }).then((snap) => {
          if (!snap) return;
          sessionManager.appendCustomEntry('openchamber-assistant-meta', { id: assistantMessageID, snapshot: snap });
          this.deps.events.emit('session.step.ended', { sessionID: record.id, assistantMessageID, finish: 'tool-calls', snapshot: snap.end, files: snap.files }, { directory: record.directory, durableSessionID: record.id });
        });
      },
      onRunSettled: async (outcome, errorMessage) => {
        entry.turnStartSnapshot = undefined;
        record.outcome = outcome;
        record.time.updated = Date.now();
        this.persistIndex();
        if (outcome === 'failed' && errorMessage && this.deps.onTurnFailed && record.model) {
          const fallback = await this.deps.onTurnFailed({
            sessionID: record.id,
            directory: record.directory,
            providerID: record.model.providerID,
            modelID: record.model.id,
            errorMessage,
          }).catch(() => null);
          if (fallback) await this.switchModel(record.id, fallback);
        }

        if (record.parentID) {
          await deliverSubagentReport(this, record, outcome, errorMessage).catch((error) => {
            console.warn('[pi-engine] Failed to deliver subagent report:', error instanceof Error ? error.message : String(error));
          });
        }
        entry.busy = false;
        delete record.time.busy;
        record.time.idle = Date.now();
        record.time.updated = Date.now();
        this.persistIndex();

        const resolvers = this.waitResolvers.get(record.id);
        if (resolvers) {
          for (const resolve of resolvers) resolve();
          resolvers.clear();
        }
        void this.drainNextInbox(record);
      },
    });

    this.live.set(record.id, entry);
    this.persistIndex();
    return entry;
  }

  private operationDependencies(): SessionOperationDependencies {
    return {
      events: this.deps.events,
      blobStore: this.deps.blobStore,
      inboxes: this.inboxes,
      ensureLiveSession: (record) => this.ensureLiveSession(record),
      getLiveSession: (sessionID) => this.live.get(sessionID),
      readSessionEntries: (record) => this.readSessionEntries(record),
      generateText: (input) => this.deps.models.generateText(input),
      persistIndex: () => this.persistIndex(),
      drainNextInbox: (record) => this.drainNextInbox(record),
      resolveWaiters: (sessionID) => {
        const resolvers = this.waitResolvers.get(sessionID);
        if (!resolvers) return;
        for (const resolve of resolvers) resolve();
        resolvers.clear();
      },
    };
  }

  private async drainNextInbox(record: SessionRecord): Promise<void> {
    const queue = this.inboxes.get(record.id);
    if (!queue || queue.length === 0) return;
    const next = queue.shift();
    if (!next) return;

    this.deps.events.emit(
      'session.inbox.delivered',
      { sessionID: record.id, inboxID: next.id },
      { directory: record.directory, durableSessionID: record.id },
    );

    const live = await this.ensureLiveSession(record);
    live.busy = true;
    record.time.busy = Date.now();
    record.time.updated = Date.now();
    if (next.type === 'compaction') {
      void this.compactSession(record, next.id);
    } else if (next.type === 'synthetic') {
      await deliverPiSynthetic(this.operationDependencies(), record, next, live);
    } else {
      live.sessionManager.appendCustomEntry('openchamber-user-meta', { id: next.id, payload: next.payload });
      void this.runSessionPrompt(record, live, next.promptText ?? '', next.images);
    }
  }

  private async runSessionPrompt(record: SessionRecord, live: LiveSessionEntry, text: string, images?: ImageContent[]): Promise<void> {
    try {
      live.turnStartSnapshot = snapshotsEnabled(record.directory) ? (await captureGitTree(record.directory)) ?? undefined : undefined;
      await live.session.prompt(text, images && images.length > 0 ? { images } : undefined);
    } catch (error) {
      live.busy = false;
      record.outcome = 'failed';
      delete record.time.busy;
      record.time.idle = Date.now();
      this.persistIndex();
      this.deps.events.emit(
        'session.execution.failed',
        {
          sessionID: record.id,
          error: {
            type: 'ProviderError',
            message: error instanceof Error ? error.message : String(error),
          },
        },
        { directory: record.directory, durableSessionID: record.id },
      );
      this.deps.events.emit('session.idle', { sessionID: record.id }, { directory: record.directory });
    }
  }

  private buildPromptPayload(record: SessionRecord, body: JsonObject) {
    return buildPromptPayload(body, { directory: record.directory, agentDir: this.deps.agentDir });
  }

  async switchModel(sessionID: string, modelRef: SessionWireModelRef): Promise<boolean> {
    const record = this.records.get(sessionID);
    if (!record) return false;
    record.model = modelRef;
    record.time.updated = Date.now();
    this.persistIndex();

    const live = this.live.get(sessionID);
    if (live) {
      const piModel = this.deps.models.resolvePiModel(modelRef.providerID, modelRef.id);
      if (piModel) await live.session.setModel(piModel);
      live.session.setThinkingLevel(sessionThinkingLevel(modelRef.variant));
    }

    const modelPayload: JsonObject = { providerID: modelRef.providerID, id: modelRef.id };
    if (modelRef.variant) modelPayload.variant = modelRef.variant;
    this.deps.events.emit(
      'session.model.selected',
      { sessionID, model: modelPayload },
      { directory: record.directory, durableSessionID: sessionID },
    );
    return true;
  }

  readSessionEntries(record: SessionRecord): SessionEntry[] {
    const live = this.live.get(record.id);
    if (live) return live.sessionManager.getBranch();
    if (!this.deps.inMemorySessions && record.sessionFile && fs.existsSync(record.sessionFile)) {
      return SessionManager.open(record.sessionFile, this.sessionsDir).getBranch();
    }
    return [];
  }

  listProjects(): JsonObject[] {
    return listSessionProjects(this.deps.defaultDirectory, this.records);
  }

  computeStats(query: SessionStatsQuery = {}): JsonObject {
    return computeSessionStats(this.records, (record) => this.readSessionEntries(record), query);
  }

  setShare(record: SessionRecord, share: SessionRecord['share']): void {
    if (share) record.share = share;
    else delete record.share;
    record.time.updated = Date.now();
    this.persistIndex();
    this.deps.events.emit(share ? 'session.shared' : 'session.unshared', { sessionID: record.id, share: share ?? null }, { directory: record.directory, durableSessionID: record.id });
  }

  async createSession(input: {
    id?: string;
    parentID?: string;
    title?: string;
    agent?: string;
    model?: SessionWireModelRef;
    directory: string;
    metadata?: JsonObject;
    permissions?: PermissionRule[];
  }): Promise<SessionRecord> {
    const id = input.id && input.id.trim() ? input.id.trim() : nextEngineId('ses');
    const existing = this.records.get(id);
    if (existing) return existing;

    const resolvedDir = path.resolve(input.directory);
    const agentModel = input.model ? undefined : resolveAgent(resolvedDir, input.agent ?? 'build').model;
    // Only a model somebody chose belongs on the record: the configured
    // default is resolved when the session first runs, so stamping it here
    // would outrank a model the user picks before sending anything.
    const chosenModel = input.model ?? agentModel;
    const now = Date.now();
    const record: SessionRecord = {
      id,
      projectID: projectIdForDirectory(resolvedDir),
      directory: resolvedDir,
      title: input.title ?? 'New Session',
      agent: input.agent ?? 'build',
      cost: 0,
      tokens: { ...ZERO_TOKENS, cache: { ...ZERO_TOKENS.cache } },
      time: { created: now, updated: now, idle: now },
    };
    if (input.parentID) record.parentID = input.parentID;
    if (chosenModel) record.model = chosenModel;
    if (input.metadata) record.metadata = input.metadata;
    if (input.permissions) record.permissions = input.permissions;

    if (autoShareEnabled(resolvedDir)) record.share = { id: nextEngineId('share'), mode: 'auto', time: now };
    this.records.set(id, record);
    this.persistIndex();
    this.deps.events.emit('session.created', toWireSessionCreatedEvent(record), {
      directory: record.directory,
      durableSessionID: id,
    });
    return record;
  }

  async patchSession(
    record: SessionRecord,
    patch: {
      title?: string | undefined;
      metadata?: JsonObject | undefined;
      permissions?: PermissionRule[] | undefined;
      archived?: boolean | undefined;
    },
  ): Promise<void> {
    const scope = { directory: record.directory, durableSessionID: record.id };
    if (patch.title !== undefined) {
      record.title = patch.title;
      this.deps.events.emit('session.renamed', { sessionID: record.id, title: record.title }, scope);
    }
    if (patch.metadata !== undefined) {
      record.metadata = patch.metadata;
      this.deps.events.emit('session.metadata.updated', { sessionID: record.id, metadata: record.metadata }, scope);
    }
    if (patch.permissions !== undefined) {
      record.permissions = patch.permissions;
      this.deps.events.emit('session.permissions', {
        sessionID: record.id,
        permissions: patch.permissions.map((p) => ({ ...p })),
      }, scope);
    }
    if (patch.archived !== undefined) {
      if (patch.archived) {
        record.time.archived = Date.now();
        this.deps.events.emit('session.archived', { sessionID: record.id }, scope);
      } else {
        delete record.time.archived;
        this.deps.events.emit('session.unarchived', { sessionID: record.id }, scope);
      }
    }
    record.time.updated = Date.now();
    this.persistIndex();
  }

  async deleteSession(record: SessionRecord): Promise<void> {
    this.deps.permissions.rejectPendingForSession(record.id);
    const live = this.live.get(record.id);
    if (live) {
      await abortSessionWithin(live.session, this.deps.abortTimeoutMs);
      live.unsubscribe();
      live.disposePlugins?.();
      live.session.dispose();
      this.live.delete(record.id);
    }
    if (record.sessionFile && fs.existsSync(record.sessionFile)) {
      fs.rmSync(record.sessionFile, { force: true });
    }
    this.records.delete(record.id);
    this.inboxes.delete(record.id);
    this.persistIndex();
    this.deps.events.emit('session.deleted', { sessionID: record.id }, {
      directory: record.directory,
      durableSessionID: record.id,
    });
  }

  moveSession(record: SessionRecord, nextDir: string): void {
    movePiSession(this.operationDependencies(), record, nextDir);
  }

  async switchAgent(record: SessionRecord, agent: string): Promise<void> {
    await switchSessionAgent({
      record,
      agent,
      live: this.live.get(record.id),
      persistIndex: () => this.persistIndex(),
      emitSelected: (previous) => this.deps.events.emit('session.agent.selected', { sessionID: record.id, agent, previous }, { directory: record.directory, durableSessionID: record.id }),
      switchModel: async (model) => { await this.switchModel(record.id, model); },
    });
  }

  async forkSession(record: SessionRecord, beforeID?: string): Promise<SessionRecord> {
    const entries = this.readSessionEntries(record);
    const forkTitleMatch = record.title.match(/^(.*?)\s*\(fork #(\d+)\)$/);
    const nextTitle = forkTitleMatch
      ? `${forkTitleMatch[1]} (fork #${Number.parseInt(forkTitleMatch[2] ?? '1', 10) + 1})`
      : `${record.title} (fork #1)`;
    const createOpts: Parameters<PiSessionRuntime['createSession']>[0] = {
      title: nextTitle,
      agent: record.agent,
      directory: record.directory,
    };
    if (record.model) createOpts.model = record.model;
    if (record.permissions) createOpts.permissions = record.permissions;
    const forked = await this.createSession(createOpts);
    forked.fork = beforeID
      ? { sessionID: record.id, boundary: { messageID: beforeID } }
      : { sessionID: record.id };
    if (!this.deps.inMemorySessions && entries.length > 0) {
      const mgr = this.openSessionManager(forked);
      for (const item of entries) {
        if (beforeID && item.id === beforeID) break;
        if (item.type === 'message' && item.message.role !== 'branchSummary' && item.message.role !== 'compactionSummary') {
          mgr.appendMessage(item.message);
        }
      }
    }
    this.persistIndex();
    this.deps.events.emit('session.forked', { sessionID: forked.id, parentID: record.id }, {
      directory: forked.directory,
      durableSessionID: forked.id,
    });
    return forked;
  }

  async enqueueOrRunPrompt(record: SessionRecord, body: JsonObject): Promise<InboxItem> {
    const id = asNonEmptyString(body.id) ?? nextEngineId('msg');
    const delivery = body.delivery === 'steer' ? 'steer' : 'queue';
    const { promptText, images, userPayload } = this.buildPromptPayload(record, body);
    const inboxItem: InboxItem = {
      id,
      sessionID: record.id,
      time: { created: Date.now() },
      type: 'user',
      payload: userPayload,
      delivery,
      images,
      promptText,
    };
    const scope = { directory: record.directory, durableSessionID: record.id };
    const enqueuedData: JsonObject = {
      sessionID: record.id,
      inboxID: inboxItem.id,
      item: { type: inboxItem.type, payload: inboxItem.payload, delivery: inboxItem.delivery },
    };

    const live = await this.ensureLiveSession(record);
    this.deps.events.emit('session.inbox.enqueued', enqueuedData, scope);
    if (live.busy) {
      if (delivery === 'steer') {
        live.sessionManager.appendCustomEntry('openchamber-user-meta', { id: inboxItem.id, payload: inboxItem.payload });
        this.deps.events.emit('session.inbox.delivered', { sessionID: record.id, inboxID: inboxItem.id }, scope);
        await live.session.steer(promptText, images.length > 0 ? images : undefined);
      } else {
        const list = this.inboxes.get(record.id) ?? [];
        list.push(inboxItem);
        this.inboxes.set(record.id, list);
      }
    } else {
      live.busy = true;
      record.time.busy = Date.now();
      record.time.updated = Date.now();
      this.persistIndex();
      live.sessionManager.appendCustomEntry('openchamber-user-meta', { id: inboxItem.id, payload: inboxItem.payload });
      this.deps.events.emit('session.inbox.delivered', { sessionID: record.id, inboxID: inboxItem.id }, scope);
      void this.runSessionPrompt(record, live, promptText, images);
    }
    return inboxItem;
  }

  enqueueOrRunSynthetic(record: SessionRecord, body: JsonObject, options?: { awaitTurn?: boolean }): Promise<InboxItem> {
    return enqueueOrRunPiSynthetic(this.operationDependencies(), record, body, options);
  }

  runSessionShell(record: SessionRecord, command: string, requestedId?: string): Promise<void> {
    return runPiSessionShell(this.operationDependencies(), record, command, requestedId);
  }

  enqueueOrRunCompaction(record: SessionRecord, body: JsonObject): Promise<InboxItem> {
    return enqueueOrRunPiCompaction(this.operationDependencies(), record, body);
  }

  compactSession(record: SessionRecord, requestedID?: string): Promise<string> {
    return compactPiSession(this.operationDependencies(), record, requestedID);
  }

  async interruptSession(record: SessionRecord): Promise<boolean> {
    this.deps.permissions.rejectPendingForSession(record.id);
    const live = this.live.get(record.id);
    let interrupted = false;
    if (live) {
      interrupted = live.busy || live.session.isStreaming;
      await abortSessionWithin(live.session, this.deps.abortTimeoutMs);
      live.busy = false;
    }
    delete record.time.busy;
    record.time.idle = Date.now();
    this.persistIndex();
    return interrupted;
  }

  markViewed(record: SessionRecord): void {
    record.time.viewed = Math.max(Date.now(), record.time.idle ?? 0);
    this.persistIndex();
    this.deps.events.emit('session.viewed', { sessionID: record.id, idle: record.time.viewed }, {
      directory: record.directory,
      durableSessionID: record.id,
    });
  }

  async generateWithSessionContext(record: SessionRecord, prompt: string): Promise<{ text: string }> {
    const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
      entries: this.readSessionEntries(record),
      defaultAgent: record.agent,
      blobStore: this.deps.blobStore,
    };
    if (record.model) projectOpts.defaultModel = record.model;
    const transcript = formatProjectedTranscript(projectEntriesToWireMessages(projectOpts));
    return this.deps.models.generateText(transcript
      ? { prompt, system: `Conversation so far:\n\n${transcript}`, model: record.model ?? null }
      : { prompt, model: record.model ?? null });
  }

  private revertContext(): SessionRevertContext {
    return {
      events: this.deps.events,
      persistIndex: () => this.persistIndex(),
      sessionManagerFor: (record) => this.live.get(record.id)?.sessionManager ?? this.openSessionManager(record),
    };
  }

  stageRevert(record: SessionRecord, messageID: string, files = true): Promise<JsonObject> {
    return stageSessionRevert(this.revertContext(), record, messageID, files);
  }

  changeConversationRevert(
    record: SessionRecord,
    request: { messageID: string; expectedMessageID?: string | undefined; clear?: boolean | undefined },
  ): ConversationRevertResult {
    return changeConversationRevert(this.revertContext(), record, request);
  }

  clearRevert(record: SessionRecord): Promise<void> {
    return clearSessionRevert(this.revertContext(), record);
  }

  commitRevert(record: SessionRecord): Promise<void> {
    return commitSessionRevert(this.revertContext(), record);
  }

  cancelInboxItem(record: SessionRecord, inboxID: string): boolean {
    const list = this.inboxes.get(record.id) ?? [];
    const idx = list.findIndex((i) => i.id === inboxID);
    if (idx === -1) return false;
    list.splice(idx, 1);
    this.deps.events.emit('session.inbox.cancelled', { sessionID: record.id, inboxID }, {
      directory: record.directory,
      durableSessionID: record.id,
    });
    return true;
  }

  updateInboxDelivery(record: SessionRecord, inboxID: string, delivery: 'steer' | 'queue'): boolean {
    const list = this.inboxes.get(record.id) ?? [];
    const target = list.find((i) => i.id === inboxID);
    if (!target) return false;
    target.delivery = delivery;
    this.deps.events.emit('session.inbox.delivery.changed', {
      sessionID: record.id,
      inboxID,
      delivery,
    }, { directory: record.directory, durableSessionID: record.id });
    return true;
  }

  handleRequest(req: Request, res: Response, pathname: string): Promise<boolean> {
    return handleSessionHttpRequest(this, req, res, pathname);
  }

  async dispose(): Promise<void> {
    for (const entry of this.live.values()) {
      await abortSessionWithin(entry.session, this.deps.abortTimeoutMs);
      entry.unsubscribe();
      entry.disposePlugins?.();
      entry.session.dispose();
    }
    this.live.clear();
  }
}
