import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { CONVERSATION_REVERT_MARKER, toWireSessionRevert, type SessionRecord } from './contracts.js';
import type { PiEventHub } from './events.js';
import {
  captureGitTree,
  diffGitTrees,
  findRevertBranchTarget,
  restoreGitTree,
  snapshotsEnabled,
} from './snapshots.js';

export interface SessionRevertContext {
  events: PiEventHub;
  persistIndex: () => void;
  sessionManagerFor: (record: SessionRecord) => SessionManager;
}

export type ConversationRevertResult =
  | { ok: true; revert: JsonObject }
  | { ok: false; reason: 'staged-files' | 'stale' };

const emitStaged = (ctx: SessionRevertContext, record: SessionRecord, revert: JsonObject): void => {
  ctx.events.emit('session.revert.staged', { sessionID: record.id, revert }, {
    directory: record.directory,
    durableSessionID: record.id,
  });
};

const emitCleared = (ctx: SessionRevertContext, record: SessionRecord): void => {
  ctx.events.emit('session.revert.cleared', { sessionID: record.id }, {
    directory: record.directory,
    durableSessionID: record.id,
  });
};

export const stageSessionRevert = async (
  ctx: SessionRevertContext,
  record: SessionRecord,
  messageID: string,
  files = true,
): Promise<JsonObject> => {
  const revert: NonNullable<SessionRecord['revert']> = { messageID };
  if (files && snapshotsEnabled(record.directory)) {
    const mgr = ctx.sessionManagerFor(record);
    const { startTree } = findRevertBranchTarget(mgr.getBranch(), messageID);
    if (startTree) {
      const previous = record.revert;
      const restoreTree = previous?.snapshot && previous.partID !== CONVERSATION_REVERT_MARKER
        ? previous.snapshot
        : await captureGitTree(record.directory);
      if (restoreTree) {
        revert.snapshot = restoreTree;
        revert.files = await diffGitTrees(record.directory, restoreTree, startTree);
      }
      await restoreGitTree(record.directory, startTree);
      ctx.events.emit('filesystem.changed', { file: '' }, { directory: record.directory });
    }
  }
  record.revert = revert;
  ctx.persistIndex();
  const wire = toWireSessionRevert(revert);
  emitStaged(ctx, record, wire);
  return wire;
};

export const changeConversationRevert = (
  ctx: SessionRevertContext,
  record: SessionRecord,
  request: { messageID: string; expectedMessageID?: string | undefined; clear?: boolean | undefined },
): ConversationRevertResult => {
  const current = record.revert;
  if (current?.snapshot && current.files && current.files.length > 0) {
    return { ok: false, reason: 'staged-files' };
  }
  const previous = request.clear ? request.messageID : request.expectedMessageID;
  if (previous && (current?.partID !== CONVERSATION_REVERT_MARKER || current.messageID !== previous)) {
    return { ok: false, reason: 'stale' };
  }
  const revert: NonNullable<SessionRecord['revert']> = {
    messageID: request.messageID,
    partID: CONVERSATION_REVERT_MARKER,
    files: [],
  };
  if (request.clear) {
    delete record.revert;
    ctx.persistIndex();
    emitCleared(ctx, record);
  } else {
    record.revert = revert;
    ctx.persistIndex();
    emitStaged(ctx, record, toWireSessionRevert(revert));
  }
  return { ok: true, revert: toWireSessionRevert(revert) };
};

export const clearSessionRevert = async (
  ctx: SessionRevertContext,
  record: SessionRecord,
): Promise<void> => {
  const revert = record.revert;
  delete record.revert;
  ctx.persistIndex();
  if (revert?.snapshot && revert.partID !== CONVERSATION_REVERT_MARKER) {
    await restoreGitTree(record.directory, revert.snapshot);
    ctx.events.emit('filesystem.changed', { file: '' }, { directory: record.directory });
  }
  emitCleared(ctx, record);
};

export const commitSessionRevert = async (
  ctx: SessionRevertContext,
  record: SessionRecord,
): Promise<void> => {
  const revertTarget = record.revert?.messageID;
  if (!revertTarget) return;
  const mgr = ctx.sessionManagerFor(record);
  const branch = mgr.getBranch();
  const { targetIdx } = findRevertBranchTarget(branch, revertTarget);
  const prevBranch = targetIdx > 0 ? branch[targetIdx - 1] : undefined;
  if (prevBranch) mgr.branch(prevBranch.id);
  else if (targetIdx === 0) mgr.resetLeaf();
  delete record.revert;
  ctx.persistIndex();
  ctx.events.emit('session.revert.committed', { sessionID: record.id, to: revertTarget }, {
    directory: record.directory,
    durableSessionID: record.id,
  });
};
