import crypto from 'node:crypto';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { toJsonObject, type SessionWireModelRef } from './contracts.js';
import { mapPiStopReason, mapPiToolNameToWire, parseProviderError, piUsageToTokens, stripToolFilesFromMetadata, toolFilesFromDetails } from './events.js';

export interface StoredBlob {
  id: string;
  data: Buffer;
  mime: string;
  name?: string | undefined;
  created: number;
}

export interface UserTextAndFiles {
  text: string;
  files: JsonObject[];
}

export interface PaginatedMessagesResult {
  data: JsonObject[];
  cursor: {
    previous: string | null;
    next: string | null;
  };
}

export class PiBlobStore {
  private readonly blobs = new Map<string, StoredBlob>();

  put(data: Buffer, mime: string, name?: string): string {
    const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);
    const id = `blob_${hash}`;
    if (!this.blobs.has(id)) {
      const entry: StoredBlob = {
        id,
        data,
        mime,
        created: Date.now(),
      };
      if (name !== undefined) entry.name = name;
      this.blobs.set(id, entry);
    }
    return id;
  }

  putBase64(base64: string, mime: string, name?: string): string {
    const buf = Buffer.from(base64, 'base64');
    return this.put(buf, mime, name);
  }

  get(blobID: string): StoredBlob | undefined {
    return this.blobs.get(blobID);
  }

  list(): StoredBlob[] {
    return Array.from(this.blobs.values());
  }

  remove(blobID: string): boolean {
    return this.blobs.delete(blobID);
  }
}

const parseTimestampMs = (value: string | number | undefined): number => {
  if (isNumber(value) && Number.isFinite(value)) return value;
  if (isString(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
};

const extractUserTextAndFiles = (
  content: string | ReadonlyArray<TextContent | ImageContent>,
): UserTextAndFiles => {
  if (isString(content)) {
    return { text: content, files: [] };
  }
  const textParts: string[] = [];
  const files: JsonObject[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      textParts.push(part.text);
    } else if (part.type === 'image') {
      files.push({
        data: part.data,
        mime: part.mimeType,
        source: { type: 'inline' },
      });
    }
  }
  return { text: textParts.join('\n'), files };
};

const extractCustomText = (
  content: string | ReadonlyArray<TextContent | ImageContent>,
): string => {
  if (isString(content)) return content;
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === 'text') parts.push(item.text);
  }
  return parts.join('\n');
};

const convertToolResultParts = (
  content: ReadonlyArray<TextContent | ImageContent>,
  blobStore: PiBlobStore,
): JsonObject[] => {
  const out: JsonObject[] = [];
  for (const item of content) {
    if (item.type === 'text') {
      out.push({ type: 'text', text: item.text });
    } else if (item.type === 'image') {
      const blobID = blobStore.putBase64(item.data, item.mimeType);
      out.push({
        type: 'file',
        uri: `/api/experimental/blob/${encodeURIComponent(blobID)}/content`,
        mime: item.mimeType,
      });
    }
  }
  if (out.length === 0) {
    out.push({ type: 'text', text: '' });
  }
  return out;
};

const buildToolPartFromCall = (call: ToolCall, created: number, seenToolIds: Set<string>): JsonObject => {
  let id = call.id;
  for (let suffix = 2; seenToolIds.has(id); suffix += 1) {
    id = `${call.id}#${suffix}`;
  }
  seenToolIds.add(id);
  return {
  type: 'tool',
  id,
  name: mapPiToolNameToWire(call.name),
  executed: true,
  state: {
    status: 'running',
    input: toJsonObject(call.arguments),
  },
  time: {
    created,
  },
  };
};

