import { createHash } from 'node:crypto';
import path from 'node:path';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isRecord } from '../shared/object-guards.js';
import {
  eventIdForMessageID,
  nextEngineId,
  projectIdForDirectory,
  toJsonObject,
  type SessionRecord,
  type SessionWireModelRef,
} from './contracts.js';
import type { PiEventHub } from './events.js';
import { PiBlobStore, projectEntriesToWireMessages } from './session-projection.js';
import { buildShellEndedPayload } from './shell-events.js';
import { formatProjectedTranscript } from './session-store.js';
import type { InboxItem, LiveSessionEntry } from './session-runtime.js';

export interface SessionOperationDependencies {
  events: PiEventHub;
  blobStore: PiBlobStore;
  inboxes: Map<string, InboxItem[]>;
  ensureLiveSession: (record: SessionRecord) => Promise<LiveSessionEntry>;
  getLiveSession: (sessionID: string) => LiveSessionEntry | undefined;
  readSessionEntries: (record: SessionRecord) => SessionEntry[];
  generateText: (input: {
    prompt: string;
    system?: string;
    model: SessionWireModelRef | null;
  }) => Promise<{ text: string }>;
  persistIndex: () => void;
  drainNextInbox: (record: SessionRecord) => Promise<void>;
  resolveWaiters: (sessionID: string) => void;
}

const enqueueInboxItem = (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  item: InboxItem,
): void => {
  const list = deps.inboxes.get(record.id) ?? [];
  list.push(item);
  deps.inboxes.set(record.id, list);
};

export const movePiSession = (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  nextDir: string,
): void => {
  const previousDirectory = record.directory;
  record.directory = path.resolve(nextDir);
  record.projectID = projectIdForDirectory(record.directory);
  record.time.updated = Date.now();
  deps.persistIndex();
  const messageID = nextEngineId('msg');
  const environmentMessageID = nextEngineId('msg');
  const environmentText = `The environment you are running in is now:\n<env>\n  Working directory: ${record.directory}\n</env>`;
  deps.getLiveSession(record.id)?.sessionManager.appendCustomEntry('openchamber-location-switched', {
    id: messageID,
    directory: record.directory,
    previousDirectory,
    environment: { id: environmentMessageID, text: environmentText },
  });
  const movedData: JsonObject = {
    sessionID: record.id,
    location: { directory: record.directory },
    previous: { location: { directory: previousDirectory } },
    projectID: record.projectID,
  };
  if (record.subpath) movedData.subpath = record.subpath;
  deps.events.emit('session.moved', movedData, {
    directory: record.directory,
    durableSessionID: record.id,
    id: eventIdForMessageID(messageID),
  });
  deps.events.emit('session.instructions.updated', {
    sessionID: record.id,
    delta: { 'core/environment': createHash('sha256').update(environmentText).digest('hex') },
    text: environmentText,
  }, {
    directory: record.directory,
    durableSessionID: record.id,
    id: eventIdForMessageID(environmentMessageID),
  });
};

