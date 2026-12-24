import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AgentMemoryRuntime } from '../agent-memory/runtime.js';
import type { MemoryChangedEvent, MemoryEntry } from '../agent-memory/contracts.js';
import { writeJsonAtomic } from '../shared/atomic-json.js';
import type { Application } from '../shared/http-contracts.js';
import { isRecord } from '../shared/guards.js';
import { consolidate, fingerprint } from './consolidation.js';
import { proposalSchema } from './policy.js';

const historySchema = z.array(z.object({
  id: z.string().min(1),
  at: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  kind: z.enum(['dream', 'compact']),
  status: z.enum(['started', 'requested', 'done', 'empty', 'pending', 'saved', 'undone', 'dismissed', 'failed', 'cancelled', 'unknown', 'saving', 'undoing']),
  proposal: proposalSchema.optional(),
  context: z.object({
    before: z.number().int().positive(),
    limit: z.number().int().positive(),
    growth: z.number().int().nonnegative(),
    after: z.number().int().positive().optional(),
  }).optional(),
  signature: z.string().optional(),
  duplicate: z.boolean().optional(),
  extension: z.object({
    id: z.string().min(1),
    length: z.number().int().positive(),
    updatedAt: z.number().nonnegative(),
  }).optional(),
  target: z.discriminatedUnion('scope', [
    z.object({ scope: z.literal('project'), projectId: z.string().min(1) }),
    z.object({ scope: z.literal('global') }),
  ]).optional(),
})).max(48);
const details = { context: true, signature: true, duplicate: true, extension: true } as const;
const legacyJournal = z.array(historySchema.element.omit(details)).max(48);
const observations = z.array(historySchema.element.pick({ id: true, ...details })).max(48);
type History = z.infer<typeof historySchema>;
type Run = History[number];
type Proposal = z.infer<typeof proposalSchema>;

const unchanged = (entry: MemoryEntry | null, run: Run) => entry?.id === (run.extension?.id ?? run.id)
  && entry.sessionId === run.sessionId && entry.updatedAt === run.at
  && (run.signature ? fingerprint(entry) === run.signature : entry.createdAt === run.at);

