import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isRecord, isString } from '../shared/object-guards.js';
import {
  buildLocationInfo,
  resolveDirectoryFromRequest,
  toJsonObject,
  ZERO_TOKENS,
  type PermissionRule,
  type SessionRecord,
  type SessionWireModelRef,
  toWireSessionInfo,
} from './contracts.js';
import { paginateProjectedMessages, projectEntriesToWireMessages, extractSessionAssets } from './session-projection.js';
import type { InboxItem, PiSessionRuntime } from './session-runtime.js';
import { computeContextRaw, computeContextUsage, type SessionStatsQuery } from './session-store.js';
import { resolveSkillChunk } from './prompt-payload.js';
import { mergedConfigFor, shareMode } from './config-parity.js';
import { nextEngineId } from './contracts.js';

const toWireInboxItem = (item: InboxItem): JsonObject => ({
  id: item.id,
  sessionID: item.sessionID,
  time: item.time,
  type: item.type,
  payload: item.payload,
  delivery: item.delivery,
});

const parsePermissionRules = <Raw>(raw: Raw): PermissionRule[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const rules: PermissionRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const action = asNonEmptyString(item.action);
    const resource = asNonEmptyString(item.resource);
    const effect = item.effect;
    if (action && resource && (effect === 'allow' || effect === 'deny' || effect === 'ask')) {
      rules.push({ action, resource, effect });
    }
  }
  return rules;
};

const parseModelRef = <Raw>(raw: Raw): SessionWireModelRef | undefined => {
  if (!isRecord(raw)) return undefined;
  const providerID = asNonEmptyString(raw.providerID);
  const id = asNonEmptyString(raw.id ?? raw.modelID);
  if (!providerID || !id) return undefined;
  const variant = asNonEmptyString(raw.variant);
  return variant ? { providerID, id, variant } : { providerID, id };
};

const sessionNotFound = (res: Response, sessionID: string): void => {
  const message = `Session ${sessionID} not found`;
  res.status(404).json({ _tag: 'SessionNotFoundError', sessionID, message, error: message });
};

