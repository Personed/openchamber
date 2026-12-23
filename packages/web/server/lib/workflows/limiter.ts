import { readFileSync } from 'node:fs';
import { WorkflowAgentStopped } from './agent-session.js';

const MIB = 1024 ** 2;

const containerFreeMiB = () => {
  const fallback = () => Math.min(process.availableMemory(), 2048 * MIB - process.memoryUsage().rss) / MIB;
  try {
    const read = (name: string) => Number(readFileSync('/sys/fs/cgroup/' + name, 'utf8'));
    const limit = Math.min(2048 * MIB, read('memory.max'));
    const remaining = limit - read('memory.current');
    if (Number.isFinite(remaining)) return remaining / MIB;
    return fallback();
  } catch {
    return fallback();
  }
};

export const createLimiter = (limit: number, freeMiB?: () => number) => {
  type Target = { active: number; queue: (() => void)[]; timer?: ReturnType<typeof setTimeout> };
  const targets = new Map<string | null, Target>();
  const drain = (target: Target, nodeId: string | null) => {
    clearTimeout(target.timer);
    if (target.queue.length && freeMiB && nodeId === null) {
      const slots = Math.min(limit, 4, Math.max(1, Math.floor((freeMiB() - 384) / 320)));
      while (target.active < slots && target.queue.length) target.queue.shift()?.();
      if (target.queue.length && target.active < Math.min(4, limit)) {
        target.timer = setTimeout(() => drain(target, nodeId), 2000);
        target.timer.unref();
      }
    } else {
      while (target.active < limit && target.queue.length) target.queue.shift()?.();
    }
    if (!target.active && !target.queue.length) targets.delete(nodeId);
  };
  const acquire = (signal: AbortSignal, nodeId: string | null = null) => new Promise<() => void>((resolve, reject) => {
    if (signal.aborted) return reject(new WorkflowAgentStopped());
    const target: Target = targets.get(nodeId) ?? { active: 0, queue: [] };
    targets.set(nodeId, target);
    const grant = () => {
      signal.removeEventListener('abort', cancel);
      target.active += 1;
      resolve(() => {
        target.active -= 1;
        drain(target, nodeId);
      });
    };
    const cancel = () => {
      const index = target.queue.indexOf(grant);
      if (index !== -1) target.queue.splice(index, 1);
      drain(target, nodeId);
      reject(new WorkflowAgentStopped());
    };
    target.queue.push(grant);
    signal.addEventListener('abort', cancel, { once: true });
    drain(target, nodeId);
  });
  return { acquire };
};

export const createRunLimiterFactory = (
  limit: number, freeMiB = process.env.OPENCHAMBER_VERTRA === '1' ? containerFreeMiB : undefined,
) => {
  const local = freeMiB && createLimiter(limit, freeMiB);
  return () => {
    const run = createLimiter(limit);
    if (!local) return run;
    return {
      acquire: (signal: AbortSignal, nodeId: string | null = null) =>
        (nodeId === null ? local : run).acquire(signal, nodeId),
    };
  };
};