const applyToolResultToPart = (
  toolPart: JsonObject,
  result: ToolResultMessage,
  blobStore: PiBlobStore,
): void => {
  const prevState = isRecord(toolPart.state) ? toolPart.state : {};
  const input = isRecord(prevState.input) ? toJsonObject(prevState.input) : {};
  const content = convertToolResultParts(result.content, blobStore);
  const details = isRecord(result.details) ? toJsonObject(result.details) : undefined;
  content.push(...toolFilesFromDetails(details));
  const metadata = stripToolFilesFromMetadata(details);
  const timeObj = isRecord(toolPart.time) ? toolPart.time : { created: result.timestamp };
  timeObj.completed = result.timestamp;
  if (isNumber(result.durationMs)) {
    timeObj.ran = Math.max(0, result.timestamp - result.durationMs);
  }
  toolPart.time = timeObj;

  if (result.isError) {
    const errorText = content
      .map((item) => (isString(item.text) ? item.text : ''))
      .join('\n')
      .trim() || 'Tool execution failed';
    const nextState: JsonObject = {
      status: 'error',
      input,
      error: {
        type: 'ToolExecutionError',
        message: errorText,
      },
      content,
    };
    if (metadata) nextState.metadata = metadata;
    toolPart.state = nextState;
  } else {
    const nextState: JsonObject = {
      status: 'completed',
      input,
      content,
    };
    if (metadata) nextState.metadata = metadata;
    toolPart.state = nextState;
  }
};

const projectAssistantMessage = (
  id: string,
  msg: AssistantMessage,
  agent: string,
  variant: string | undefined,
  toolPartsByCallId: Map<string, JsonObject>,
  seenToolIds: Set<string>,
): JsonObject => {
  const created = msg.timestamp || Date.now();
  const content: JsonObject[] = [];

  for (const part of msg.content) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text });
    } else if (part.type === 'thinking') {
      content.push({
        type: 'reasoning',
        text: part.thinking,
        time: { created, completed: created + (msg.durationMs ?? 0) },
      });
    } else if (part.type === 'toolCall') {
      const toolPart = buildToolPartFromCall(part, created, seenToolIds);
      toolPartsByCallId.set(part.id, toolPart);
      content.push(toolPart);
    }
  }

  const tokens = piUsageToTokens(msg.usage);
  const modelObj: JsonObject = {
    providerID: String(msg.provider),
    id: msg.model,
  };
  const effectiveVariant = msg.thinkingLevel && msg.thinkingLevel !== 'off'
    ? msg.thinkingLevel
    : variant;
  if (effectiveVariant) {
    modelObj.variant = effectiveVariant;
  }

  const completed = msg.durationMs !== undefined ? created + msg.durationMs : created;
  const wire: JsonObject = {
    id,
    type: 'assistant',
    agent,
    model: modelObj,
    content,
    time: {
      created,
      firstToken: created,
      streamed: completed,
      completed,
    },
    finish: mapPiStopReason(msg.stopReason),
    cost: msg.usage?.cost?.total ?? 0,
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cache: {
        read: tokens.cache.read,
        write: tokens.cache.write,
      },
    },
  };

  if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
    wire.error = parseProviderError(
      msg.errorMessage || (msg.stopReason === 'aborted' ? 'Aborted' : 'Request failed'),
      msg.stopReason === 'aborted' ? 'MessageAbortedError' : 'ProviderError',
    );
  }
  return wire;
};

export interface ProjectMessagesOptions {
  entries: ReadonlyArray<SessionEntry>;
  defaultAgent: string;
  defaultModel?: SessionWireModelRef;
  blobStore: PiBlobStore;
  entryMessageIds?: Map<string, string>;
}