export const handleSessionHttpRequest = async (
  runtime: PiSessionRuntime,
  req: Request,
  res: Response,
  pathname: string,
): Promise<boolean> => {
  const directory = resolveDirectoryFromRequest(req, runtime.deps.defaultDirectory);
  const location = { directory: buildLocationInfo(directory).directory };

  if (req.method === 'GET' && pathname === '/api/session') {
    const query = req.query ?? {};
    const search = asNonEmptyString(query.search)?.toLowerCase();
    const rawParentID = query.parentID;
    const rootsOnly = rawParentID === 'null' || rawParentID === '';
    const parentID = rootsOnly ? undefined : asNonEmptyString(rawParentID);
    const rawDir = asNonEmptyString(query.directory);
    const dirFilter = rawDir ? path.resolve(rawDir) : undefined;
    const projectFilter = asNonEmptyString(query.project);
    const archivedParam = query.archived;

    const list = runtime
      .allRecords()
      .filter((record) => {
        if (rootsOnly && record.parentID !== undefined) return false;
        if (parentID && record.parentID !== parentID) return false;
        if (dirFilter && path.resolve(record.directory) !== dirFilter) return false;
        if (projectFilter && record.projectID !== projectFilter) return false;
        if (archivedParam === 'false' && record.time.archived !== undefined) return false;
        if (archivedParam === 'true' && record.time.archived === undefined) return false;
        if (search && !record.title.toLowerCase().includes(search)) return false;
        return true;
      })
      .sort((a, b) => b.time.updated - a.time.updated)
      .map((record) => toWireSessionInfo(record));

    res.json({
      data: list,
      cursor: { previous: null, next: null },
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/session') {
    const body = isRecord(req.body) ? req.body : {};
    const bodyLocation = isRecord(body.location) ? asNonEmptyString(body.location.directory) : null;
    const parentID = asNonEmptyString(body.parentID);
    const parentRecord = parentID ? runtime.getRecord(parentID) : undefined;
    const explicitDir = bodyLocation
      ?? asNonEmptyString(req.query?.directory)
      ?? asNonEmptyString(req.headers['x-opencode-directory']);
    const targetDir = explicitDir ?? parentRecord?.directory ?? directory;
    const createInput: Parameters<PiSessionRuntime['createSession']>[0] = { directory: targetDir };
    const id = asNonEmptyString(body.id);
    if (id) createInput.id = id;
    if (parentID) createInput.parentID = parentID;
    const title = asNonEmptyString(body.title);
    if (title) createInput.title = title;
    const agent = asNonEmptyString(body.agent);
    if (agent) createInput.agent = agent;
    const model = parseModelRef(body.model);
    if (model) createInput.model = model;
    if (isRecord(body.metadata)) createInput.metadata = toJsonObject(body.metadata);
    const permissions = parsePermissionRules(body.permissions);
    if (permissions) createInput.permissions = permissions;

    const created = await runtime.createSession(createInput);
    res.json({ location: { directory: created.directory }, data: toWireSessionInfo(created) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/session/active') {
    const active: Record<string, { type: 'running' }> = {};
    for (const record of runtime.allRecords()) {
      if (runtime.isSessionBusy(record.id)) {
        active[record.id] = { type: 'running' };
      }
    }
    res.json({ location, data: active });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/experimental/session/stats') {
    const num = <Value>(value: Value): number | undefined => {
      const parsed = isString(value) ? Number(value) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const toolsRaw = asNonEmptyString(req.query?.tools);
    const query: SessionStatsQuery = {
      from: num(req.query?.from),
      to: num(req.query?.to),
      project: asNonEmptyString(req.query?.project) ?? undefined,
      timezone: asNonEmptyString(req.query?.timezone) ?? undefined,
      tools: toolsRaw === 'none' || toolsRaw === 'detail' ? toolsRaw : 'summary',
    };
    res.json({ location, data: runtime.computeStats(query) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/experimental/session/import') {
    const body = isRecord(req.body) ? req.body : {};
    const info = isRecord(body.info) ? body.info : {};
    const importInput: Parameters<PiSessionRuntime['createSession']>[0] = {
      title: asNonEmptyString(info.title) ?? 'Imported Session',
      agent: asNonEmptyString(info.agent) ?? 'build',
      directory,
    };
    const id = asNonEmptyString(info.id);
    if (id) importInput.id = id;
    const parentID = asNonEmptyString(info.parentID);
    if (parentID) importInput.parentID = parentID;
    const model = parseModelRef(info.model);
    if (model) importInput.model = model;
    if (isRecord(info.metadata)) importInput.metadata = toJsonObject(info.metadata);
    const created = await runtime.createSession(importInput);
    res.json({ location, data: toWireSessionInfo(created) });
    return true;
  }

  const blobMatch = pathname.match(/^\/api\/experimental\/blob\/([^/]+)\/content$/);
  if (req.method === 'GET' && blobMatch) {
    const blob = runtime.deps.blobStore.get(decodeURIComponent(blobMatch[1] ?? ''));
    if (!blob) {
      res.status(404).json({ error: 'Blob not found' });
      return true;
    }
    res.setHeader('Content-Type', blob.mime);
    res.end(blob.data);
    return true;
  }

  const sessionIdMatch = pathname.match(/^\/api\/session\/([^/]+)$/);
  if (sessionIdMatch) {
    const sessionID = decodeURIComponent(sessionIdMatch[1] ?? '');
    const record = runtime.getRecord(sessionID);
    if (!record) {
      sessionNotFound(res, sessionID);
      return true;
    }
    if (req.method === 'GET') {
      res.json({ location: { directory: record.directory }, data: toWireSessionInfo(record) });
      return true;
    }
    if (req.method === 'PATCH') {
      const body = isRecord(req.body) ? req.body : {};
      await runtime.patchSession(record, {
        title: isString(body.title) ? body.title : undefined,
        metadata: isRecord(body.metadata) ? toJsonObject(body.metadata) : undefined,
        permissions: parsePermissionRules(body.permissions),
        archived: isBoolean(body.archived) ? body.archived : undefined,
      });
      res.status(204).end();
      return true;
    }
    if (req.method === 'DELETE') {
      await runtime.deleteSession(record);
      res.status(204).end();
      return true;
    }
  }

  const sessionActionMatch = pathname.match(/^\/api\/session\/([^/]+)\/(.+)$/);
  if (sessionActionMatch) {
    const sessionID = decodeURIComponent(sessionActionMatch[1] ?? '');
    const subPath = sessionActionMatch[2] ?? '';
    const record = runtime.getRecord(sessionID);
    if (!record) {
      sessionNotFound(res, sessionID);
      return true;
    }
    const sessionLoc = { directory: record.directory };

    if (req.method === 'POST' && subPath === 'move') {
      const body = isRecord(req.body) ? req.body : {};
      const nextDir = asNonEmptyString(body.directory);
      if (!nextDir) {
        res.status(400).json({ error: 'directory is required' });
        return true;
      }
      runtime.moveSession(record, nextDir);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'agent') {
      const body = isRecord(req.body) ? req.body : {};
      const agent = asNonEmptyString(body.agent);
      if (!agent) {
        res.status(400).json({ error: 'agent is required' });
        return true;
      }
      await runtime.switchAgent(record, agent);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'model') {
      const body = isRecord(req.body) ? req.body : {};
      const modelRef = parseModelRef(body.model);
      if (!modelRef) {
        res.status(400).json({ error: 'model is required' });
        return true;
      }
      await runtime.switchModel(sessionID, modelRef);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'fork') {
      const body = isRecord(req.body) ? req.body : {};
      const beforeID = asNonEmptyString(body.before) ?? undefined;
      const forked = await runtime.forkSession(record, beforeID);
      res.json({ location: sessionLoc, data: toWireSessionInfo(forked) });
      return true;
    }

    if (req.method === 'POST' && subPath === 'prompt') {
      const body = isRecord(req.body) ? req.body : {};
      const inboxItem = await runtime.enqueueOrRunPrompt(record, toJsonObject(body));
      res.json({ location: sessionLoc, data: toWireInboxItem(inboxItem) });
      return true;
    }

    if (subPath === 'share' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (req.method === 'DELETE') {
        runtime.setShare(record, undefined);
        res.status(204).end();
        return true;
      }
      const mode = shareMode(mergedConfigFor(record.directory));
      if (mode === 'disabled') {
        res.status(403).json({
          _tag: 'ForbiddenError',
          message: 'Session sharing is disabled by config (share: "disabled")',
          error: 'Session sharing is disabled by config (share: "disabled")',
        });
        return true;
      }
      const share = record.share ?? { id: nextEngineId('share'), mode: 'manual' as const, time: Date.now() };
      runtime.setShare(record, share);
      res.json({ location: sessionLoc, data: { ...share, sessionID: record.id } });
      return true;
    }

    if (req.method === 'POST' && subPath === 'command') {
      const body = isRecord(req.body) ? req.body : {};
      const cmdName = asNonEmptyString(body.name) ?? '';
      const text = asNonEmptyString(body.text) ?? '';
      const fullText = cmdName ? `/${cmdName}${text ? ` ${text}` : ''}` : text;
      await runtime.enqueueOrRunPrompt(record, { text: fullText });
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'synthetic') {
      const body = isRecord(req.body) ? req.body : {};
      const item = await runtime.enqueueOrRunSynthetic(record, toJsonObject(body));
      res.json({ location: sessionLoc, data: toWireInboxItem(item) });
      return true;
    }

    if (req.method === 'POST' && subPath === 'shell') {
      const body = isRecord(req.body) ? req.body : {};
      const command = asNonEmptyString(body.command);
      if (!command) {
        res.status(400).json({ error: 'command is required' });
        return true;
      }
      await runtime.runSessionShell(record, command, asNonEmptyString(body.id) ?? undefined);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'compact') {
      const body = isRecord(req.body) ? req.body : {};
      const item = await runtime.enqueueOrRunCompaction(record, toJsonObject(body));
      res.json({ location: sessionLoc, data: toWireInboxItem(item) });
      return true;
    }

    if (req.method === 'POST' && subPath === 'interrupt') {
      const interrupted = await runtime.interruptSession(record);
      res.json({ interrupted });
      return true;
    }

    if (req.method === 'POST' && subPath === 'background') {
      runtime.deps.shellJobs?.backgroundSession(record.id);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'view') {
      runtime.markViewed(record);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'generate') {
      const body = isRecord(req.body) ? req.body : {};
      const prompt = asNonEmptyString(body.prompt) ?? '';
      const generated = await runtime.generateWithSessionContext(record, prompt);
      res.json({
        location: sessionLoc,
        data: { text: generated.text, tokens: ZERO_TOKENS, cost: 0 },
      });
      return true;
    }

    if (req.method === 'POST' && subPath === 'revert/stage') {
      const body = isRecord(req.body) ? req.body : {};
      const messageID = asNonEmptyString(body.messageID);
      if (!messageID) {
        res.status(400).json({ error: 'messageID is required' });
        return true;
      }
      const revert = await runtime.stageRevert(record, messageID, body.files !== false);
      res.json({ location: sessionLoc, data: revert });
      return true;
    }

    if (req.method === 'DELETE' && subPath === 'revert') {
      await runtime.clearRevert(record);
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'revert/conversation-only') {
      const body = isRecord(req.body) ? req.body : {};
      const messageID = asNonEmptyString(body.messageID);
      if (!messageID) {
        res.status(400).json({ error: 'messageID is required' });
        return true;
      }
      const result = runtime.changeConversationRevert(record, {
        messageID,
        expectedMessageID: asNonEmptyString(body.expectedMessageID) ?? undefined,
        clear: body.clear === true,
      });
      if (!result.ok) {
        if (result.reason === 'staged-files') {
          res.status(409).json({ code: 'openchamber:staged-file-revert' });
        } else {
          res.status(409).json({ error: 'The staged rewind changed' });
        }
        return true;
      }
      res.json({ location: sessionLoc, data: result.revert });
      return true;
    }

    if (req.method === 'POST' && subPath === 'revert/commit') {
      await runtime.commitRevert(record);
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && subPath === 'message') {
      const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
        entries: runtime.readSessionEntries(record),
        defaultAgent: record.agent,
        blobStore: runtime.deps.blobStore,
      };
      if (record.model) projectOpts.defaultModel = record.model;
      const messages = projectEntriesToWireMessages(projectOpts);
      const typeFilter = asNonEmptyString(req.query?.type);
      const filtered = typeFilter ? messages.filter((m) => m.type === typeFilter) : messages;
      const limitRaw = req.query?.limit;
      const limit = isString(limitRaw) ? Number.parseInt(limitRaw, 10) : undefined;
      const orderRaw = asNonEmptyString(req.query?.order);
      const order = orderRaw === 'asc' || orderRaw === 'desc' ? orderRaw : undefined;
      res.json(paginateProjectedMessages(filtered, {
        limit: limit && Number.isFinite(limit) ? limit : undefined,
        cursor: asNonEmptyString(req.query?.cursor) ?? undefined,
        order,
      }));
      return true;
    }

    const msgGetMatch = subPath.match(/^message\/([^/]+)$/);
    if (req.method === 'GET' && msgGetMatch) {
      const msgID = decodeURIComponent(msgGetMatch[1] ?? '');
      const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
        entries: runtime.readSessionEntries(record),
        defaultAgent: record.agent,
        blobStore: runtime.deps.blobStore,
      };
      if (record.model) projectOpts.defaultModel = record.model;
      const found = projectEntriesToWireMessages(projectOpts).find((m) => m.id === msgID);
      if (!found) {
        res.status(404).json({ _tag: 'MessageNotFoundError', sessionID, messageID: msgID, message: 'Message not found', error: 'Message not found' });
        return true;
      }
      res.json({ location: sessionLoc, data: found });
      return true;
    }

    if (req.method === 'GET' && subPath === 'inbox') {
      res.json({ location: sessionLoc, data: runtime.getInbox(sessionID).map(toWireInboxItem) });
      return true;
    }

    const inboxMatch = subPath.match(/^inbox\/([^/]+)$/);
    if (inboxMatch) {
      const inboxID = decodeURIComponent(inboxMatch[1] ?? '');
      if (req.method === 'DELETE') {
        if (!runtime.cancelInboxItem(record, inboxID)) {
          res.status(404).json({ error: 'Inbox item not found' });
          return true;
        }
        res.status(204).end();
        return true;
      }
      if (req.method === 'PATCH') {
        const body = isRecord(req.body) ? req.body : {};
        const delivery = body.delivery === 'steer' ? 'steer' : 'queue';
        if (!runtime.updateInboxDelivery(record, inboxID, delivery)) {
          res.status(404).json({ error: 'Inbox item not found' });
          return true;
        }
        res.status(204).end();
        return true;
      }
    }

    if (req.method === 'GET' && subPath === 'diff') {
      const { captureGitTree, diffGitTrees, resolveTurnSnapshotRange } = await import('./snapshots.js');
      const contextRaw = req.query?.context;
      const context = isString(contextRaw) ? Number.parseInt(contextRaw, 10) : undefined;
      const messages = projectEntriesToWireMessages({
        entries: runtime.readSessionEntries(record),
        defaultAgent: record.agent,
        blobStore: runtime.deps.blobStore,
      });
      const msgID = asNonEmptyString(req.query?.messageID);
      if (msgID) {
        const target = messages.find((m) => m.id === msgID);
        const snap = target && isRecord(target.snapshot) ? target.snapshot : null;
        if (snap && isString(snap.start) && isString(snap.end)) {
          res.json({ location: sessionLoc, data: await diffGitTrees(record.directory, snap.start, snap.end, context) });
          return true;
        }
        res.json({ location: sessionLoc, data: [] });
        return true;
      }
      const from = asNonEmptyString(req.query?.from) ?? undefined;
      const to = asNonEmptyString(req.query?.to) ?? undefined;
      const range = resolveTurnSnapshotRange(messages, from, to);
      if (!range) {
        res.json({ location: sessionLoc, data: [] });
        return true;
      }
      const endTree = range.end ?? (await captureGitTree(record.directory));
      res.json({
        location: sessionLoc,
        data: endTree ? await diffGitTrees(record.directory, range.start, endTree, context) : [],
      });
      return true;
    }

    if (req.method === 'GET' && subPath === 'context') {
      const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
        entries: runtime.readSessionEntries(record),
        defaultAgent: record.agent,
        blobStore: runtime.deps.blobStore,
      };
      if (record.model) projectOpts.defaultModel = record.model;
      res.json({ location: sessionLoc, data: projectEntriesToWireMessages(projectOpts) });
      return true;
    }

    if (req.method === 'PUT' && subPath === 'environment') {
      res.status(204).end();
      return true;
    }
  }

  const expSessionMatch = pathname.match(/^\/api\/experimental\/session\/([^/]+)\/(.+)$/);
  if (expSessionMatch) {
    const sessionID = decodeURIComponent(expSessionMatch[1] ?? '');
    const subPath = expSessionMatch[2] ?? '';
    const record = runtime.getRecord(sessionID);
    if (!record) {
      sessionNotFound(res, sessionID);
      return true;
    }
    const sessionLoc = { directory: record.directory };

    if (req.method === 'GET' && (subPath === 'export' || subPath === 'asset')) {
      const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
        entries: runtime.readSessionEntries(record),
        defaultAgent: record.agent,
        blobStore: runtime.deps.blobStore,
      };
      if (record.model) projectOpts.defaultModel = record.model;
      const messages = projectEntriesToWireMessages(projectOpts);
      if (subPath === 'export') {
        res.json({ location: sessionLoc, data: { info: toWireSessionInfo(record), messages } });
      } else {
        res.json({ location: sessionLoc, data: extractSessionAssets(messages) });
      }
      return true;
    }

    if (req.method === 'POST' && subPath === 'skill') {
      const body = isRecord(req.body) ? req.body : {};
      const skillID = asNonEmptyString(body.id) ?? asNonEmptyString(body.name);
      if (!skillID) {
        res.status(400).json({ error: 'id is required' });
        return true;
      }
      const chunk = resolveSkillChunk(skillID, {
        directory: record.directory,
        agentDir: runtime.deps.agentDir,
      });
      await runtime.enqueueOrRunSynthetic(record, {
        text: chunk,
        description: `Skill: ${skillID}`,
        metadata: { source: 'skill', skill: skillID },
        delivery: 'steer',
        resume: body.resume === true,
      });
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && subPath === 'wait') {
      await runtime.waitForIdle(sessionID);
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && (subPath === 'context/usage' || subPath === 'context/raw')) {
      const entries = runtime.readSessionEntries(record);
      if (subPath === 'context/raw') {
        res.json({ location: sessionLoc, data: computeContextRaw(record, entries) });
        return true;
      }
      const live = runtime.getContextUsage(sessionID);
      const piModel = record.model
        ? runtime.deps.models.resolvePiModel(record.model.providerID, record.model.id)
        : null;
      res.json({
        location: sessionLoc,
        data: computeContextUsage(record, entries, {
          limit: live?.contextWindow ?? piModel?.contextWindow ?? 128_000,
          liveTokens: live?.tokens ?? null,
        }),
      });
      return true;
    }

    if (req.method === 'GET' && subPath === 'instructions/entries') {
      res.json({ location: sessionLoc, data: runtime.listInstructions(sessionID) });
      return true;
    }

    const instEntryMatch = subPath.match(/^instructions\/entries\/([^/]+)$/);
    if (instEntryMatch) {
      const key = decodeURIComponent(instEntryMatch[1] ?? '');
      if (req.method === 'PUT') {
        const body = isRecord(req.body) ? req.body : {};
        const value = asNonEmptyString(body.value) ?? asNonEmptyString(body.content);
        if (value) {
          runtime.putInstruction(sessionID, key, value);
        } else {
          runtime.deleteInstruction(sessionID, key);
        }
        res.status(204).end();
        return true;
      }
      if (req.method === 'DELETE') {
        runtime.deleteInstruction(sessionID, key);
        res.status(204).end();
        return true;
      }
    }
  }

  return false;
};

export const getRecordSummary = (record: SessionRecord): JsonObject => {
  const exists = Boolean(record.sessionFile && fs.existsSync(record.sessionFile));
  return { id: record.id, exists };
};
