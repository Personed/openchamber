import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { nextEngineId, OPENCHAMBER_TOOL_FILES_KEY, toJsonObject, toJsonValue, type PiEngineEvent, type TokenUsagePayload } from './contracts.js';

const SSE_HEARTBEAT_MS = 10_000;

export const mapPiToolNameToWire = (toolName: string): string => {
  if (toolName === 'bash') return 'shell';
  if (toolName === 'find') return 'glob';
  return toolName;
};

export const piUsageToTokens = (usage: Usage | undefined): TokenUsagePayload => ({
  input: usage?.input ?? 0,
  output: usage?.output ?? 0,
  reasoning: usage?.reasoning ?? 0,
  cache: {
    read: usage?.cacheRead ?? 0,
    write: usage?.cacheWrite ?? 0,
  },
});

export const mapPiStopReason = (
  stopReason: AssistantMessage['stopReason'] | undefined,
): 'stop' | 'length' | 'tool-calls' | 'content-filter' | 'error' | 'unknown' => {
  switch (stopReason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'toolUse':
      return 'tool-calls';
    case 'error':
    case 'aborted':
      return 'error';
    default:
      return 'unknown';
  }
};

export const toolFilesFromDetails = (details: JsonObject | undefined): JsonObject[] => {
  if (!details) return [];
  const files = details[OPENCHAMBER_TOOL_FILES_KEY];
  if (!Array.isArray(files)) return [];
  const out: JsonObject[] = [];
  for (const file of files) {
    if (!isRecord(file) || !isString(file.uri)) continue;
    const item: JsonObject = { type: 'file', uri: file.uri };
    if (isString(file.name)) item.name = file.name;
    if (isString(file.mime)) item.mime = file.mime;
    out.push(item);
  }
  return out;
};

export const stripToolFilesFromMetadata = (
  details: JsonObject | undefined,
): JsonObject | undefined => {
  if (!details) return undefined;
  const converted = toJsonObject(details);
  delete converted[OPENCHAMBER_TOOL_FILES_KEY];
  return converted;
};

const extractToolResultContent = <Result>(result: Result): JsonObject[] => {
  if (isRecord(result) && Array.isArray(result.content)) {
    const items: JsonObject[] = [];
    for (const part of result.content) {
      if (!isRecord(part)) continue;
      if (part.type === 'text' && isString(part.text)) {
        items.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && isString(part.data)) {
        items.push({
          type: 'file',
          mime: isString(part.mimeType) ? part.mimeType : 'image/png',
          data: part.data,
        });
      }
    }
    items.push(...toolFilesFromDetails(isRecord(result.details) ? toJsonObject(result.details) : undefined));
    if (items.length > 0) return items;
  }
  return [{ type: 'text', text: isString(result) ? result : '' }];
};

const extractToolMetadata = <Result>(result: Result): JsonObject | undefined => {
  if (!isRecord(result)) return undefined;
  return stripToolFilesFromMetadata(isRecord(result.details) ? toJsonObject(result.details) : undefined);
};

export interface CapturedProviderError {
  status: number;
  body: string;
}

const capturedProviderErrors = new Map<string, CapturedProviderError>();

export const captureProviderErrorBody = (sessionID: string, status: number, body: string): void => {
  const trimmed = body.trim();
  if (trimmed) capturedProviderErrors.set(sessionID, { status, body: trimmed.slice(0, 16_000) });
};

export const peekCapturedProviderError = (sessionID: string): CapturedProviderError | undefined =>
  capturedProviderErrors.get(sessionID);

export const clearCapturedProviderError = (sessionID: string): void => {
  capturedProviderErrors.delete(sessionID);
};

export const assistantMetaData = (id: string, stopReason: string, sessionID: string): JsonObject => {
  const captured = stopReason === 'error' ? peekCapturedProviderError(sessionID) : undefined;
  const data: JsonObject = { id };
  if (captured) {
    data.errorResponseBody = captured.body;
    data.errorStatus = captured.status;
  }
  return data;
};

const providerErrorFromBody = (
  body: string,
  fallbackType: string,
  status: number | undefined,
): JsonObject | null => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return null;
    const inner = isRecord(parsed.error) ? parsed.error : parsed;
    if (!isString(inner.message) || !inner.message) return null;
    const error: JsonObject = {
      type: isString(inner.type) && inner.type ? inner.type : fallbackType,
      message: inner.message,
      response: { body },
    };
    if (status !== undefined) error.status = status;
    return error;
  } catch {
    return null;
  }
};

