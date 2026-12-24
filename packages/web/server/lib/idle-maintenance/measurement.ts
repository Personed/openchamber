import { z } from 'zod';
import type { SessionMessageInfo } from '@opencode/client';
import { isRecord } from '../shared/guards.js';

type Answer = Extract<SessionMessageInfo, { type: 'assistant' }>;

export function contextSize(tokens: NonNullable<Answer['tokens']>) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

// In descending history the initial idle marker belongs to the current answer.
// Skip intermediate tool steps and stop at the first boundary, even on a miss.
export function recentGrowth(messages: SessionMessageInfo[], answer: Answer, before: number) {
  let previous = false;
  for (const message of messages.slice(1, 8)) {
    if (message.type === 'compaction' || message.type === 'model-switched' || message.type === 'agent-switched') return 0;
    if (message.type === 'idle') {
      if (previous || message.outcome !== 'succeeded') return 0;
      previous = true;
    } else if (message.type === 'assistant') {
      if (message.model.providerID !== answer.model.providerID || message.model.id !== answer.model.id
        || message.credentialID !== answer.credentialID || message.error || !message.time.completed) return 0;
      if (!previous) continue;
      const prior = message.tokens ? contextSize(message.tokens) : 0;
      return prior > 0 ? Math.max(0, before - prior) : 0;
    }
  }
  return 0;
}

const count = z.number().int().nonnegative();
const usage = z.object({ input: count, cache: z.object({ read: count, write: count }) });
type Sample = { run: string; providerID: string; modelID: string; step?: string };

// The summary's generation usage is not the compacted context. Wait for the
// first real request, without issuing a prompt or reading any more messages.
export function contextMeasurements(record: (run: string, tokens: number) => Promise<void>) {
  const samples = new Map<string, Sample>();
  const watch = (session: string, sample: Sample) => {
    if (samples.size >= 48) samples.delete(samples.keys().next().value ?? '');
    samples.set(session, sample);
  };
  const observe = (session: string, type: string, data: Record<string, unknown>) => {
    const sample = samples.get(session);
    if (!sample) return;
    if (type === 'session.step.started') {
      const model = data.model;
      if (!sample.step && typeof data.assistantMessageID === 'string' && data.assistantMessageID
        && isRecord(model) && model.providerID === sample.providerID && model.id === sample.modelID) {
        sample.step = data.assistantMessageID;
      } else samples.delete(session);
    } else if (type === 'session.step.ended') {
      samples.delete(session);
      if (!sample.step || sample.step !== data.assistantMessageID || data.finish === 'error') return;
      const result = usage.safeParse(data.tokens);
      if (!result.success) return;
      const { input, cache } = result.data;
      const after = input + cache.read + cache.write;
      if (Number.isSafeInteger(after) && after > 0) void record(sample.run, after).catch(() => {});
    } else if (type === 'session.step.failed' || type === 'session.execution.failed' || type === 'session.execution.interrupted'
      || type === 'session.compaction.started' || type === 'session.model.selected' || type.startsWith('session.revert.')
      || type === 'session.archived' || type === 'session.deleted') {
      samples.delete(session);
    }
  };
  return { watch, observe, clear: () => samples.clear() };
}
