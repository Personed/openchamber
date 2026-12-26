import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGithubAppAgentGitAudit } from './app-agent-git-audit.js';

const homes = [];
const event = {
  operationId: '11111111-1111-4111-8111-111111111111', action: 'push', phase: 'started', sessionId: 'session-1', installationId: 1,
  repositoryId: 2, appId: 3, userId: 4, revision: 5, branch: 'openchamber/agent-000000000000000000000000', headSha: 'a'.repeat(40),
};
const setup = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-agent-audit-'));
  homes.push(dataDir);
  return { dataDir, audit: createGithubAppAgentGitAudit({ dataDir }), journal: path.join(dataDir, 'github-agent-git-audit') };
};
afterEach(async () => { await Promise.all(homes.splice(0).map(home => fs.rm(home, { recursive: true, force: true }))); });

describe('GitHub App agent Git journal', () => {
  it('persists truthful agent metadata with a pinned SHA and a terminal outcome', async () => {
    const { audit, journal, dataDir } = await setup();
    await audit(event);
    const file = path.join(journal, `${event.operationId}.json`);
    const started = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(started).toMatchObject({ ...event, initiator: 'agent' });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await createGithubAppAgentGitAudit({ dataDir })({ ...event, phase: 'outcome-unknown', code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN' });
    const finished = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(finished).toMatchObject({ ...event, phase: 'outcome-unknown', code: 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN', startedAt: started.startedAt });
    await expect(audit({ ...event, phase: 'succeeded' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_AUDIT_UNAVAILABLE' });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(finished);
  });

  it('does not write arbitrary fields or accept a conflicting operation identity', async () => {
    const { audit, journal } = await setup();
    await audit({ ...event, accessToken: 'fixture-secret' });
    const file = path.join(journal, `${event.operationId}.json`);
    expect(await fs.readFile(file, 'utf8')).not.toContain('fixture-secret');
    await expect(audit({ ...event, repositoryId: 3, phase: 'succeeded' })).rejects.toMatchObject({ code: 'GITHUB_APP_AGENT_AUDIT_UNAVAILABLE' });
    expect(JSON.parse(await fs.readFile(file, 'utf8')).phase).toBe('started');
  });
});