export const parseProviderError = (
  rawMessage: string,
  fallbackType = 'ProviderError',
  captured?: CapturedProviderError,
): JsonObject => {
  if (captured) {
    const fromCaptured = providerErrorFromBody(captured.body, fallbackType, captured.status);
    if (fromCaptured) return fromCaptured;
  }
  const message = rawMessage || 'Request failed';
  const jsonStart = message.indexOf('{');
  if (jsonStart >= 0) {
    const candidate = message.slice(jsonStart).trim();
    const statusMatch = message.slice(0, jsonStart).match(/\b([1-5]\d\d)\b/);
    const status = statusMatch?.[1] ? Number.parseInt(statusMatch[1], 10) : undefined;
    const fromCandidate = providerErrorFromBody(candidate, fallbackType, status);
    if (fromCandidate) return fromCandidate;
  }
  return { type: fallbackType, message };
};

interface ActiveBlockTracker {
  kind: 'text' | 'reasoning' | 'tool';
  ordinal?: number;
  text: string;
  callID?: string;
  toolName?: string;
}

interface ActiveStepTracker {
  assistantMessageID: string;
  startedAt: number;
  firstTokenEmitted: boolean;
  textOrdinal: number;
  reasoningOrdinal: number;
  blocksByContentIndex: Map<number, ActiveBlockTracker>;
  startedToolCalls: Set<string>;
}

export interface SessionEventBindingOptions {
  sessionID: string;
  directory: string;
  getAgent: () => string;
  getVariant: () => string | undefined;
  getStartSnapshot?: () => string | undefined;
  onAssistantEnd?: (message: AssistantMessage, assistantMessageID: string, touchedFiles?: ReadonlyArray<string>) => Promise<void> | void;
  onToolFilesTouched?: (assistantMessageID: string, touchedFiles: ReadonlyArray<string>) => Promise<void> | void;
  onRunSettled?: (outcome: 'succeeded' | 'failed' | 'interrupted', errorMessage?: string) => void;
}

export class PiEventHub {
  private readonly listeners = new Set<(event: PiEngineEvent) => void>();
  private readonly seqByAggregate = new Map<string, number>();
  private readonly sseClosers = new Set<() => void>();

  dispose(): void {
    for (const close of Array.from(this.sseClosers)) {
      close();
    }
    this.sseClosers.clear();
  }

  subscribe(listener: (event: PiEngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private readonly compactionIds = new Map<string, string>();

  emit(
    type: string,
    data: JsonObject,
    options?: {
      directory?: string;
      durableSessionID?: string;
      metadata?: JsonObject;
      created?: number;
      id?: string;
    },
  ): PiEngineEvent {
    const event: PiEngineEvent = {
      id: options?.id ?? nextEngineId('evt'),
      created: options?.created ?? Date.now(),
      type,
      data,
    };
    if (options?.directory) {
      event.location = { directory: options.directory };
    }
    if (options?.durableSessionID) {
      const nextSeq = (this.seqByAggregate.get(options.durableSessionID) ?? 0) + 1;
      this.seqByAggregate.set(options.durableSessionID, nextSeq);
      event.durable = {
        aggregateID: options.durableSessionID,
        seq: nextSeq,
        version: 1,
      };
    }
    if (options?.metadata) {
      event.metadata = options.metadata;
    }

    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[pi-engine] Event listener error:', error);
      }
    }
    return event;
  }

