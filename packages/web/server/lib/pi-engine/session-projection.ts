import crypto from 'node:crypto';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { isNumber, isRecord, isString } from '../shared/object-guards.js';
import { toJsonObject, type SessionWireModelRef } from './contracts.js';
import { mapPiStopReason, mapPiToolNameToWire, piUsageToTokens } from './events.js';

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

const buildToolPartFromCall = (call: ToolCall, created: number): JsonObject => ({
  type: 'tool',
  id: call.id,
  name: mapPiToolNameToWire(call.name),
  executed: true,
  state: {
    status: 'running',
    input: toJsonObject(call.arguments),
  },
  time: {
    created,
  },
});

const applyToolResultToPart = (
  toolPart: JsonObject,
  result: ToolResultMessage,
  blobStore: PiBlobStore,
): void => {
  const prevState = isRecord(toolPart.state) ? toolPart.state : {};
  const input = isRecord(prevState.input) ? toJsonObject(prevState.input) : {};
  const content = convertToolResultParts(result.content, blobStore);
  const metadata = isRecord(result.details) ? toJsonObject(result.details) : undefined;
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
      const toolPart = buildToolPartFromCall(part, created);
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
    wire.error = {
      type: msg.stopReason === 'aborted' ? 'MessageAbortedError' : 'ProviderError',
      message: msg.errorMessage || (msg.stopReason === 'aborted' ? 'Aborted' : 'Request failed'),
    };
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
  let currentAgent = options.defaultAgent;
  let currentVariant = options.defaultModel?.variant;
  let seenCompactionTimestamp = -1;

  for (const entry of options.entries) {
    const wireId = options.entryMessageIds?.get(entry.id) ?? entry.id;
    const created = parseTimestampMs(entry.timestamp);

    if (entry.type === 'thinking_level_change') {
      currentVariant = entry.thinkingLevel && entry.thinkingLevel !== 'off'
        ? entry.thinkingLevel
        : undefined;
      continue;
    }

    if (entry.type === 'compaction') {
      seenCompactionTimestamp = created;
      const compactionMsg: JsonObject = {
        id: wireId,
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
        result.push({
          id: wireId,
          type: 'synthetic',
          time: { created },
          text,
        });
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
      const userWire: JsonObject = {
        id: wireId,
        type: 'user',
        time: { created: msg.timestamp || created },
        text: extracted.text,
      };
      if (extracted.files.length > 0) {
        userWire.files = extracted.files;
      }
      result.push(userWire);
      continue;
    }

    if (msg.role === 'assistant') {
      result.push(
        projectAssistantMessage(wireId, msg, currentAgent, currentVariant, toolPartsByCallId),
      );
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
      const shellWire: JsonObject = {
        id: wireId,
        type: 'shell',
        time: { created: msg.timestamp || created, completed: msg.timestamp || created },
        shellID: wireId,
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
}

export const paginateProjectedMessages = (
  messages: ReadonlyArray<JsonObject>,
  query: PaginateMessagesQuery,
): PaginatedMessagesResult => {
  const total = messages.length;
  const limit = Math.max(1, Math.min(200, query.limit ?? 50));
  if (total === 0) {
    return { data: [], cursor: { previous: null, next: null } };
  }

  let end = total;
  if (query.cursor) {
    const raw = query.cursor.startsWith('before:') ? query.cursor.slice(7) : query.cursor;
    const idx = messages.findIndex((m) => m.id === raw);
    if (idx !== -1) {
      end = idx;
    } else if (/^\d+$/.test(raw)) {
      end = Math.max(0, Math.min(total, Number.parseInt(raw, 10)));
    }
  }

  const start = Math.max(0, end - limit);
  const sliced = messages.slice(start, end);
  const firstId = sliced[0]?.id;
  const previous = start > 0 && isString(firstId) ? `before:${firstId}` : null;
  const next = end < total ? String(Math.min(total, end + limit)) : null;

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
