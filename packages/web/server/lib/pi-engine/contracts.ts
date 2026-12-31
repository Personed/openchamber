import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VERSION as PI_CODING_AGENT_VERSION } from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import type { Request } from '../shared/http-contracts.js';
import { decodeDirectoryHeader } from '../shared/directory-header.js';
import { asNonEmptyString, isBoolean, isNumber, isRecord, isString } from '../shared/object-guards.js';

export { PI_CODING_AGENT_VERSION };

export const toJsonValue = <Value>(value: Value): JsonValue => {
  if (value === null) return null;
  if (isString(value)) return value;
  if (isNumber(value)) return value;
  if (isBoolean(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (isRecord(value)) {
    const obj: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) obj[key] = toJsonValue(entry);
    }
    return obj;
  }
  return String(value);
};

export const toJsonObject = <Value>(value: Value): JsonObject => {
  if (!isRecord(value)) return {};
  const obj: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) obj[key] = toJsonValue(entry);
  }
  return obj;
};

let idCounter = 0;

export const nextEngineId = (prefix: string): string => {
  idCounter = (idCounter + 1) % 0xffffff;
  const timeHex = Date.now().toString(16).padStart(12, '0');
  const seqHex = idCounter.toString(16).padStart(6, '0');
  const randHex = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${timeHex}${seqHex}${randHex}`;
};

export const eventIdForMessageID = (messageID: string): string =>
  messageID.startsWith('msg_') ? `evt_${messageID.slice(4)}` : nextEngineId('evt');

export const OPENCHAMBER_TOOL_FILES_KEY = 'openchamberToolFiles';

export const projectIdForDirectory = (directory: string): string => {
  const normalized = path.resolve(directory);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
  return `prj_${hash}`;
};

export const resolveDirectoryFromRequest = (req: Request, fallbackDirectory: string): string => {
  const headerRaw = asNonEmptyString(req.headers?.['x-opencode-directory']);
  if (headerRaw) {
    const encodingHeader = req.headers?.['x-opencode-directory-encoding'];
    const decodedHeader = decodeDirectoryHeader(headerRaw, encodingHeader);
    if (decodedHeader) return path.resolve(decodedHeader);
  }

  const query = req.query;
  const location = query?.location;
  if (isRecord(location) && isString(location.directory) && location.directory.trim()) {
    return path.resolve(location.directory.trim());
  }
  if (isString(query?.directory) && query.directory.trim()) {
    return path.resolve(query.directory.trim());
  }
  return path.resolve(fallbackDirectory);
};

export const canonicalizeDirectory = (directory: string): string => {
  const resolved = path.resolve(directory);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

export interface PiEngineLocation {
  directory: string;
  project: {
    id: string;
    directory: string;
    canonical: string;
  };
}

export const buildLocationInfo = (directory: string): PiEngineLocation => {
  const resolved = path.resolve(directory);
  const canonical = canonicalizeDirectory(resolved);
  return {
    directory: resolved,
    project: {
      id: projectIdForDirectory(canonical),
      directory: resolved,
      canonical,
    },
  };
};

export interface PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

export interface SessionWireModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface TokenUsagePayload {
  input: number;
  output: number;
  reasoning: number;
  cache: {
    read: number;
    write: number;
  };
}

export const ZERO_TOKENS: TokenUsagePayload = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

export interface SessionRecord {
  id: string;
  parentID?: string;
  fork?: {
    sessionID: string;
    boundary?: {
      messageID: string;
    };
  };
  projectID: string;
  directory: string;
  subpath?: string;
  title: string;
  agent: string;
  model?: SessionWireModelRef;
  cost: number;
  tokens: TokenUsagePayload;
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  time: {
    created: number;
    updated: number;
    busy?: number;
    idle?: number;
    viewed?: number;
    archived?: number;
  };
  metadata?: JsonObject;
  permissions?: PermissionRule[];
  revert?: {
    messageID: string;
    partID?: string;
    snapshot?: string;
    files?: JsonObject[];
  };
  sessionFile?: string;
  share?: { id: string; mode: 'manual' | 'auto'; time: number };
}

export const CONVERSATION_REVERT_MARKER = 'openchamber:conversation-revert:v1';

export const toWireSessionRevert = (revert: NonNullable<SessionRecord['revert']>): JsonObject => {
  const revertObj: JsonObject = { messageID: revert.messageID };
  if (revert.partID) revertObj.partID = revert.partID;
  if (revert.snapshot) revertObj.snapshot = revert.snapshot;
  if (revert.files) revertObj.files = revert.files;
  return revertObj;
};

export const toWireSessionInfo = (record: SessionRecord): JsonObject => {
  const timeObj: JsonObject = {
    created: record.time.created,
    updated: record.time.updated,
  };
  if (record.time.busy !== undefined) timeObj.busy = record.time.busy;
  if (record.time.idle !== undefined) timeObj.idle = record.time.idle;
  if (record.time.viewed !== undefined) timeObj.viewed = record.time.viewed;
  if (record.time.archived !== undefined) timeObj.archived = record.time.archived;

  const info: JsonObject = {
    id: record.id,
    projectID: record.projectID,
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
    time: timeObj,
    title: record.title,
    agent: record.agent,
    location: {
      directory: record.directory,
    },
  };

  if (record.parentID) info.parentID = record.parentID;
  if (record.fork) {
    const forkObj: JsonObject = { sessionID: record.fork.sessionID };
    if (record.fork.boundary) {
      forkObj.boundary = { messageID: record.fork.boundary.messageID };
    }
    info.fork = forkObj;
  }
  if (record.subpath) info.subpath = record.subpath;
  if (record.model) {
    const modelObj: JsonObject = { providerID: record.model.providerID, id: record.model.id };
    if (record.model.variant !== undefined) modelObj.variant = record.model.variant;
    info.model = modelObj;
  }
  if (record.outcome) info.outcome = record.outcome;
  if (record.metadata) info.metadata = record.metadata;
  if (record.permissions) {
    info.permissions = record.permissions.map((rule) => ({
      action: rule.action,
      resource: rule.resource,
      effect: rule.effect,
    }));
  }
  if (record.revert) info.revert = toWireSessionRevert(record.revert);
  if (record.share) info.share = { ...record.share };
  return info;
};

export const PI_COMPAT_OPENCODE_VERSION = '2.6.6';

export const toWireSessionCreatedEvent = (record: SessionRecord): JsonObject => {
  const out: JsonObject = {
    sessionID: record.id,
    projectID: record.projectID,
    location: { directory: record.directory },
    title: record.title,
    agent: record.agent,
  };
  if (record.parentID) out.parentID = record.parentID;
  if (record.subpath) out.subpath = record.subpath;
  if (record.model) {
    const modelObj: JsonObject = { providerID: record.model.providerID, id: record.model.id };
    if (record.model.variant !== undefined) modelObj.variant = record.model.variant;
    out.model = modelObj;
  }
  if (record.metadata) out.metadata = record.metadata;
  if (record.permissions) {
    out.permissions = record.permissions.map((rule) => ({
      action: rule.action,
      resource: rule.resource,
      effect: rule.effect,
    }));
  }
  return out;
};

export interface PiEngineEvent {
  id: string;
  created: number;
  type: string;
  location?: { directory: string };
  durable?: {
    aggregateID: string;
    seq: number;
    version: number;
  };
  data: JsonObject;
  metadata?: JsonObject;
}

export type PiToolExecutor = (
  input: JsonObject,
  context: {
    sessionID: string;
    directory: string;
    messageID?: string;
    callID?: string;
    onProgress?: (metadata: JsonObject) => void;
  },
) => Promise<JsonValue>;
