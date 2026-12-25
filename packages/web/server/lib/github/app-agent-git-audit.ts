import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { GitHubAppError } from './app-api.js';

const schema = z.object({
  operationId: z.string().uuid(), action: z.enum(['prepare', 'commit', 'push']), phase: z.enum(['started', 'succeeded', 'failed', 'outcome-unknown']),
  sessionId: z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/), installationId: z.number().int().positive(),
  repositoryId: z.number().int().positive(), appId: z.number().int().positive(), userId: z.number().int().positive(), revision: z.number().int().positive(),
  branch: z.string().regex(/^openchamber\/agent-[a-f0-9]{24}$/), headSha: z.string().regex(/^[a-f0-9]{40}$/),
  resultSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  code: z.string().regex(/^GITHUB_APP_[A-Z_]+$/).max(100).optional(),
});
const journalSchema = schema.extend({ initiator: z.literal('agent'), startedAt: z.number(), finishedAt: z.number().optional() });
const unavailable = () => new GitHubAppError('GITHUB_APP_AGENT_AUDIT_UNAVAILABLE', 503, 'The agent Git audit journal is unavailable or full. No new publication was started.');
const MAX_RECORDS = 8192;
const MAX_RECORD_BYTES = 4096;

export function createGithubAppAgentGitAudit({ dataDir }: { dataDir: string }) {
  const directory = path.join(dataDir, 'github-agent-git-audit');
  return async (input: z.input<typeof schema>) => {
    try {
      const event = schema.parse(input);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(directory)).isDirectory()) throw unavailable();
      const file = path.join(directory, `${event.operationId}.json`);
      if (event.phase === 'started') {
        if ((await fs.readdir(directory)).length >= MAX_RECORDS) throw unavailable();
        const content = JSON.stringify({ ...event, initiator: 'agent', startedAt: Date.now() });
        if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw unavailable();
        const opened = await fs.open(file, 'wx', 0o600);
        try { await opened.writeFile(content); await opened.sync(); } finally { await opened.close(); }
        return;
      }
      const lockPath = `${file}.finish.lock`;
      const lock = await fs.open(lockPath, 'wx', 0o600);
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        const info = await fs.lstat(file);
        if (!info.isFile() || info.size > MAX_RECORD_BYTES) throw unavailable();
        const previous = journalSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
        if (previous.phase !== 'started' || previous.operationId !== event.operationId || previous.action !== event.action
          || previous.sessionId !== event.sessionId || previous.repositoryId !== event.repositoryId || previous.installationId !== event.installationId
          || previous.appId !== event.appId || previous.userId !== event.userId || previous.revision !== event.revision || previous.branch !== event.branch
          || previous.headSha !== event.headSha) throw unavailable();
        const content = JSON.stringify({ ...event, initiator: 'agent', startedAt: previous.startedAt, finishedAt: Date.now() });
        if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw unavailable();
        const opened = await fs.open(temporary, 'wx', 0o600);
        try { await opened.writeFile(content); await opened.sync(); } finally { await opened.close(); }
        await fs.rename(temporary, file);
      } finally {
        await fs.unlink(temporary).catch(() => undefined);
        await lock.close();
        await fs.unlink(lockPath).catch(() => undefined);
      }
    } catch { throw unavailable(); }
  };
}
