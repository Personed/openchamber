import { createHash } from 'node:crypto';
import type { MemoryEntry } from '../agent-memory/contracts.js';
import { MEMORY_BODY_MAX_LENGTH } from '../agent-memory/runtime.js';

const normalized = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const facts = (body: string) => body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

// Only the digest and the old boundary survive in the journal. The source of
// truth for the words themselves stays in the memory file, including for undo.
export function fingerprint(entry: MemoryEntry) {
  return createHash('sha256').update(JSON.stringify([
    entry.id, entry.sessionId, entry.createdAt, entry.updatedAt, entry.type, entry.title, entry.body,
  ])).digest('hex');
}

export function consolidate(entries: MemoryEntry[], incoming: MemoryEntry, learned: (entry: MemoryEntry) => boolean) {
  const known = new Set<string>();
  for (const entry of entries) {
    if (entry.flagged || entry.type !== incoming.type) continue;
    for (const line of facts(entry.body)) known.add(normalized(line));
  }
  const proposed = facts(incoming.body);
  const additions = proposed.filter((line) => {
    const key = normalized(line);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  if (!additions.length) return null;

  // A topic match alone could be a correction. Require a repeated fact and
  // never rewrite or reorder old text, even when the model paraphrases it.
  const original = entries.find((entry) => !entry.flagged && entry.sessionId === incoming.sessionId
    && entry.type === incoming.type && normalized(entry.title) === normalized(incoming.title));
  if (!original) return { value: { ...incoming, body: additions.join('\n') } };
  const existing = new Set(facts(original.body).map(normalized));
  if (!proposed.some((line) => existing.has(normalized(line))) || !learned(original)
    || original.updatedAt >= incoming.updatedAt) return { value: incoming };
  const body = [original.body, ...additions].join('\n');
  if (body.length > MEMORY_BODY_MAX_LENGTH) return { value: incoming };
  return { value: { ...original, body, updatedAt: incoming.updatedAt }, original };
}
