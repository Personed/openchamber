import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { unwrapOpenCodeResponse } from './response-envelope.js';
import type { TurnStartReaderOptions } from './turn-start.js';

const checkpoint = z.object({
  session: z.string().regex(/^ses_[a-zA-Z0-9]+$/),
  user: z.string().regex(/^msg_[a-zA-Z0-9]+$/),
  at: z.number().int().positive(),
  delivery: z.string().regex(/^msg_[a-zA-Z0-9]+$/).optional(),
});
const chat = z.object({
  id: z.string(), time: z.object({ archived: z.number().nullish() }), parentID: z.string().nullish(),
  metadata: z.object({ openchamber: z.object({ kind: z.string().optional() }).optional() }).optional(),
});
const sessionMessage = z.object({
  type: z.string(), id: z.string(),
  metadata: z.object({ notice: z.string().optional() }).optional(),
});
const messages = z.object({ data: z.array(sessionMessage) });
const active = z.record(z.string(), z.unknown());

export interface RestartStorage {
  directory: string;
  isManaged: () => boolean;
}

export function createRestartJournal({ directory, isManaged }: RestartStorage) {
  const file = join(directory, 'interrupted-turns.json');
  const pending = new Map<string, z.infer<typeof checkpoint>>();
  try {
    const rows = z.array(checkpoint).parse(JSON.parse(readFileSync(file, 'utf8')));
    for (const row of rows) {
      if (row.at <= Date.now() && row.at > Date.now() - 86_400_000) pending.set(row.session, row);
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      console.warn('[recovery] Unreadable turn journal. Automatic recovery disabled.');
      return;
    }
  }
  const previous = new Map(pending);
  const save = () => {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(file + '.tmp', JSON.stringify([...pending.values()]), { mode: 0o600 });
      renameSync(file + '.tmp', file);
      return true;
    } catch {
      console.warn('[recovery] Cannot checkpoint interrupted turns');
      return false;
    }
  };
  const forget = (session: string) => {
    previous.delete(session);
    const row = pending.get(session);
    if (!row) return true;
    pending.delete(session);
    if (save()) return true;
    pending.set(session, row);
    return false;
  };
  const track = (session: string, user: string | undefined) => {
    if (!user || !isManaged() || pending.get(session)?.user === user) return;
    const row = checkpoint.safeParse({ session, user, at: Date.now() });
    if (!row.success) return;
    previous.delete(session);
    pending.set(session, row.data);
    save();
  };
  const takePrevious = () => {
    const rows = isManaged() ? [...previous.values()] : [];
    previous.clear();
    return rows;
  };
  const reserve = (session: string, id: string) => {
    const row = pending.get(session);
    if (!row || row.delivery === id) return true;
    if (row.delivery) return false;
    pending.set(session, { ...row, delivery: id });
    if (save()) return true;
    pending.set(session, row);
    return false;
  };
  return { track, forget, takePrevious, isManaged, reserve };
}

export async function needsContinuation(session: string, user: string, connection: TurnStartReaderOptions) {
  const read = async (path: string) => {
    const response = await (connection.fetchImpl ?? fetch)(connection.buildOpenCodeUrl(path, ''), {
      headers: { Accept: 'application/json', ...connection.getOpenCodeAuthHeaders() },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('OpenCode unavailable');
    return unwrapOpenCodeResponse(await response.json());
  };
  const path = '/api/session/' + encodeURIComponent(session);
  const record = chat.safeParse(await read(path));
  if (!record.success || record.data.id !== session || record.data.time.archived) return false;
  if (record.data.parentID || record.data.metadata?.openchamber?.kind === 'workflow-agent') return false;
  const page = messages.parse(await read(path + '/message?limit=50&order=desc'));
  for (const message of page.data) {
    if (message.type === 'idle') return false;
    if (message.type === 'synthetic' && message.metadata?.notice === 'opencode-restart') return false;
    if (message.type === 'user') {
      return message.id === user && !Object.hasOwn(active.parse(await read('/api/session/active')), session);
    }
  }
  return false;
}

const RESTART_RESUME_TIMEOUT_MS = 15 * 1000;
const RESTART_RESUME_TEXT =
  'OpenChamber restarted OpenCode while a response was still running. Continue from where you left off without repeating completed work.';

export const postRestartContinuation = async (sessionId: string, id: string, { buildOpenCodeUrl, getOpenCodeAuthHeaders, fetchImpl = fetch }: TurnStartReaderOptions, isCurrent: () => boolean) => {
  const fetchPath = `/api/session/${encodeURIComponent(sessionId)}/synthetic`;
  const response = await fetchImpl(buildOpenCodeUrl(fetchPath, ''), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...getOpenCodeAuthHeaders(),
    },
    body: JSON.stringify({
      id,
      text: RESTART_RESUME_TEXT,
      resume: true,
      delivery: 'steer',
      metadata: { notice: 'opencode-restart' },
    }),
    signal: AbortSignal.timeout(RESTART_RESUME_TIMEOUT_MS),
  });
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 409 && isCurrent()) {
    const messagePath = `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(id)}`;
    const result = await fetchImpl(buildOpenCodeUrl(messagePath, ''), {
      headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
      signal: AbortSignal.timeout(RESTART_RESUME_TIMEOUT_MS),
    });
    if (result.ok) {
      const receipt = sessionMessage.safeParse(unwrapOpenCodeResponse(await result.json()));
      if (receipt.success && receipt.data.type === 'synthetic' && receipt.data.id === id
        && receipt.data.metadata?.notice === 'opencode-restart') return;
    } else await result.body?.cancel().catch(() => undefined);
  }
  if (!response.ok) {
    const error: Error & { status?: number } = new Error(`OpenCode restart continuation failed with ${response.status}`);
    error.status = response.status;
    throw error;
  }
};
