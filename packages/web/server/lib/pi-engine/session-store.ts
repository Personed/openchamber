import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import {
  buildLocationInfo,
  projectIdForDirectory,
  toJsonObject,
  type PermissionRule,
  type SessionRecord,
  type SessionWireModelRef,
} from './contracts.js';
import { splitGitPatch } from './snapshots.js';

export { buildPromptPayload, extractPdfText, type PromptPayloadOptions, type PromptPayloadResult } from './prompt-payload.js';

const execFileAsync = promisify(execFile);

export const parsePermissionRules = <Raw>(raw: Raw): PermissionRule[] | undefined => {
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

export const parseModelRef = <Raw>(raw: Raw): SessionWireModelRef | undefined => {
  if (!isRecord(raw)) return undefined;
  const providerID = asNonEmptyString(raw.providerID);
  const id = asNonEmptyString(raw.id ?? raw.modelID);
  if (!providerID || !id) return undefined;
  const variant = asNonEmptyString(raw.variant);
  return variant ? { providerID, id, variant } : { providerID, id };
};

export const loadSessionIndex = (
  indexPath: string,
  defaultDirectory: string,
  records: Map<string, SessionRecord>,
): void => {
  try {
    if (!fs.existsSync(indexPath)) return;
    const raw = fs.readFileSync(indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return;
    for (const [id, entry] of Object.entries(parsed)) {
      if (!isRecord(entry)) continue;
      const directory = asNonEmptyString(entry.directory) ?? defaultDirectory;
      const timeObj = isRecord(entry.time) ? entry.time : {};
      const tokensObj = isRecord(entry.tokens) ? entry.tokens : {};
      const cacheObj = isRecord(tokensObj.cache) ? tokensObj.cache : {};
      const record: SessionRecord = {
        id,
        projectID: asNonEmptyString(entry.projectID) ?? projectIdForDirectory(directory),
        directory,
        title: asNonEmptyString(entry.title) ?? 'New Session',
        agent: asNonEmptyString(entry.agent) ?? 'build',
        cost: isNumber(entry.cost) ? entry.cost : 0,
        tokens: {
          input: isNumber(tokensObj.input) ? tokensObj.input : 0,
          output: isNumber(tokensObj.output) ? tokensObj.output : 0,
          reasoning: isNumber(tokensObj.reasoning) ? tokensObj.reasoning : 0,
          cache: {
            read: isNumber(cacheObj.read) ? cacheObj.read : 0,
            write: isNumber(cacheObj.write) ? cacheObj.write : 0,
          },
        },
        time: {
          created: isNumber(timeObj.created) ? timeObj.created : Date.now(),
          updated: isNumber(timeObj.updated) ? timeObj.updated : Date.now(),
        },
      };
      const parentID = asNonEmptyString(entry.parentID);
      if (parentID) record.parentID = parentID;
      const subpath = asNonEmptyString(entry.subpath);
      if (subpath) record.subpath = subpath;
      const sessionFile = asNonEmptyString(entry.sessionFile);
      if (sessionFile) record.sessionFile = sessionFile;
      const modelRef = parseModelRef(entry.model);
      if (modelRef) record.model = modelRef;
      if (isRecord(entry.metadata)) record.metadata = toJsonObject(entry.metadata);
      const perms = parsePermissionRules(entry.permissions);
      if (perms) record.permissions = perms;
      if (isNumber(timeObj.viewed)) record.time.viewed = timeObj.viewed;
      if (isNumber(timeObj.archived)) record.time.archived = timeObj.archived;
      if (isNumber(timeObj.idle)) record.time.idle = timeObj.idle;
      if (entry.outcome === 'succeeded' || entry.outcome === 'failed' || entry.outcome === 'interrupted') {
        record.outcome = entry.outcome;
      }
      if (isRecord(entry.fork) && isString(entry.fork.sessionID)) {
        record.fork = { sessionID: entry.fork.sessionID };
        if (isRecord(entry.fork.boundary) && isString(entry.fork.boundary.messageID)) {
          record.fork.boundary = { messageID: entry.fork.boundary.messageID };
        }
      }
      if (isRecord(entry.share) && isString(entry.share.id)) {
        record.share = {
          id: entry.share.id,
          mode: entry.share.mode === 'auto' ? 'auto' : 'manual',
          time: isNumber(entry.share.time) ? entry.share.time : record.time.created,
        };
      }
      if (isRecord(entry.revert) && isString(entry.revert.messageID)) {
        record.revert = { messageID: entry.revert.messageID };
        if (isString(entry.revert.partID)) record.revert.partID = entry.revert.partID;
        if (isString(entry.revert.snapshot)) record.revert.snapshot = entry.revert.snapshot;
        if (Array.isArray(entry.revert.files)) {
          record.revert.files = entry.revert.files.filter(isRecord).map((f) => toJsonObject(f));
        }
      }
      records.set(id, record);
    }
  } catch {
    return;
  }
};

export const persistSessionIndex = (
  sessionsDir: string,
  indexPath: string,
  records: Map<string, SessionRecord>,
): void => {
  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
    const data: JsonObject = {};
    for (const [id, record] of records.entries()) {
      const timeEntry: JsonObject = {
        created: record.time.created,
        updated: record.time.updated,
      };
      if (record.time.viewed !== undefined) timeEntry.viewed = record.time.viewed;
      if (record.time.archived !== undefined) timeEntry.archived = record.time.archived;
      if (record.time.idle !== undefined) timeEntry.idle = record.time.idle;

      const serialized: JsonObject = {
        id: record.id,
        projectID: record.projectID,
        directory: record.directory,
        title: record.title,
        agent: record.agent,
        cost: record.cost,
        tokens: {
          input: record.tokens.input,
          output: record.tokens.output,
          reasoning: record.tokens.reasoning,
          cache: {
            read: record.tokens.cache.read,
            write: record.tokens.cache.write,
          },
        },
        time: timeEntry,
      };
      if (record.parentID) serialized.parentID = record.parentID;
      if (record.subpath) serialized.subpath = record.subpath;
      if (record.model) {
        const modelObj: JsonObject = { providerID: record.model.providerID, id: record.model.id };
        if (record.model.variant) modelObj.variant = record.model.variant;
        serialized.model = modelObj;
      }
      if (record.metadata) serialized.metadata = record.metadata;
      if (record.outcome) serialized.outcome = record.outcome;
      if (record.fork) serialized.fork = toJsonObject(record.fork);
      if (record.revert) serialized.revert = toJsonObject(record.revert);
      if (record.permissions) serialized.permissions = record.permissions.map((r) => ({ ...r }));
      if (record.sessionFile) serialized.sessionFile = record.sessionFile;
      if (record.share) serialized.share = { ...record.share };
      data[id] = serialized;
    }
    fs.writeFileSync(indexPath, JSON.stringify(data, null, 2));
  } catch {
    return;
  }
};

export const computeDirectoryGitDiff = async (directory: string): Promise<JsonObject[]> => {
  try {
    const [{ stdout }, { stdout: nameStatus }, { stdout: untracked }, { stdout: fullPatch }] = await Promise.all([
      execFileAsync('git', ['diff', 'HEAD', '-M', '--numstat'], { cwd: directory }),
      execFileAsync('git', ['diff', 'HEAD', '-M', '--name-status'], { cwd: directory }),
      execFileAsync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: directory }),
      execFileAsync('git', ['diff', 'HEAD', '-M'], { cwd: directory, maxBuffer: 64 * 1024 * 1024 }),
    ]);
    const patchByFile = splitGitPatch(fullPatch);
    const statusByFile = new Map<string, string>();
    for (const line of nameStatus.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const file = parts.length > 2 ? parts[2] : parts[1];
      if (!file) continue;
      statusByFile.set(file, parts[0]?.startsWith('A') ? 'added' : parts[0]?.startsWith('D') ? 'deleted' : 'modified');
    }
    const diffs: JsonObject[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [addStr, delStr, rawFile] = trimmed.split('\t');
      if (!rawFile) continue;
      const file = rawFile.includes(' => ')
        ? rawFile.replace(/\{[^{}]* => ([^{}]*)\}/, '$1').split(' => ').pop() ?? rawFile
        : rawFile;
      diffs.push({
        file,
        patch: patchByFile.get(file) ?? '',
        additions: Number.parseInt(addStr ?? '0', 10) || 0,
        deletions: Number.parseInt(delStr ?? '0', 10) || 0,
        status: statusByFile.get(file) ?? 'modified',
      });
    }
    for (const file of untracked.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const patch = await execFileAsync('git', ['diff', '--no-index', '--', '/dev/null', file], { cwd: directory, maxBuffer: 64 * 1024 * 1024 })
        .then(({ stdout: out }) => out)
        .catch((error: { stdout?: string }) => error.stdout ?? '');
      const additions = patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
      diffs.push({ file, patch, additions, deletions: 0, status: 'added' });
    }
    return diffs;
  } catch {
    return [];
  }
};

