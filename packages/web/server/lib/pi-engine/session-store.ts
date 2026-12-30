import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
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

export interface PromptPayloadResult {
  promptText: string;
  images: ImageContent[];
  userPayload: JsonObject;
}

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

export const computeSessionStats = (
  records: Map<string, SessionRecord>,
  readEntries: (record: SessionRecord) => SessionEntry[],
): JsonObject => {
  let prompts = 0;
  let steps = 0;
  let cost = 0;
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  for (const record of records.values()) {
    cost += record.cost;
    tokens.input += record.tokens.input;
    tokens.output += record.tokens.output;
    tokens.reasoning += record.tokens.reasoning;
    tokens.cache.read += record.tokens.cache.read;
    tokens.cache.write += record.tokens.cache.write;
    for (const entry of readEntries(record)) {
      if (entry.type === 'message') {
        if (entry.message.role === 'user') prompts++;
        if (entry.message.role === 'assistant') steps++;
      }
    }
  }
  return {
    range: { from: 0, to: Date.now() },
    sessions: records.size,
    subagents: Array.from(records.values()).filter((r) => Boolean(r.parentID)).length,
    prompts,
    steps,
    tokens,
    cost,
    tools: {},
    activeDays: 1,
    streak: 1,
    activity: [],
    models: [],
  };
};

export const buildPromptPayload = (
  _extraInstructions: Map<string, string> | undefined,
  body: JsonObject,
): PromptPayloadResult => {
  const rawText = isString(body.text) ? body.text : '';
  const images: ImageContent[] = [];
  const fileContextChunks: string[] = [];
  const normalizedFiles: JsonObject[] = [];

  if (Array.isArray(body.files)) {
    for (const file of body.files) {
      if (!isRecord(file)) continue;
      let mime = asNonEmptyString(file.mime) ?? 'application/octet-stream';
      let data = asNonEmptyString(file.data);
      const name = asNonEmptyString(file.name) ?? asNonEmptyString(file.filename);
      const uri = asNonEmptyString(file.uri) ?? asNonEmptyString(file.url);
      let source: JsonObject = isRecord(file.source) ? toJsonObject(file.source) : { type: 'inline' };
      if (uri) {
        const dataMatch = uri.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/s);
        if (dataMatch) {
          if (dataMatch[1]) mime = dataMatch[1];
          data = dataMatch[2] ?? '';
          source = { type: 'inline' };
        } else if (!isRecord(file.source)) {
          source = { type: 'uri', uri };
        }
      }
      const normalizedFile: JsonObject = { mime, source };
      if (data !== null) normalizedFile.data = data;
      if (name) normalizedFile.name = name;
      normalizedFiles.push(normalizedFile);

      if (data && mime.startsWith('image/')) {
        images.push({ type: 'image', data, mimeType: mime });
      } else if (data && mime.startsWith('text/')) {
        try {
          const decoded = Buffer.from(data, 'base64').toString('utf8');
          fileContextChunks.push(`<file name="${name ?? 'file'}">\n${decoded}\n</file>`);
        } catch {
          continue;
        }
      }
    }
  }

  const promptText = [rawText, ...fileContextChunks].filter((part) => part.length > 0).join('\n\n');
  const userPayload: JsonObject = { text: rawText };
  if (normalizedFiles.length > 0) userPayload.files = normalizedFiles;
  if (Array.isArray(body.agents) && body.agents.length > 0) userPayload.agents = body.agents;
  if (Array.isArray(body.skills) && body.skills.length > 0) userPayload.skills = body.skills;
  if (isRecord(body.metadata)) userPayload.metadata = toJsonObject(body.metadata);
  return { promptText, images, userPayload };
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