export const enqueueOrRunPiSynthetic = async (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  body: JsonObject,
  options?: { awaitTurn?: boolean },
): Promise<InboxItem> => {
  const id = asNonEmptyString(body.id) ?? nextEngineId('msg');
  const text = asNonEmptyString(body.text) ?? '';
  const delivery = body.delivery === 'steer' ? 'steer' : 'queue';
  const synthPayload: JsonObject = { text };
  const desc = asNonEmptyString(body.description);
  if (desc) synthPayload.description = desc;
  if (isRecord(body.metadata)) synthPayload.metadata = toJsonObject(body.metadata);
  if (isBoolean(body.resume)) synthPayload.resume = body.resume;
  const inboxItem: InboxItem = {
    id,
    sessionID: record.id,
    time: { created: Date.now() },
    type: 'synthetic',
    payload: synthPayload,
    delivery,
  };
  const live = await deps.ensureLiveSession(record);
  if (live.busy && delivery === 'queue') {
    enqueueInboxItem(deps, record, inboxItem);
    deps.events.emit('session.inbox.enqueued', {
      sessionID: record.id,
      inboxID: inboxItem.id,
      item: { type: 'synthetic', payload: synthPayload, delivery },
    }, { directory: record.directory, durableSessionID: record.id });
  } else {
    const details: JsonObject = { id: inboxItem.id, ...synthPayload };
    deps.events.emit('session.synthetic', { sessionID: record.id, ...synthPayload }, {
      directory: record.directory,
      durableSessionID: record.id,
      id: eventIdForMessageID(inboxItem.id),
    });
    const triggerTurn = !live.busy && body.resume !== false;
    let busyAt: number | undefined;
    if (triggerTurn) {
      live.busy = true;
      busyAt = Date.now();
      record.time.busy = busyAt;
      record.time.updated = busyAt;
      deps.persistIndex();
    }
    const sendOpts = live.busy && !triggerTurn
      ? { triggerTurn: false, deliverAs: 'steer' as const }
      : { triggerTurn };
    const send = live.session.sendCustomMessage(
      { customType: 'openchamber-synthetic', content: text, display: true, details },
      sendOpts,
    );
    if (triggerTurn && options?.awaitTurn === false) {
      void send.catch((error) => {
        console.warn('[pi-engine] Failed to start synthetic turn:', error instanceof Error ? error.message : String(error));
        if (live.busy && record.time.busy === busyAt) {
          live.busy = false;
          delete record.time.busy;
          record.time.idle = Date.now();
          record.time.updated = Date.now();
          deps.persistIndex();
          void deps.drainNextInbox(record);
        }
      });
    } else {
      await send;
    }
  }
  return inboxItem;
};

const shellCompletionBody = (
  command: string,
  shellID: string,
  output: string,
  state: string,
  exit: number,
): JsonObject => ({
  text: `<background-result kind="shell" command="${command.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">\n${output}\n</background-result>`,
  description: command,
  metadata: { source: 'shell', shellID, state, exit },
  resume: false,
  delivery: 'steer',
});

export const runPiSessionShell = async (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  command: string,
  requestedId?: string,
): Promise<void> => {
  const messageID = requestedId?.startsWith('msg_') ? requestedId : nextEngineId('msg');
  const shellID = nextEngineId('sh');
  const live = await deps.ensureLiveSession(record);
  const scope = { directory: record.directory, durableSessionID: record.id };
  live.sessionManager.appendCustomEntry('openchamber-shell-meta', { messageID, shellID, command });
  deps.events.emit('session.shell.started', {
    sessionID: record.id,
    shell: { id: shellID, command, status: 'running' },
  }, { ...scope, id: eventIdForMessageID(messageID) });
  void live.session.executeBash(command).then(async (result) => {
    deps.events.emit(
      'session.shell.ended',
      buildShellEndedPayload(record.id, shellID, command, result),
      scope,
    );
    const state = result.cancelled
      ? 'cancelled'
      : (result.exitCode !== undefined && result.exitCode !== 0 ? 'error' : 'completed');
    await enqueueOrRunPiSynthetic(
      deps,
      record,
      shellCompletionBody(command, shellID, result.output ?? '', state, result.exitCode ?? 0),
    ).catch(() => {});
  }).catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error);
    deps.events.emit('session.shell.ended', buildShellEndedPayload(record.id, shellID, command, {
      output: message,
      exitCode: 1,
    }), scope);
    await enqueueOrRunPiSynthetic(
      deps,
      record,
      shellCompletionBody(command, shellID, message, 'error', 1),
    ).catch(() => {});
  });
};