export const listSessionProjects = (
  defaultDirectory: string,
  records: Map<string, SessionRecord>,
): JsonObject[] => {
  const byId = new Map<string, JsonObject>();
  const defaultLoc = buildLocationInfo(defaultDirectory);
  const now = Date.now();
  byId.set(defaultLoc.project.id, {
    id: defaultLoc.project.id,
    canonical: defaultLoc.project.canonical,
    sandboxes: [],
    vcs: fs.existsSync(path.join(defaultLoc.project.canonical, '.git')) ? 'git' : undefined,
    time: { created: now, updated: now },
  });
  for (const record of records.values()) {
    if (!byId.has(record.projectID)) {
      byId.set(record.projectID, {
        id: record.projectID,
        canonical: record.directory,
        sandboxes: [],
        vcs: fs.existsSync(path.join(record.directory, '.git')) ? 'git' : undefined,
        time: { created: record.time.created, updated: record.time.updated },
      });
    }
  }
  return Array.from(byId.values());
};

export interface SessionStatsQuery {
  from?: number | undefined;
  to?: number | undefined;
  project?: string | undefined;
  timezone?: string | undefined;
  tools?: 'none' | 'summary' | 'detail' | undefined;
}

interface StatsTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

const emptyTokens = (): StatsTokens => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