export const projectEntriesToWireMessages = (options: ProjectMessagesOptions): JsonObject[] => {
  const result: JsonObject[] = [];
  const toolPartsByCallId = new Map<string, JsonObject>();
  const seenToolIds = new Set<string>();
  const assistantMetaRename = new Map<JsonObject, 'snapshot' | 'end'>();
  let currentAgent = options.defaultAgent;
  let currentVariant = options.defaultModel?.variant;
  let seenCompactionTimestamp = -1;
  let pendingUserMeta: JsonObject | null = null;
  let pendingAssistantMetaID: string | null = null;
  const pendingSnapshotsByAssistantID = new Map<string, JsonObject>();
  const pendingErrorsByAssistantID = new Map<string, JsonObject>();
  const pendingShellMetas: JsonObject[] = [];

  for (let entryIndex = 0; entryIndex < options.entries.length; entryIndex += 1) {
    const entry = options.entries[entryIndex];
    if (!entry) continue;
    const created = parseTimestampMs(entry.timestamp);
    const monotonicId = `msg_${Math.max(0, Math.floor(created)).toString(16).padStart(12, '0')}_${entryIndex.toString(16).padStart(4, '0')}_${entry.id}`;
    const wireId = options.entryMessageIds?.get(entry.id) ?? monotonicId;

    if (entry.type === 'thinking_level_change') {
      currentVariant = entry.thinkingLevel && entry.thinkingLevel !== 'off'
        ? entry.thinkingLevel
        : undefined;
      continue;
    }

    if (entry.type === 'compaction') {
      seenCompactionTimestamp = created;
      const compactionDetails = isRecord(entry.details) ? entry.details : null;
      const compactionMsg: JsonObject = {
        id: (compactionDetails ? asNonEmptyString(compactionDetails.openchamberMessageID) : null) ?? wireId,
        type: 'compaction',
        time: { created },
        status: 'completed',
        reason: entry.fromHook ? 'auto' : 'manual',
        summary: entry.summary,
      };
      if (entry.usage) {
        const tokens = piUsageToTokens(entry.usage);
        compactionMsg.cost = entry.usage.cost?.total ?? 0;
        compactionMsg.tokens = {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cache: {
            read: tokens.cache.read,
            write: tokens.cache.write,
          },
        };
      }
      result.push(compactionMsg);
      continue;
    }

    if (entry.type === 'custom' && entry.customType === 'openchamber-agent' && isRecord(entry.data) && isString(entry.data.agent)) {
      currentAgent = entry.data.agent;
      continue;
    }

    if (entry.type === 'custom' && entry.customType === 'openchamber-user-meta' && isRecord(entry.data)) {
      pendingUserMeta = toJsonObject(entry.data);
      continue;
    }

    if (entry.type === 'custom' && entry.customType === 'openchamber-assistant-meta' && isRecord(entry.data)) {
      const metaId = asNonEmptyString(entry.data.id) ?? undefined;
      const snapshot = isRecord(entry.data.snapshot) ? toJsonObject(entry.data.snapshot) : undefined;
      const errorBody = asNonEmptyString(entry.data.errorResponseBody) ?? undefined;
      const errorStatus = isNumber(entry.data.errorStatus) ? entry.data.errorStatus : undefined;
      const capturedError = errorBody
        ? parseProviderError(
          errorBody,
          'ProviderError',
          errorStatus === undefined ? undefined : { status: errorStatus, body: errorBody },
        )
        : undefined;
      const named = metaId
        ? result.find((candidate) => candidate.type === 'assistant' && candidate.id === metaId)
        : undefined;
      if (named) {
        if (snapshot) named.snapshot = snapshot;
        if (capturedError) named.error = capturedError;
      } else {
        let lastAssistant: JsonObject | undefined;
        for (let idx = result.length - 1; idx >= 0; idx -= 1) {
          const candidate = result[idx];
          if (candidate && candidate.type === 'assistant') { lastAssistant = candidate; break; }
        }
        if (lastAssistant && assistantMetaRename.get(lastAssistant) === undefined) {
          if (metaId) {
            lastAssistant.id = metaId;
            assistantMetaRename.set(lastAssistant, snapshot ? 'snapshot' : 'end');
          }
          if (snapshot) lastAssistant.snapshot = snapshot;
          if (capturedError) lastAssistant.error = capturedError;
        } else if (metaId && (snapshot || capturedError)) {
          if (snapshot) pendingSnapshotsByAssistantID.set(metaId, snapshot);
          if (capturedError) pendingErrorsByAssistantID.set(metaId, capturedError);
        } else if (metaId) {
          pendingAssistantMetaID = metaId;
        }
      }
      continue;
    }

    if (entry.type === 'custom' && entry.customType === 'openchamber-shell-meta' && isRecord(entry.data)) {
      pendingShellMetas.push(toJsonObject(entry.data));
      continue;
    }

    if (entry.type === 'custom' && entry.customType === 'openchamber-location-switched' && isRecord(entry.data)) {
      const directory = asNonEmptyString(entry.data.directory);
      if (directory) {
        const moved: JsonObject = {
          id: asNonEmptyString(entry.data.id) ?? wireId,
          type: 'location-switched',
          time: { created },
          location: { directory },
        };
        const previousDirectory = asNonEmptyString(entry.data.previousDirectory);
        if (previousDirectory) moved.previous = { location: { directory: previousDirectory } };
        result.push(moved);
        const environment = isRecord(entry.data.environment) ? entry.data.environment : null;
        result.push({
          id: (environment ? asNonEmptyString(environment.id) : null) ?? `${moved.id}-environment`,
          type: 'system',
          time: { created },
          text: (environment ? asNonEmptyString(environment.text) : null)
            ?? `The environment you are running in is now:\n<env>\n  Working directory: ${directory}\n</env>`,
          description: 'Instructions updated: core/environment',
          metadata: { notice: 'instructions', instructionSources: ['core/environment'] },
        });
      }
      continue;
    }

    if (entry.type === 'custom_message') {
      const text = extractCustomText(entry.content);
      if (entry.customType === 'openchamber-system') {
        result.push({
          id: wireId,
          type: 'system',
          time: { created },
          text,
        });
      } else if (entry.customType === 'openchamber-synthetic') {
        const det = isRecord(entry.details) ? entry.details : null;
        const projected: JsonObject = {
          id: (det ? asNonEmptyString(det.id) : null) ?? wireId,
          type: 'synthetic',
          time: { created },
          text,
        };
        const desc = det ? asNonEmptyString(det.description) : null;
        if (desc) projected.description = desc;
        if (det && isRecord(det.metadata)) projected.metadata = toJsonObject(det.metadata);
        result.push(projected);
      } else if (entry.display !== false) {
        result.push({
          id: wireId,
          type: 'synthetic',
          time: { created },
          text,
        });
      }
      continue;
    }

    if (entry.type !== 'message') continue;
    const msg = entry.message;

    if (msg.role === 'user') {
      const extracted = extractUserTextAndFiles(msg.content);
      const meta = pendingUserMeta;
      pendingUserMeta = null;
      const metaPayload = meta && isRecord(meta.payload) ? meta.payload : null;
      const userId = meta && isString(meta.id) && meta.id ? meta.id : wireId;
      const userText = metaPayload && isString(metaPayload.text) ? metaPayload.text : extracted.text;
      const userWire: JsonObject = {
        id: userId,
        type: 'user',
        time: { created: msg.timestamp || created },
        text: userText,
      };
      if (metaPayload && Array.isArray(metaPayload.files) && metaPayload.files.length > 0) {
        userWire.files = metaPayload.files;
      } else if (extracted.files.length > 0) {
        userWire.files = extracted.files;
      }
      if (metaPayload && Array.isArray(metaPayload.agents) && metaPayload.agents.length > 0) {
        userWire.agents = metaPayload.agents;
      }
      if (metaPayload && Array.isArray(metaPayload.skills) && metaPayload.skills.length > 0) {
        userWire.skills = metaPayload.skills;
      }
      if (metaPayload && isRecord(metaPayload.metadata)) {
        userWire.metadata = toJsonObject(metaPayload.metadata);
      }
      result.push(userWire);
      continue;
    }

    if (msg.role === 'assistant') {
      const assistantID = pendingAssistantMetaID ?? wireId;
      const namedByPendingMeta = pendingAssistantMetaID !== null;
      pendingAssistantMetaID = null;
      const projected = projectAssistantMessage(assistantID, msg, currentAgent, currentVariant, toolPartsByCallId, seenToolIds);
      if (namedByPendingMeta) assistantMetaRename.set(projected, 'end');
      const pendingSnapshot = pendingSnapshotsByAssistantID.get(assistantID);
      if (pendingSnapshot) {
        projected.snapshot = pendingSnapshot;
        pendingSnapshotsByAssistantID.delete(assistantID);
      }
      const pendingError = pendingErrorsByAssistantID.get(assistantID);
      if (pendingError) {
        projected.error = pendingError;
        pendingErrorsByAssistantID.delete(assistantID);
      }
      result.push(projected);
      continue;
    }

    if (msg.role === 'toolResult') {
      const targetPart = toolPartsByCallId.get(msg.toolCallId);
      if (targetPart) {
        applyToolResultToPart(targetPart, msg, options.blobStore);
      }
      continue;
    }

    if (msg.role === 'bashExecution') {
      const outputText = msg.output ?? '';
      let shellMetaIndex = pendingShellMetas.findIndex((meta) => meta.command === msg.command);
      if (shellMetaIndex < 0 && pendingShellMetas.length > 0) shellMetaIndex = 0;
      const shellMeta = shellMetaIndex >= 0 ? pendingShellMetas.splice(shellMetaIndex, 1)[0] : undefined;
      const shellWire: JsonObject = {
        id: (shellMeta ? asNonEmptyString(shellMeta.messageID) : null) ?? wireId,
        type: 'shell',
        time: { created: msg.timestamp || created, completed: msg.timestamp || created },
        shellID: (shellMeta ? asNonEmptyString(shellMeta.shellID) : null) ?? wireId,
        command: msg.command,
        status: msg.cancelled ? 'killed' : 'exited',
        output: {
          output: outputText,
          cursor: outputText.length,
          size: outputText.length,
          truncated: Boolean(msg.truncated),
        },
      };
      if (msg.exitCode !== undefined) {
        shellWire.exit = msg.exitCode;
      }
      result.push(shellWire);
      continue;
    }

    if (msg.role === 'compactionSummary') {
      if (Math.abs((msg.timestamp || created) - seenCompactionTimestamp) > 1000) {
        result.push({
          id: wireId,
          type: 'compaction',
          time: { created: msg.timestamp || created },
          status: 'completed',
          reason: 'manual',
          summary: msg.summary,
        });
      }
      continue;
    }

    if (msg.role === 'custom') {
      const text = extractCustomText(msg.content);
      if (msg.customType === 'openchamber-system') {
        result.push({
          id: wireId,
          type: 'system',
          time: { created: msg.timestamp || created },
          text,
        });
      } else if (msg.display !== false) {
        result.push({
          id: wireId,
          type: 'synthetic',
          time: { created: msg.timestamp || created },
          text,
        });
      }
    }
  }

  return result;
};