  attachSession(session: AgentSession, options: SessionEventBindingOptions): () => void {
    let activeStep: ActiveStepTracker | null = null;
    let lastErrorMessage: string | undefined;
    let lastAssistantMessageID: string | undefined;
    const assistantMessageIDByCallID = new Map<string, string>();
    const touchedFiles = new Set<string>();
    let pendingAssistantEnd: Promise<void> | null = null;

    const closeOpenBlock = (contentIndex: number, block: ActiveBlockTracker) => {
      if (!activeStep) return;
      if (block.kind === 'text' && block.ordinal !== undefined) {
        this.emit('session.text.ended', {
          sessionID: options.sessionID,
          assistantMessageID: activeStep.assistantMessageID,
          ordinal: block.ordinal,
          text: block.text,
        }, { directory: options.directory, durableSessionID: options.sessionID });
      } else if (block.kind === 'reasoning' && block.ordinal !== undefined) {
        this.emit('session.reasoning.ended', {
          sessionID: options.sessionID,
          assistantMessageID: activeStep.assistantMessageID,
          ordinal: block.ordinal,
          text: block.text,
        }, { directory: options.directory, durableSessionID: options.sessionID });
      } else if (block.kind === 'tool' && block.callID) {
        this.emit('session.tool.input.ended', {
          sessionID: options.sessionID,
          assistantMessageID: activeStep.assistantMessageID,
          id: block.callID,
          text: block.text,
        }, { directory: options.directory, durableSessionID: options.sessionID });
      }
      activeStep.blocksByContentIndex.delete(contentIndex);
    };

    const ensureAssistantStep = (message: AssistantMessage): ActiveStepTracker => {
      if (activeStep) return activeStep;
      const assistantMessageID = nextEngineId('msg');
      lastAssistantMessageID = assistantMessageID;
      const modelObj: JsonObject = {
        providerID: String(message.provider),
        id: message.model,
      };
      const variant = options.getVariant();
      if (variant !== undefined) modelObj.variant = variant;
      const started = message.timestamp || Date.now();
      activeStep = {
        assistantMessageID,
        startedAt: started,
        firstTokenEmitted: false,
        textOrdinal: 0,
        reasoningOrdinal: 0,
        blocksByContentIndex: new Map(),
        startedToolCalls: new Set(),
      };
      const stepData: JsonObject = {
        sessionID: options.sessionID,
        assistantMessageID,
        agent: options.getAgent(),
        model: modelObj,
        started,
      };
      const startSnap = options.getStartSnapshot?.();
      if (startSnap) stepData.snapshot = startSnap;
      this.emit('session.step.started', stepData, { directory: options.directory, durableSessionID: options.sessionID });
      return activeStep;
    };

    const handleMessageUpdate = (event: Extract<AgentSessionEvent, { type: 'message_update' }>) => {
      if (event.message.role !== 'assistant') return;
      const step = ensureAssistantStep(event.message);
      const sub = event.assistantMessageEvent;

      if (sub.type === 'text_start') {
        const ordinal = step.textOrdinal++;
        step.blocksByContentIndex.set(sub.contentIndex, { kind: 'text', ordinal, text: '' });
        this.emit('session.text.started', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          ordinal,
        }, { directory: options.directory, durableSessionID: options.sessionID });
        return;
      }

      if (sub.type === 'text_delta') {
        if (!step.firstTokenEmitted) {
          step.firstTokenEmitted = true;
          this.emit('session.step.first-token', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
          }, { directory: options.directory });
        }
        let block = step.blocksByContentIndex.get(sub.contentIndex);
        if (!block) {
          const ordinal = step.textOrdinal++;
          block = { kind: 'text', ordinal, text: '' };
          step.blocksByContentIndex.set(sub.contentIndex, block);
          this.emit('session.text.started', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
            ordinal,
          }, { directory: options.directory, durableSessionID: options.sessionID });
        }
        block.text += sub.delta;
        this.emit('session.text.delta', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          ordinal: block.ordinal ?? 0,
          delta: sub.delta,
        }, { directory: options.directory });
        return;
      }

      if (sub.type === 'text_end') {
        const block = step.blocksByContentIndex.get(sub.contentIndex);
        if (block) {
          block.text = sub.content;
          closeOpenBlock(sub.contentIndex, block);
        }
        return;
      }

      if (sub.type === 'thinking_start') {
        const ordinal = step.reasoningOrdinal++;
        step.blocksByContentIndex.set(sub.contentIndex, { kind: 'reasoning', ordinal, text: '' });
        this.emit('session.reasoning.started', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          ordinal,
        }, { directory: options.directory, durableSessionID: options.sessionID });
        return;
      }

      if (sub.type === 'thinking_delta') {
        if (!step.firstTokenEmitted) {
          step.firstTokenEmitted = true;
          this.emit('session.step.first-token', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
          }, { directory: options.directory });
        }
        let block = step.blocksByContentIndex.get(sub.contentIndex);
        if (!block) {
          const ordinal = step.reasoningOrdinal++;
          block = { kind: 'reasoning', ordinal, text: '' };
          step.blocksByContentIndex.set(sub.contentIndex, block);
          this.emit('session.reasoning.started', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
            ordinal,
          }, { directory: options.directory, durableSessionID: options.sessionID });
        }
        block.text += sub.delta;
        this.emit('session.reasoning.delta', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          ordinal: block.ordinal ?? 0,
          delta: sub.delta,
        }, { directory: options.directory });
        return;
      }

      if (sub.type === 'thinking_end') {
        const block = step.blocksByContentIndex.get(sub.contentIndex);
        if (block) {
          block.text = sub.content;
          closeOpenBlock(sub.contentIndex, block);
        }
        return;
      }

      if (sub.type === 'toolcall_start') {
        const part = sub.partial.content[sub.contentIndex];
        const callID = part && part.type === 'toolCall' ? part.id : nextEngineId('call');
        const toolName = mapPiToolNameToWire(part && part.type === 'toolCall' ? part.name : 'tool');
        step.blocksByContentIndex.set(sub.contentIndex, { kind: 'tool', text: '', callID, toolName });
        step.startedToolCalls.add(callID);
        this.emit('session.tool.input.started', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          id: callID,
          name: toolName,
        }, { directory: options.directory, durableSessionID: options.sessionID });
        return;
      }

      if (sub.type === 'toolcall_delta') {
        const block = step.blocksByContentIndex.get(sub.contentIndex);
        if (block?.callID) {
          block.text += sub.delta;
          this.emit('session.tool.input.delta', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
            id: block.callID,
            delta: sub.delta,
          }, { directory: options.directory });
        }
        return;
      }

      if (sub.type === 'toolcall_end') {
        const block = step.blocksByContentIndex.get(sub.contentIndex);
        const rawText = JSON.stringify(sub.toolCall.arguments ?? {});
        if (block) {
          block.text = rawText;
          closeOpenBlock(sub.contentIndex, block);
        }
        const callID = sub.toolCall.id;
        assistantMessageIDByCallID.set(callID, step.assistantMessageID);
        if (!step.startedToolCalls.has(callID)) {
          step.startedToolCalls.add(callID);
          this.emit('session.tool.input.started', {
            sessionID: options.sessionID,
            assistantMessageID: step.assistantMessageID,
            id: callID,
            name: mapPiToolNameToWire(sub.toolCall.name),
          }, { directory: options.directory, durableSessionID: options.sessionID });
        }
        const inputVal = toJsonValue(sub.toolCall.arguments ?? {});
        this.emit('session.tool.called', {
          sessionID: options.sessionID,
          assistantMessageID: step.assistantMessageID,
          id: callID,
          input: isRecord(inputVal) ? inputVal : {},
          executed: false,
        }, { directory: options.directory, durableSessionID: options.sessionID });
      }
    };

    return session.subscribe(async (event) => {
      switch (event.type) {
        case 'agent_start':
          lastErrorMessage = undefined;
          clearCapturedProviderError(options.sessionID);
          touchedFiles.clear();
          this.emit('session.execution.started', {
            sessionID: options.sessionID,
          }, { directory: options.directory, durableSessionID: options.sessionID });
          break;

        case 'message_start':
          if (event.message.role === 'assistant') {
            ensureAssistantStep(event.message);
          }
          break;

        case 'message_update':
          handleMessageUpdate(event);
          break;

        case 'message_end': {
          if (event.message.role === 'assistant') {
            const step = ensureAssistantStep(event.message);
            for (const [idx, block] of Array.from(step.blocksByContentIndex.entries())) {
              closeOpenBlock(idx, block);
            }
            const cost = event.message.usage?.cost?.total ?? 0;
            const tokens = piUsageToTokens(event.message.usage);
            if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
              const errorMsg = event.message.errorMessage || (event.message.stopReason === 'aborted' ? 'Aborted' : 'Request failed');
              lastErrorMessage = errorMsg;
              this.emit('session.step.failed', {
                sessionID: options.sessionID,
                assistantMessageID: step.assistantMessageID,
                finish: event.message.stopReason === 'aborted' ? 'unknown' : 'error',
                error: parseProviderError(
                  errorMsg,
                  event.message.stopReason === 'aborted' ? 'MessageAbortedError' : 'ProviderError',
                  event.message.stopReason === 'error' ? peekCapturedProviderError(options.sessionID) : undefined,
                ),
                cost,
                tokens: {
                  input: tokens.input,
                  output: tokens.output,
                  reasoning: tokens.reasoning,
                  cache: { read: tokens.cache.read, write: tokens.cache.write },
                },
              }, { directory: options.directory, durableSessionID: options.sessionID });
            } else {
              clearCapturedProviderError(options.sessionID);
              this.emit('session.step.ended', {
                sessionID: options.sessionID,
                assistantMessageID: step.assistantMessageID,
                finish: mapPiStopReason(event.message.stopReason),
                cost,
                tokens: {
                  input: tokens.input,
                  output: tokens.output,
                  reasoning: tokens.reasoning,
                  cache: { read: tokens.cache.read, write: tokens.cache.write },
                },
              }, { directory: options.directory, durableSessionID: options.sessionID });
            }
            const assistantMessage = event.message;
            const assistantMessageID = step.assistantMessageID;
            const touched = Array.from(touchedFiles);
            pendingAssistantEnd = Promise.resolve()
              .then(() => options.onAssistantEnd?.(assistantMessage, assistantMessageID, touched))
              .then(() => undefined);
            activeStep = null;
          }
          break;
        }

        case 'tool_execution_start': {
          const assistantMessageID = activeStep?.assistantMessageID
            ?? assistantMessageIDByCallID.get(event.toolCallId)
            ?? lastAssistantMessageID
            ?? nextEngineId('msg');
          assistantMessageIDByCallID.set(event.toolCallId, assistantMessageID);
          if (activeStep && !activeStep.startedToolCalls.has(event.toolCallId)) {
            activeStep.startedToolCalls.add(event.toolCallId);
            this.emit('session.tool.input.started', {
              sessionID: options.sessionID,
              assistantMessageID,
              id: event.toolCallId,
              name: mapPiToolNameToWire(event.toolName),
            }, { directory: options.directory, durableSessionID: options.sessionID });
          }
          const argsVal = toJsonValue(event.args ?? {});
          const wireTool = mapPiToolNameToWire(event.toolName);
          if ((wireTool === 'edit' || wireTool === 'write' || wireTool === 'patch') && isRecord(argsVal)) {
            const targetPath = isString(argsVal.filePath)
              ? argsVal.filePath
              : (isString(argsVal.path) ? argsVal.path : (isString(argsVal.file) ? argsVal.file : ''));
            if (targetPath) touchedFiles.add(targetPath);
          }
          this.emit('session.tool.called', {
            sessionID: options.sessionID,
            assistantMessageID,
            id: event.toolCallId,
            input: isRecord(argsVal) ? argsVal : {},
            executed: true,
          }, { directory: options.directory, durableSessionID: options.sessionID });
          break;
        }

        case 'tool_execution_update': {
          const assistantMessageID = activeStep?.assistantMessageID
            ?? assistantMessageIDByCallID.get(event.toolCallId)
            ?? lastAssistantMessageID
            ?? nextEngineId('msg');
          const metadata = extractToolMetadata(event.partialResult) ?? {};
          this.emit('session.tool.progress', {
            sessionID: options.sessionID,
            assistantMessageID,
            id: event.toolCallId,
            metadata,
          }, { directory: options.directory, durableSessionID: options.sessionID });
          break;
        }

        case 'tool_execution_end': {
          const assistantMessageID = activeStep?.assistantMessageID
            ?? assistantMessageIDByCallID.get(event.toolCallId)
            ?? lastAssistantMessageID
            ?? nextEngineId('msg');
          assistantMessageIDByCallID.delete(event.toolCallId);
          const content = extractToolResultContent(event.result);
          const metadata = extractToolMetadata(event.result);
          if (event.isError) {
            const errorText = content.map((c) => (isString(c.text) ? c.text : '')).join('\n').trim() || 'Tool execution failed';
            const data: JsonObject = {
              sessionID: options.sessionID,
              assistantMessageID,
              id: event.toolCallId,
              error: { type: 'ToolExecutionError', message: errorText },
              content,
              executed: true,
            };
            if (metadata) data.metadata = metadata;
            this.emit('session.tool.failed', data, { directory: options.directory, durableSessionID: options.sessionID });
          } else {
            const data: JsonObject = {
              sessionID: options.sessionID,
              assistantMessageID,
              id: event.toolCallId,
              content,
              executed: true,
            };
            if (metadata) data.metadata = metadata;
            this.emit('session.tool.success', data, { directory: options.directory, durableSessionID: options.sessionID });
          }
          const wireTool = mapPiToolNameToWire(event.toolName);
          if (wireTool === 'edit' || wireTool === 'write' || wireTool === 'patch' || wireTool === 'shell') {
            this.emit('filesystem.changed', { file: '' }, { directory: options.directory });
          }
          if (!event.isError && (wireTool === 'edit' || wireTool === 'write' || wireTool === 'patch') && touchedFiles.size > 0) {
            const maybeToolSnap = options.onToolFilesTouched?.(assistantMessageID, Array.from(touchedFiles));
            if (maybeToolSnap) {
              const prev = pendingAssistantEnd;
              pendingAssistantEnd = prev
                ? prev.then(() => Promise.resolve(maybeToolSnap))
                : Promise.resolve(maybeToolSnap);
            }
          }
          break;
        }

        case 'auto_retry_start':
          this.emit('session.retry.scheduled', {
            sessionID: options.sessionID,
            assistantMessageID: activeStep?.assistantMessageID ?? nextEngineId('msg'),
            attempt: event.attempt,
            at: Date.now() + event.delayMs,
            error: { type: 'RetryError', message: event.errorMessage },
          }, { directory: options.directory, durableSessionID: options.sessionID });
          break;

        case 'compaction_start': {
          const eventID = nextEngineId('evt');
          this.compactionIds.set(options.sessionID, eventID);
          this.emit('session.compaction.started', {
            sessionID: options.sessionID,
            reason: event.reason === 'manual' ? 'manual' : 'auto',
          }, { directory: options.directory, durableSessionID: options.sessionID, id: eventID });
          break;
        }

        case 'compaction_end': {
          const eventID = this.compactionIds.get(options.sessionID) ?? nextEngineId('evt');
          this.compactionIds.delete(options.sessionID);
          const scope = { directory: options.directory, durableSessionID: options.sessionID, id: eventID };
          const reason = event.reason === 'manual' ? 'manual' : 'auto';
          if (!event.aborted && event.result) {
            this.emit('session.compaction.ended', {
              sessionID: options.sessionID,
              reason,
              text: event.result.summary ?? '',
            }, scope);
          } else {
            this.emit('session.compaction.failed', {
              sessionID: options.sessionID,
              reason,
              error: { type: 'CompactionError', message: event.errorMessage ?? 'Compaction was aborted' },
            }, scope);
          }
          break;
        }

        case 'session_info_changed':
          if (event.name !== undefined) {
            this.emit('session.renamed', {
              sessionID: options.sessionID,
              title: event.name,
            }, { directory: options.directory, durableSessionID: options.sessionID });
          }
          break;

        case 'agent_settled': {
          if (pendingAssistantEnd) {
            const pending = pendingAssistantEnd;
            pendingAssistantEnd = null;
            await pending;
          }
          if (event.aborted) {
            this.emit('session.execution.interrupted', {
              sessionID: options.sessionID,
              reason: 'user',
            }, { directory: options.directory, durableSessionID: options.sessionID });
            options.onRunSettled?.('interrupted');
          } else if (lastErrorMessage) {
            this.emit('session.execution.failed', {
              sessionID: options.sessionID,
              error: parseProviderError(lastErrorMessage, 'ProviderError', peekCapturedProviderError(options.sessionID)),
            }, { directory: options.directory, durableSessionID: options.sessionID });
            options.onRunSettled?.('failed', lastErrorMessage);
          } else {
            this.emit('session.execution.succeeded', {
              sessionID: options.sessionID,
            }, { directory: options.directory, durableSessionID: options.sessionID });
            options.onRunSettled?.('succeeded');
          }
          clearCapturedProviderError(options.sessionID);
          break;
        }

        default:
          break;
      }
    });
  }

  handleSseRequest(req: Request, res: Response, directoryFilter?: string): void {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: PiEngineEvent) => {
      try {
        res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        return;
      }
    };

    const greeting: PiEngineEvent = {
      id: nextEngineId('evt'),
      created: Date.now(),
      type: 'server.connected',
      data: {},
    };
    writeEvent(greeting);

    const unsubscribe = this.subscribe((event) => {
      if (directoryFilter && event.location?.directory && event.location.directory !== directoryFilter) {
        return;
      }
      writeEvent(event);
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        return;
      }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const closeSse = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
      this.sseClosers.delete(closeSse);
      try {
        res.end();
      } catch {
        return;
      }
    };

    this.sseClosers.add(closeSse);
    req.on('close', closeSse);
  }
}
