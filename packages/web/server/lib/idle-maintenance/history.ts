import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AgentMemoryRuntime } from '../agent-memory/runtime.js';
import type { MemoryChangedEvent, MemoryEntry } from '../agent-memory/contracts.js';
import { writeJsonAtomic } from '../shared/atomic-json.js';
import type { Application } from '../shared/http-contracts.js';
import { isRecord } from '../shared/guards.js';
import { proposalSchema } from './policy.js';

const historySchema = z.array(z.object({
  id: z.string().min(1),
  at: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  kind: z.enum(['dream', 'compact']),
  status: z.enum(['started', 'requested', 'done', 'empty', 'pending', 'saved', 'undone', 'dismissed', 'failed', 'cancelled', 'unknown', 'saving', 'undoing']),
  proposal: proposalSchema.optional(),
  target: z.discriminatedUnion('scope', [
    z.object({ scope: z.literal('project'), projectId: z.string().min(1) }),
    z.object({ scope: z.literal('global') }),
  ]).optional(),
})).max(48);
type History = z.infer<typeof historySchema>;
type Run = History[number];
type Proposal = z.infer<typeof proposalSchema>;

export function maintenanceHistory(options: {
  dataDir: string;
  memory: AgentMemoryRuntime;
  memoryEnabled: () => Promise<boolean>;
  notify: (event: MemoryChangedEvent) => void;
}) {
  const file = path.join(options.dataDir, 'idle-maintenance.json');
  let tail = Promise.resolve();
  const persist = (entries: History) => writeJsonAtomic(fs, file, JSON.stringify(entries), 'pinned', 0o600);
  const read = async (): Promise<History> => {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = historySchema.parse(JSON.parse(raw));
    for (const run of entries) {
      if (!run.target || (run.status !== 'saving' && run.status !== 'undoing')) continue;
      const document = await options.memory.readSyncEntries(run.target);
      const found = document.entries.find((entry) => entry.id === run.id);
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

  const reserve = (sessionId: string, turnId: string, kind: Run['kind'], limit: number) => update(async (entries) => {
    const at = Date.now();
    if (entries.filter((entry) => entry.at > at - 86_400_000).length >= limit) return null;
    if (entries.some((entry) => entry.kind === kind && entry.sessionId === sessionId && entry.turnId === turnId)) return null;
    const id = randomUUID();
    entries.unshift({ id, sessionId, turnId, at, kind, status: 'started' });
    entries.splice(48);
    return id;
  });
  const finish = (id: string, status: Run['status']) => update(async (entries) => {
    const run = entries.find((item) => item.id === id);
    if (run && (run.status === 'started' || run.status === 'requested')) run.status = status;
  });

  const save = async (entries: History, run: Run, proposal: Proposal, target: NonNullable<Run['target']>, current: () => Promise<boolean>) => {
    run.target = target;
    run.status = 'saving';
    await persist(entries);
    const { title, body, type } = proposal;
    const written = await options.memory.learn(target, {
      id: run.id, sessionId: run.sessionId, createdAt: run.at, updatedAt: run.at, title, body, type,
    }, current);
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

  const unchanged = (entry: MemoryEntry | null, run: Run) => entry?.id === run.id && entry.sessionId === run.sessionId
    && entry.createdAt === run.at && entry.updatedAt === run.at;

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
    run.status = 'undoing';
    await persist(entries);
    const result = await options.memory.importEntry(run.target, id, null,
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
          if (item.status === 'saved' && item.target) {
            const key = options.memory.resolveTarget(item.target).key;
            const document = documents.get(key) ?? options.memory.read(item.target);
            documents.set(key, document);
            const entry = (await document).entries.find((candidate) => unchanged(candidate, item));
            if (entry) return { ...item, saved: { title: entry.title, body: entry.body, scope: item.target.scope } };
          }
          const stale = (item.status === 'started' || item.status === 'requested') && item.at < Date.now() - 1_800_000;
          return stale ? { ...item, status: 'unknown' } : item;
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
  return { reserve, finish, learn, registerRoutes };
}