export interface PaginateMessagesQuery {
  limit?: number | undefined;
  cursor?: string | undefined;
  order?: 'asc' | 'desc' | undefined;
}

const decodeMessageCursor = (
  rawCursor: string | undefined,
): { id: string; order?: 'asc' | 'desc' } | null => {
  if (!rawCursor) return null;
  if (rawCursor.startsWith('before:')) {
    return { id: rawCursor.slice(7) };
  }
  try {
    const decoded = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
    if (isRecord(decoded) && isString(decoded.id)) {
      const order = decoded.order === 'asc' || decoded.order === 'desc' ? decoded.order : undefined;
      return order ? { id: decoded.id, order } : { id: decoded.id };
    }
  } catch {
    void 0;
  }
  return { id: rawCursor };
};

const encodeMessageCursor = (id: string, order: 'asc' | 'desc', direction: 'next' | 'previous'): string =>
  Buffer.from(JSON.stringify({ id, order, direction })).toString('base64url');

export const paginateProjectedMessages = (
  messages: ReadonlyArray<JsonObject>,
  query: PaginateMessagesQuery,
): PaginatedMessagesResult => {
  const total = messages.length;
  const limit = Math.max(1, Math.min(200, query.limit ?? 50));
  if (total === 0) {
    return { data: [], cursor: { previous: null, next: null } };
  }

  const parsedCursor = decodeMessageCursor(query.cursor);
  const order: 'asc' | 'desc' = query.order ?? parsedCursor?.order ?? 'desc';
  const ordered = order === 'desc' ? [...messages].reverse() : messages;

  let start = 0;
  if (parsedCursor) {
    const idx = ordered.findIndex((m) => m.id === parsedCursor.id);
    if (idx !== -1) {
      start = idx + 1;
    } else if (/^\d+$/.test(parsedCursor.id)) {
      start = Math.max(0, Math.min(total, Number.parseInt(parsedCursor.id, 10)));
    }
  }

  const end = Math.min(total, start + limit);
  const sliced = ordered.slice(start, end);
  const firstId = sliced[0]?.id;
  const lastId = sliced[sliced.length - 1]?.id;
  const previous = start > 0 && isString(firstId) ? encodeMessageCursor(firstId, order, 'previous') : null;
  const next = end < total && isString(lastId) ? encodeMessageCursor(lastId, order, 'next') : null;

  return {
    data: sliced,
    cursor: {
      previous,
      next,
    },
  };
};

export const extractSessionAssets = (
  messages: ReadonlyArray<JsonObject>,
): JsonObject[] => {
  const assets: JsonObject[] = [];
  for (const msg of messages) {
    if (msg.type === 'user' && Array.isArray(msg.files)) {
      for (let i = 0; i < msg.files.length; i++) {
        const file = msg.files[i];
        if (!isRecord(file)) continue;
        assets.push({
          id: `${String(msg.id)}_file_${i}`,
          messageID: msg.id,
          type: 'file',
          mime: isString(file.mime) ? file.mime : 'application/octet-stream',
          name: isString(file.name) ? file.name : undefined,
        });
      }
    }
  }
  return assets;
};
