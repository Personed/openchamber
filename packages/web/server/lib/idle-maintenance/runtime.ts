import type { SettingsDocument } from '../settings/settings-helpers.js';
import type { SessionInfo, SessionMessageInfo } from '@opencode/client';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import { sleepLifetime, type SessionLeadRuntimeOptions } from '../session-lead/runtime.js';
import type { QuietCompaction } from '../event-stream/quiet-compaction.js';
import { archivedWithOverlay } from '../session-index/index.js';
import { isRecord, isString } from '../shared/guards.js';
import type { JsonValue } from '../event-stream/contracts.js';
import { isJsonObject } from '../event-stream/guards.js';
import { createMessageId } from '../dispatch-results/message.js';
import { compactAfter, LEARN_AFTER, learningInput, maintenanceOptions, MINUTE, parseLearning } from './policy.js';
import { contextMeasurements, contextSize, recentGrowth } from './measurement.js';
import type { maintenanceHistory } from './history.js';

interface Dependencies extends Pick<SessionLeadRuntimeOptions, 'readModel' | 'runInArchiveQueue' | 'readArchiveOverlay'> {
  client: (directory?: string) => SessionClient;
  settings: () => Promise<SettingsDocument>;
  quiet: Pick<QuietCompaction, 'mark' | 'unmark' | 'isQuiet'>;
  history: ReturnType<typeof maintenanceHistory>;
  isWarm: (id: string, lifetime: number) => boolean;
  trusted: (directory: string) => Promise<boolean>;
  isLead: (id: string) => Promise<boolean>;
  idle: () => Promise<boolean>;
  projectOf: (directory: string) => Promise<string>;
  synced: () => boolean;
}

interface Candidate {
  id: string;
  since: number;
  due: number;
  turns: number;
  learn: boolean;
  compact: boolean;
}

function ordinary(session: SessionInfo) {
  const metadata = session.metadata?.openchamber;
  if (isRecord(metadata) && isRecord(metadata.goal) && metadata.goal.status === 'active') return false;
  return !session.parentID && !session.revert && !session.time.archived && session.metadata?.hidden !== true
    && !(isRecord(metadata) && (metadata.kind || metadata.lead || metadata.parentID));
}

function lastAnswer(messages: SessionMessageInfo[]) {
  for (const message of messages) {
    if (message.type === 'idle' && message.outcome === 'succeeded') continue;
    if (message.type === 'model-switched' || message.type === 'agent-switched') continue;
    if (message.type === 'assistant' && message.time.completed && !message.error && message.finish !== 'error') return message;
    return null;
  }
  return null;
}