const addUsage = (tokens: StatsTokens, usage: Usage | undefined): number => {
  if (!usage) return 0;
  tokens.input += usage.input;
  tokens.output += usage.output;
  tokens.reasoning += usage.reasoning ?? 0;
  tokens.cache.read += usage.cacheRead;
  tokens.cache.write += usage.cacheWrite;
  return usage.cost.total;
};

const mergeTokens = (target: StatsTokens, source: StatsTokens): void => {
  target.input += source.input;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.cache.read += source.cache.read;
  target.cache.write += source.cache.write;
};

const dayKey = (timestamp: number, timezone: string): string => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toISOString().slice(0, 10);
  }
};

export const computeSessionStats = (
  records: Map<string, SessionRecord>,
  readEntries: (record: SessionRecord) => SessionEntry[],
  query: SessionStatsQuery = {},
): JsonObject => {
  const to = query.to ?? Date.now();
  const timezone = query.timezone ?? 'UTC';
  let oldest = Number.POSITIVE_INFINITY;
  let prompts = 0;
  let steps = 0;
  let cost = 0;
  const tokens = emptyTokens();
  const activity = new Map<string, number>();
  const models = new Map<string, { providerID: string; id: string; steps: number; tokens: StatsTokens; cost: number }>();
  const toolUsage = new Map<string, { name: string; calls: number; succeeded: number; failed: number; durations: number[] }>();
  const toolStarts = new Map<string, { name: string; at: number }>();
  let activeSessions = 0;
  let activeSubagents = 0;

  for (const record of records.values()) {
    if (query.project && record.projectID !== query.project) continue;
    let recordActive = false;
    for (const entry of readEntries(record)) {
      const message = entry.type === 'message' ? entry.message : null;
      const timestamp = message && 'timestamp' in message
        ? message.timestamp
        : Date.parse(entry.timestamp);
      if (Number.isFinite(timestamp)) oldest = Math.min(oldest, timestamp);
      const inRange = Number.isFinite(timestamp)
        && timestamp >= (query.from ?? 0)
        && timestamp < to;
      if (entry.type === 'compaction' && inRange) {
        cost += addUsage(tokens, entry.usage);
        continue;
      }
      if (entry.type !== 'message' || !message || !inRange) continue;
      if (message.role === 'user') {
        prompts += 1;
        recordActive = true;
      } else if (message.role === 'assistant') {
        steps += 1;
        recordActive = true;
        const day = dayKey(timestamp, timezone);
        activity.set(day, (activity.get(day) ?? 0) + 1);
        const stepTokens = emptyTokens();
        const stepCost = addUsage(stepTokens, message.usage);
        cost += stepCost;
        mergeTokens(tokens, stepTokens);
        const providerID = message.provider || 'unknown';
        const modelID = message.model || 'unknown';
        const key = `${providerID}\0${modelID}`;
        const modelEntry = models.get(key) ?? {
          providerID,
          id: modelID,
          steps: 0,
          tokens: emptyTokens(),
          cost: 0,
        };
        modelEntry.steps += 1;
        modelEntry.cost += stepCost;
        mergeTokens(modelEntry.tokens, stepTokens);
        models.set(key, modelEntry);
        for (const part of message.content) {
          if (part.type === 'toolCall') {
            toolStarts.set(part.id, { name: part.name, at: timestamp });
          }
        }
      } else if (message.role === 'toolResult') {
        const name = message.toolName || 'unknown';
        const usage = toolUsage.get(name) ?? { name, calls: 0, succeeded: 0, failed: 0, durations: [] };
        usage.calls += 1;
        if (message.isError === true) usage.failed += 1;
        else usage.succeeded += 1;
        const callID = message.toolCallId;
        const started = toolStarts.get(callID);
        if (started) {
          usage.durations.push(Math.max(0, timestamp - started.at));
          toolStarts.delete(callID);
        }
        toolUsage.set(name, usage);
      }
    }
    if (recordActive) {
      activeSessions += 1;
      if (record.parentID) activeSubagents += 1;
    }
  }

  const activityList = [...activity.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, daySteps]) => ({ date, steps: daySteps }));
  let streak = 0;
  if (activityList.length > 0) {
    const days = new Set(activityList.map((day) => day.date));
    const lastDay = activityList[activityList.length - 1]?.date ?? '';
    let cursor = Date.parse(`${lastDay}T00:00:00Z`);
    while (days.has(new Date(cursor).toISOString().slice(0, 10))) {
      streak += 1;
      cursor -= 86_400_000;
    }
    const rangeEndDay = dayKey(to - 1, timezone);
    const gapDays = Math.round(
      (Date.parse(`${rangeEndDay}T00:00:00Z`) - Date.parse(`${lastDay}T00:00:00Z`)) / 86_400_000,
    );
    if (gapDays > 1) streak = 0;
  }

  const totals = {
    calls: [...toolUsage.values()].reduce((sum, tool) => sum + tool.calls, 0),
    succeeded: [...toolUsage.values()].reduce((sum, tool) => sum + tool.succeeded, 0),
    failed: [...toolUsage.values()].reduce((sum, tool) => sum + tool.failed, 0),
    unfinished: toolStarts.size,
  };
  const toolsMode = query.tools ?? 'summary';
  const tools: JsonObject = toolsMode === 'none'
    ? { mode: 'none' }
    : toolsMode === 'detail'
      ? {
          mode: 'detail',
          totals,
          usage: [...toolUsage.values()]
            .sort((a, b) => b.calls - a.calls)
            .map((tool) => {
              const sorted = [...tool.durations].sort((a, b) => a - b);
              const entry: JsonObject = {
                name: tool.name,
                calls: tool.calls,
                succeeded: tool.succeeded,
                failed: tool.failed,
                unfinished: 0,
              };
              if (sorted.length > 0) entry.durationP50 = sorted[Math.floor(sorted.length / 2)] ?? 0;
              return entry;
            }),
        }
      : { mode: 'summary', totals };

  return {
    range: {
      from: query.from ?? (Number.isFinite(oldest) ? oldest : to),
      to,
    },
    sessions: activeSessions,
    subagents: activeSubagents,
    prompts,
    steps,
    tokens: { ...tokens, cache: { ...tokens.cache } },
    cost,
    tools,
    activeDays: activityList.length,
    streak,
    activity: activityList,
    models: [...models.values()]
      .sort((a, b) => b.steps - a.steps)
      .map((model) => ({
        model: { providerID: model.providerID, id: model.id },
        steps: model.steps,
        tokens: { ...model.tokens, cache: { ...model.tokens.cache } },
        cost: model.cost,
      })),
  };
};