export const enqueueOrRunPiCompaction = async (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  body: JsonObject,
): Promise<InboxItem> => {
  const id = asNonEmptyString(body.id) ?? nextEngineId('msg');
  const delivery = body.delivery === 'steer' ? 'steer' : 'queue';
  const inboxItem: InboxItem = {
    id,
    sessionID: record.id,
    time: { created: Date.now() },
    type: 'compaction',
    payload: {},
    delivery,
  };
  const live = await deps.ensureLiveSession(record);
  if (live.busy) {
    enqueueInboxItem(deps, record, inboxItem);
    deps.events.emit('session.inbox.enqueued', {
      sessionID: record.id,
      inboxID: inboxItem.id,
      item: { type: 'compaction', payload: {}, delivery },
    }, { directory: record.directory, durableSessionID: record.id });
  } else {
    void compactPiSession(deps, record, inboxItem.id);
  }
  return inboxItem;
};

export const compactPiSession = async (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  requestedID?: string,
): Promise<string> => {
  const messageID = requestedID?.startsWith('msg_') ? requestedID : nextEngineId('msg');
  const eventID = eventIdForMessageID(messageID);
  const live = await deps.ensureLiveSession(record);
  const scope = { directory: record.directory, durableSessionID: record.id, id: eventID };
  live.busy = true;
  record.time.busy = Date.now();
  record.time.updated = Date.now();
  deps.persistIndex();
  deps.events.emit('session.compaction.started', {
    sessionID: record.id,
    reason: 'manual',
    inputID: messageID,
  }, scope);
  try {
    const projectOpts: Parameters<typeof projectEntriesToWireMessages>[0] = {
      entries: deps.readSessionEntries(record),
      defaultAgent: record.agent,
      blobStore: deps.blobStore,
    };
    if (record.model) projectOpts.defaultModel = record.model;
    const transcript = formatProjectedTranscript(projectEntriesToWireMessages(projectOpts));
    const prompt = [
      'Summarize only what the user and the assistant said and did.',
      'Preserve concrete decisions, file names, commands, errors, and unfinished work. Do not add new facts.',
    ].join('\n');
    const generated = await deps.generateText({
      prompt,
      system: `Conversation to summarize:\n\n${transcript || '(no prior conversation)'}`,
      model: record.model ?? null,
    });
    const summary = generated.text.trim();
    if (!summary) throw new Error('Compaction summary was empty');
    live.sessionManager.appendCompaction(
      summary,
      null,
      Math.max(0, Math.ceil(transcript.length / 4)),
      { openchamberMessageID: messageID },
      false,
    );
    deps.events.emit('session.compaction.ended', {
      sessionID: record.id,
      reason: 'manual',
      text: summary,
    }, scope);
  } catch (error) {
    deps.events.emit('session.compaction.failed', {
      sessionID: record.id,
      reason: 'manual',
      error: {
        type: 'CompactionError',
        message: error instanceof Error ? error.message : String(error),
      },
    }, scope);
  } finally {
    live.busy = false;
    delete record.time.busy;
    record.time.idle = Date.now();
    record.time.updated = Date.now();
    deps.persistIndex();
    deps.resolveWaiters(record.id);
    void deps.drainNextInbox(record);
  }
  return messageID;
};

export const deliverPiSynthetic = async (
  deps: SessionOperationDependencies,
  record: SessionRecord,
  item: InboxItem,
  live: LiveSessionEntry,
): Promise<void> => {
  const details: JsonObject = { id: item.id, ...item.payload };
  deps.events.emit(
    'session.synthetic',
    { sessionID: record.id, ...item.payload },
    { directory: record.directory, durableSessionID: record.id, id: eventIdForMessageID(item.id) },
  );
  const resume = item.payload.resume !== false;
  await live.session.sendCustomMessage(
    {
      customType: 'openchamber-synthetic',
      content: asNonEmptyString(item.payload.text) ?? '',
      display: true,
      details,
    },
    { triggerTurn: resume },
  );
  if (!resume) {
    live.busy = false;
    delete record.time.busy;
    record.time.idle = Date.now();
    record.time.updated = Date.now();
    deps.persistIndex();
    void deps.drainNextInbox(record);
  }
};