export function createIdleMaintenance(deps: Dependencies) {
  const candidates = new Map<string, Candidate>();
  const pending = new Map<string, { id: string; input: string; started: boolean; expires: number; sample?: { modelID: string; providerID: string } }>();
  const { history, quiet } = deps;
  const measurements = contextMeasurements(history.measure);
  const options = async () => maintenanceOptions(await deps.settings());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: AbortController | undefined;
  let lastActivity = Date.now();
  let stopped = false;
  let organizing = false;

  const compacting = () => {
    for (const [id, run] of pending) {
      if (run.expires > Date.now()) continue;
      pending.delete(id);
      void history.finish(run.id, 'unknown').catch(() => {});
    }
    return pending.size > 0;
  };

  const inspect = async (candidate: Candidate, signal: AbortSignal) => {
    const { id: sessionID, since } = candidate;
    const active = () => !signal.aborted && candidates.get(sessionID) === candidate && !stopped;
    const request = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    const settings = await options();
    const learn = settings.learn && candidate.learn;
    const compact = settings.compact && candidate.compact;
    if (!(learn || compact)) return;
    if (organizing || compacting() || quiet.isQuiet(sessionID) || !await deps.idle()) return Date.now() + MINUTE;
    const session = await deps.client().session.get({ sessionID }, request());
    const directory = session.location.directory;
    if (!directory || session.id !== sessionID || !ordinary(session) || await deps.isLead(sessionID) || !await deps.trusted(directory)) return;
    const client = deps.client(directory);
    const latest = async (limit: number) => (await client.message.list({ sessionID, order: 'desc', limit }, request())).data;
    const messages = await latest(learn ? 64 : 8);
    const turn = messages[0];
    const answer = lastAnswer(messages);
    if (!answer || turn?.type !== 'idle' || turn.outcome !== 'succeeded') return;
    if (session.model && session.model.providerID !== answer.model.providerID) return;

    const turnId = turn.id;
    const accountMatches = async () => !answer.credentialID
      || (await client.credential.list(request())).some(({ id, active }) => active && id === answer.credentialID);
    const fresh = async () => {
      if (!active() || !await deps.trusted(directory) || !await deps.idle() || await deps.isLead(sessionID)) return false;
      const current = await client.session.get({ sessionID }, request());
      if (!ordinary(current) || current.id !== sessionID || current.location.directory !== directory
        || current.model?.id !== session.model?.id || current.model?.providerID !== session.model?.providerID
        || archivedWithOverlay(sessionID, current.time.archived ?? null, await deps.readArchiveOverlay()) !== null) return false;
      if ((await latest(1))[0]?.id !== turnId || (await client.session.inbox.list({ sessionID }, request())).length) return false;
      const shells = await client.shell.list({ location: { directory } }, request());
      return !shells.data.some((shell) => shell.status === 'running') && await accountMatches() && active();
    };

    const projectId = learn && await deps.projectOf(directory);
    if (projectId) {
      if (Date.now() < lastActivity + LEARN_AFTER) return lastActivity + LEARN_AFTER;
      if (!deps.synced()) return Date.now() + MINUTE;
      const source = learningInput(messages, candidate.turns);
      if (source) {
        const { providerID, id } = answer.model;
        const override = settings.model.startsWith(providerID + '/') ? settings.model.slice(providerID.length + 1) : '';
        const model = { providerID, id: override || id, ...(override && settings.variant && { variant: settings.variant }) };
        const mayLearn = async () => {
          const latestSettings = await options();
          return latestSettings.learn && latestSettings.model === settings.model && latestSettings.variant === settings.variant
            && deps.synced() && projectId === await deps.projectOf(directory) && await fresh();
        };
        if (!await mayLearn()) return;
        const run = await history.reserve(sessionID, turnId, 'dream', settings.limit);
        if (!run) return;
        try {
          signal.throwIfAborted();
          const result = await client.experimental.generate.text({ model, prompt: source.prompt },
            { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
          signal.throwIfAborted();
          const proposal = parseLearning(result.text, source.evidence);
          if (proposal) await history.learn(run, proposal, projectId, mayLearn);
          else await history.finish(run, 'empty');
        } catch {
          await history.finish(run, signal.aborted ? 'cancelled' : 'failed');
        }
      }
      candidate.learn = false;
      candidate.turns = 0;
    }
    if (!compact || !active() || !answer.tokens) return;
    const model = await deps.readModel(sessionID, directory);
    if (!model?.window || !active() || model.id !== answer.model.id || model.providerID !== answer.model.providerID) return;
    const tokens = contextSize(answer.tokens);
    const growth = recentGrowth(messages, answer, tokens);
    const context = { before: tokens, limit: model.window, growth };
    const effectiveDelay = async () => {
      const config = await client.config.get(undefined, request());
      const rules = config.flatMap((item) => item.type === 'document' && item.info.compaction ? [item.info.compaction] : []);
      if (rules.findLast((item) => item.auto !== undefined)?.auto === false) return Infinity;
      const keep = rules.findLast((item) => item.keep?.tokens !== undefined)?.keep?.tokens ?? 15_000;
      return compactAfter(tokens, model, keep, growth);
    };
    const delay = await effectiveDelay();
    if (!Number.isFinite(delay)) return;
    const due = Math.max(since, turn.time.created, lastActivity) + delay;
    if (due > Date.now()) return due;
    const warm = () => deps.isWarm(sessionID, sleepLifetime(model));
    if (warm()) return Date.now() + 5 * MINUTE;

    await deps.runInArchiveQueue(sessionID, async () => {
      if (!active() || quiet.isQuiet(sessionID)) return;
      await quiet.mark(sessionID);
      let sent = false;
      try {
        const actual = await options();
        if (!actual.compact || !await fresh() || warm() || !quiet.isQuiet(sessionID)) return;
        if (await effectiveDelay() !== delay || !active()) return;
        const run = await history.reserve(sessionID, turnId, 'compact', actual.limit, context);
        if (!run) return;
        const id = createMessageId(Date.now());
        if (!active()) {
          await history.finish(run, 'cancelled');
          return;
        }
        pending.set(sessionID, {
          id: run, input: id, started: false, expires: Date.now() + 30 * MINUTE,
          sample: { modelID: model.id, providerID: model.providerID },
        });
        try {
          await client.session.compact({ sessionID, id, delivery: 'queue' }, request());
          sent = true;
          if (pending.has(sessionID)) await history.finish(run, 'requested');
        } catch {
          pending.delete(sessionID);
          await history.finish(run, signal.aborted ? 'cancelled' : 'failed');
        }
      } finally {
        if (!sent) quiet.unmark(sessionID);
      }
    });
  };

  const schedule = () => {
    clearTimeout(timer);
    if (stopped || checking || candidates.size === 0) return;
    const readyAt = (item: Candidate) => Math.max(item.due, lastActivity + (item.learn ? LEARN_AFTER : 2 * MINUTE));
    const next = Array.from(candidates.values()).reduce((a, b) => readyAt(a) <= readyAt(b) ? a : b);
    const due = readyAt(next);
    if (!Number.isFinite(due)) return;
    timer = setTimeout(async () => {
      const controller = new AbortController();
      checking = controller;
      let retry: number | undefined;
      try {
        retry = await inspect(next, controller.signal);
      } catch {
        retry = undefined;
      } finally {
        checking = undefined;
        if (candidates.get(next.id) === next) {
          if (retry !== undefined && retry < next.since + 24 * 60 * MINUTE) next.due = retry;
          else candidates.delete(next.id);
        }
        schedule();
      }
    }, Math.max(0, due - Date.now()));
    timer.unref?.();
  };

  const observe = (payload: JsonValue) => {
    if (stopped || !isJsonObject(payload) || !isJsonObject(payload.data)) return;
    const { type, data } = payload;
    if (type === 'credential.switched' || type === 'credential.updated' || type === 'provider.updated' || type === 'config.updated') {
      clear();
      return;
    }
    const id = data.sessionID;
    if (!isString(id) || !id || !isString(type)) return;
    measurements.observe(id, type, data);
    if (type === 'session.compaction.started' || type === 'session.compaction.ended' || type === 'session.compaction.failed') {
      const task = pending.get(id);
      if (task && type === 'session.compaction.started') task.started = data.inputID === task.input;
      else if (task && (data.inputID == null ? task.started : data.inputID === task.input)) {
        pending.delete(id);
        const done = type === 'session.compaction.ended';
        if (done && task.sample) measurements.watch(id, { run: task.id, ...task.sample });
        void history.finish(task.id, done ? 'done' : 'failed').catch(() => {});
      }
      return;
    }
    if (type !== 'session.execution.succeeded' && type !== 'session.execution.started' && type !== 'session.execution.failed'
      && type !== 'session.execution.interrupted' && type !== 'session.archived' && type !== 'session.deleted'
      && !(type === 'session.inbox.enqueued' && isRecord(data.item) && data.item.type === 'user')) return;
    lastActivity = Date.now();
    checking?.abort();
    const previous = candidates.get(id);
    if (previous && (type === 'session.execution.started' || type === 'session.inbox.enqueued')) {
      candidates.set(id, { ...previous, due: Infinity });
    } else candidates.delete(id);
    if (type === 'session.deleted') pending.delete(id);
    if (type === 'session.execution.succeeded') {
      const candidate = { id, since: lastActivity, turns: (previous?.turns ?? 0) + 1, learn: false, compact: false, due: Infinity };
      if (candidates.size >= 128) candidates.delete(candidates.keys().next().value ?? '');
      candidates.set(id, candidate);
      void options().then(({ learn, compact }) => {
        if (candidates.get(id) !== candidate) return;
        if (!learn && !compact) candidates.delete(id);
        else Object.assign(candidate, { learn, compact, due: candidate.since + (learn ? LEARN_AFTER : 2 * MINUTE) });
        schedule();
      }).catch(() => { if (candidates.get(id) === candidate) candidates.delete(id); });
    }
    schedule();
  };

  const clear = () => {
    checking?.abort();
    candidates.clear();
    measurements.clear();
    for (const task of pending.values()) delete task.sample;
    clearTimeout(timer);
  };
  return {
    observe, clear,
    stop() { stopped = true; clear(); pending.clear(); },
    async organize(run: () => Promise<void>) {
      if (checking || organizing || stopped || compacting()) return;
      organizing = true;
      try { await run(); } finally { organizing = false; }
    },
  };
}