export function maintenanceHistory(options: {
  dataDir: string;
  memory: AgentMemoryRuntime;
  memoryEnabled: () => Promise<boolean>;
  notify: (event: MemoryChangedEvent) => void;
}) {
  const file = path.join(options.dataDir, 'idle-maintenance.json');
  let tail = Promise.resolve();
  const metadata = path.join(options.dataDir, 'idle-maintenance-details.json');
  const persist = async (entries: History) => {
    await writeJsonAtomic(fs, metadata, JSON.stringify(observations.parse(entries)), 'pinned', 0o600);
    await writeJsonAtomic(fs, file, JSON.stringify(legacyJournal.parse(entries)), 'pinned', 0o600);
  };
  const readFile = async <T>(name: string, schema: z.ZodType<T>): Promise<T> => {
    try {
      return schema.parse(JSON.parse(await fs.readFile(name, 'utf8')));
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return schema.parse([]);
      throw error;
    }
  };
  const read = async (): Promise<History> => {
    const [journal, extra] = await Promise.all([readFile(file, legacyJournal), readFile(metadata, observations)]);
    const byId = new Map(extra.map((item) => [item.id, item]));
    const entries = journal.map((item) => ({ ...item, ...byId.get(item.id) }));
    for (const run of entries) {
      if (!run.target || (run.status !== 'saving' && run.status !== 'undoing')) continue;
      const document = await options.memory.readSyncEntries(run.target);
      const found = document.entries.find((entry) => unchanged(entry, run));
      if (found) {
        run.status = 'saved';
        delete run.proposal;
      } else if (run.status === 'undoing') run.status = 'undone';
      else run.status = run.proposal ? 'pending' : 'failed';
    }
    return entries;
  };
  const update = <T>(change: (entries: History) => Promise<T>) => {
    const operation = tail.then(async () => {
      const entries = await read();
      const result = await change(entries);
      await persist(entries);
      return result;
    });
    tail = operation.then(() => {}, () => {});
    return operation;
  };

  const reserve = (sessionId: string, turnId: string, kind: Run['kind'], limit: number, context?: Run['context']) => update(async (entries) => {
    const at = Date.now();
    if (entries.filter((entry) => entry.at > at - 86_400_000).length >= limit) return null;
    if (entries.some((entry) => entry.kind === kind && entry.sessionId === sessionId && entry.turnId === turnId)) return null;
    const id = randomUUID();
    entries.unshift(historySchema.element.parse({ id, sessionId, turnId, at, kind, status: 'started', context }));
    entries.splice(48);
    return id;
  });
  const finish = (id: string, status: Run['status']) => update(async (entries) => {
    const run = entries.find((item) => item.id === id);
    if (run && (run.status === 'started' || run.status === 'requested')) run.status = status;
  });

  const measure = (id: string, after: number) => update(async (entries) => {
    const run = entries.find((item) => item.id === id && item.kind === 'compact' && item.status === 'done');
    if (run?.context && run.context.after === undefined) run.context.after = after;
  });

  const save = async (entries: History, run: Run, proposal: Proposal, target: NonNullable<Run['target']>, current: () => Promise<boolean>) => {
    const document = await options.memory.readSyncEntries(target);
    const { title, body, type } = proposal;
    const plan = consolidate(document.entries, {
      id: run.id, sessionId: run.sessionId, createdAt: run.at, updatedAt: run.at, title, body, type,
    }, (entry) => target.scope === 'project' && entries.some((record) =>
      record.status === 'saved' && record.target?.scope === 'project' && record.target.projectId === target.projectId
      && record.signature && unchanged(entry, record)));
    if (!plan) {
      run.status = 'empty';
      run.duplicate = true;
      delete run.proposal;
      return;
    }
    run.target = target;
    run.status = 'saving';
    run.signature = fingerprint(plan.value);
    if (plan.original) {
      const { id, updatedAt } = plan.original;
      run.extension = { id, updatedAt, length: plan.original.body.length };
    }
    await persist(entries);
    const written = await options.memory.learn(target, plan.value, current, plan.original);
    if (written) {
      run.status = 'saved';
      options.notify(target);
    } else {
      run.status = 'empty';
    }
    delete run.proposal;
  };

  const learn = (id: string, proposal: Proposal, projectId: string, current: () => Promise<boolean>) => update(async (entries) => {
    const run = entries.find((item) => item.id === id && item.status === 'started');
    if (!run || !await current()) throw new Error('Stale learning pass');
    if (proposal.scope === 'global') {
      run.proposal = proposal;
      run.status = 'pending';
      return;
    }
    await save(entries, run, proposal, { scope: 'project', projectId }, current);
  });

  const review = (id: string, action: string) => update(async (entries) => {
    const run = entries.find((item) => item.id === id);
    if (!run || !await options.memoryEnabled()) return false;
    if (run.status === 'pending' && run.proposal?.scope === 'global') {
      if (action === 'dismiss') {
        delete run.proposal;
        run.status = 'dismissed';
      } else if (action === 'approve') {
        await save(entries, run, run.proposal, { scope: 'global' }, options.memoryEnabled);
      } else return false;
      return true;
    }
    if (run.status !== 'saved' || !run.target || action !== 'undo') return false;
    let restore: MemoryEntry | null = null;
    if (run.extension) {
      const document = await options.memory.readSyncEntries(run.target);
      const entry = document.entries.find((candidate) => unchanged(candidate, run));
      if (!entry || entry.body[run.extension.length] !== '\n') return false;
      restore = { ...entry, body: entry.body.slice(0, run.extension.length), updatedAt: run.extension.updatedAt };
    }
    run.status = 'undoing';
    await persist(entries);
    const result = await options.memory.importEntry(run.target, run.extension?.id ?? id, restore,
      (entry) => unchanged(entry, run),
      () => true);
    if (result !== 'applied') {
      run.status = 'saved';
      return false;
    }
    run.status = 'undone';
    options.notify(run.target);
    return true;
  });

  const registerRoutes = (app: Application) => {
    app.get('/api/idle-maintenance', async (_req, res) => {
      try {
        await tail;
        const showMemory = await options.memoryEnabled();
        const entries = await read();
        res.setHeader('Cache-Control', 'no-store');
        const visible = entries.filter((item) => showMemory || item.kind === 'compact');
        const documents = new Map<string, ReturnType<AgentMemoryRuntime['read']>>();
        const rows = await Promise.all(visible.map(async (item) => {
          const { signature: _signature, extension, ...visibleRun } = item;
          const row = { ...visibleRun, ...(extension && item.status === 'saved' && { consolidated: true }) };
          if (item.status === 'saved' && item.target) {
            const key = options.memory.resolveTarget(item.target).key;
            const document = documents.get(key) ?? options.memory.read(item.target);
            documents.set(key, document);
            const entry = (await document).entries.find((candidate) => unchanged(candidate, item));
            if (entry) return { ...row, saved: { title: entry.title, body: entry.body, scope: item.target.scope } };
          }
          const stale = (item.status === 'started' || item.status === 'requested') && item.at < Date.now() - 1_800_000;
          return stale ? { ...row, status: 'unknown' } : row;
        }));
        return res.json(rows);
      } catch {
        return res.sendStatus(503);
      }
    });
    app.post<unknown, { id: string; action: string }>('/api/idle-maintenance/:id/:action', async (req, res) => {
      try {
        if (!req.is('application/json')) return res.sendStatus(415);
        const { id, action } = req.params;
        return res.sendStatus(await review(id, action) ? 204 : 409);
      } catch {
        return res.sendStatus(503);
      }
    });
  };
  return { reserve, finish, measure, learn, registerRoutes };
}