export const formatProjectedTranscript = (messages: ReadonlyArray<JsonObject>): string =>
  messages
    .map((m) => {
      if (m.type === 'user' && isString(m.text)) return `User: ${m.text}`;
      if (m.type === 'assistant' && Array.isArray(m.content)) {
        const txt = m.content
          .filter((p): p is JsonObject => isRecord(p) && p.type === 'text' && isString(p.text))
          .map((p) => String(p.text))
          .join('\n');
        return txt ? `Assistant: ${txt}` : '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

type EntryMessage = Extract<SessionEntry, { type: 'message' }>['message'];

const messageText = (message: EntryMessage): string => {
  if (!('content' in message)) return '';
  if (isString(message.content)) return message.content;
  return message.content
    .map((part) => ('text' in part && isString(part.text) ? part.text : ''))
    .join('\n');
};

export const computeContextUsage = (
  record: SessionRecord,
  entries: SessionEntry[],
  options: { limit: number; liveTokens?: number | null | undefined },
): JsonObject => {
  let compactionCount = 0;
  let lastUsage: Usage | null = null;
  let chatTokens = 0;
  let reasoningTokens = 0;
  let mediaCount = 0;
  let skillCount = 0;
  let agentCount = 0;
  const steps: JsonObject[] = [];
  const cacheSession = { input: 0, cacheRead: 0, cacheWrite: 0 };
  let seq = 0;
  for (const entry of entries) {
    seq += 1;
    if (entry.type === 'compaction') compactionCount += 1;
    if (entry.type === 'custom' && entry.customType === 'openchamber-user-meta') {
      const data = isRecord(entry.data) ? entry.data : {};
      const payload = isRecord(data.payload) ? data.payload : {};
      if (Array.isArray(payload.skills)) skillCount += payload.skills.length;
      if (Array.isArray(payload.agents)) agentCount += payload.agents.length;
      if (Array.isArray(payload.files)) {
        mediaCount += payload.files.filter(
          (file) => isRecord(file) && isString(file.mime) && file.mime.startsWith('image/'),
        ).length;
      }
    }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role === 'user' || message.role === 'toolResult' || message.role === 'assistant') {
      chatTokens += estimateTokens(messageText(message));
    }
    if (message.role === 'assistant') {
      const usage = message.usage;
      lastUsage = usage;
      reasoningTokens += usage.reasoning ?? 0;
      cacheSession.input += usage.input;
      cacheSession.cacheRead += usage.cacheRead;
      cacheSession.cacheWrite += usage.cacheWrite;
      const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
      steps.push({
        seq,
        messageID: entry.id,
        prompt,
        input: usage.input,
        output: usage.output,
        reasoning: usage.reasoning ?? 0,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        delta: prompt,
        label: message.model || 'assistant',
      });
    }
  }
  const measured = options.liveTokens ?? (lastUsage ? lastUsage.totalTokens : chatTokens);
  const buckets: JsonObject[] = [
    { id: 'chat', tokens: chatTokens, count: steps.length, items: [] },
  ];
  if (reasoningTokens > 0) buckets.push({ id: 'reasoning', tokens: reasoningTokens, count: steps.length, items: [] });
  if (mediaCount > 0) buckets.push({ id: 'media', tokens: 0, count: mediaCount, items: [] });
  if (skillCount > 0) buckets.push({ id: 'skills', tokens: 0, count: skillCount, items: [] });
  if (agentCount > 0) buckets.push({ id: 'agents', tokens: 0, count: agentCount, items: [] });
  if (compactionCount > 0) buckets.push({ id: 'compaction', tokens: 0, count: compactionCount, items: [] });
  const window: JsonObject = {
    measured,
    limit: options.limit,
    lastOutput: lastUsage?.output ?? 0,
    lastReasoning: lastUsage?.reasoning ?? 0,
  };
  if (record.model) window.model = { providerID: record.model.providerID, id: record.model.id };
  return {
    sessionID: record.id,
    throughSeq: seq,
    compacted: compactionCount > 0,
    compactionCount,
    estimatedTotal: measured,
    window,
    cache: {
      last: {
        input: lastUsage?.input ?? 0,
        cacheRead: lastUsage?.cacheRead ?? 0,
        cacheWrite: lastUsage?.cacheWrite ?? 0,
      },
      session: cacheSession,
      misses: 0,
    },
    media: { count: mediaCount, bytes: 0 },
    prompt: { source: 'estimated', system: [], tools: [] },
    buckets,
    steps,
  };
};

export const computeContextRaw = (
  record: SessionRecord,
  entries: SessionEntry[],
): JsonObject => {
  const parts: JsonObject[] = [];
  let seq = 0;
  let measuredPrompt = 0;
  for (const entry of entries) {
    seq += 1;
    if (entry.type !== 'message') continue;
    const message = entry.message;
    const role = message.role === 'assistant'
      ? 'assistant'
      : (message.role === 'toolResult' ? 'tool' : 'user');
    const text = messageText(message);
    if (!text) continue;
    measuredPrompt += estimateTokens(text);
    parts.push({
      slot: 'messages',
      role,
      label: role,
      chars: text.length,
      tokens: estimateTokens(text),
      text,
    });
  }
  const raw: JsonObject = {
    sessionID: record.id,
    throughSeq: seq,
    source: 'estimated',
    measuredPrompt,
    parts,
  };
  if (record.model) raw.model = { providerID: record.model.providerID, id: record.model.id };
  return raw;
};
