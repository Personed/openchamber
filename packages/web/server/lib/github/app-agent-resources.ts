import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writePrivateFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { digestMutationInput } from '../source-control/mutation-executor.js';
import { githubCiInput } from './app-ci.js';
import { GitHubAppError } from './app-api.js';
import { readAgentHead } from './app-agent-git.js';
import type { GithubAppAgentSnapshot } from './app-agent-policy.js';

const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const shaSchema = z.string().regex(/^[a-f0-9]{40}$/);
const userSchema = z.object({ id: positiveId, login: z.string().max(100) });
const safeText = (max: number) => z.string().min(1).max(max).refine(value => value.trim().length > 0
  && [...value].every(character => character === '\n' || (character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127))
  && !/(?:^|\n)\s*\/\S|@[a-z0-9_-]+|(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d|<[^>]*>/i.test(value));
const title = safeText(200).refine(value => !value.includes('\n'));
const body = safeText(8_000);
const textEdit = z.strictObject({ title, body: body.optional() });
const numberedEdit = textEdit.extend({ number: positiveId });
const numberInput = z.strictObject({ number: positiveId });
const listInput = z.strictObject({ page: positiveId.max(100).default(1) });
const schemas = {
  'github.pr.list': listInput,
  'github.pr.get': numberInput,
  'github.pr.create': textEdit,
  'github.pr.update': numberedEdit,
  'github.issue.list': listInput,
  'github.issue.get': numberInput,
  'github.issue.create': textEdit,
  'github.issue.update': numberedEdit,
  'github.issue.comment': z.strictObject({ number: positiveId, body }),
  'github.ci.read': githubCiInput,
} as const;

export const GITHUB_APP_AGENT_RESOURCE_ACTIONS = Object.freeze(Object.keys(schemas));
type Action = keyof typeof schemas;
type Profile = 'pull-read' | 'pull-write' | 'issue-read' | 'issue-write' | 'ci-read';
type Grant = {
  repository: { id: number; owner: string; name: string; fullName: string; defaultBranch: string; private: boolean; archived: boolean; disabled: boolean };
  accessToken: string;
  identity: { appId: number; userId: number; grantEpoch: string; mode: string };
};
type Context = { sessionId: string; directory: string; callId: string; signal?: AbortSignal | undefined };
const contextSchema = z.object({ sessionId: z.string().min(1).max(256), directory: z.string().min(1).max(8192), callId: z.string().min(1).max(256).refine(value => value.trim() === value), signal: z.instanceof(AbortSignal).optional() });
type WritePayload = { title?: string; body?: string | undefined; head?: string; base?: string; draft?: boolean; maintainer_can_modify?: boolean };
type ResourceOptions = {
  authorizeSession(input: Pick<Context, 'sessionId'|'directory'>): Promise<GithubAppAgentSnapshot>;
  revalidateSession(snapshot: GithubAppAgentSnapshot): Promise<GithubAppAgentSnapshot | void>;
  catalog: { authorizeRepository(installationId: number, repositoryId: number, profile: Profile): Promise<Grant> };
  ledgerDirectory: string;
  gitBinary?: string;
  fetchImpl?: typeof fetch;
  readHead?: (snapshot: GithubAppAgentSnapshot) => Promise<{ headSha: string }>;
};
const errors = {
  GITHUB_APP_AGENT_INVALID_REQUEST: [400, 'Invalid managed GitHub action or input.'],
  GITHUB_APP_AGENT_DENIED: [403, 'This action is outside the authorized GitHub agent project.'],
  GITHUB_APP_AGENT_AUTHORIZATION_CHANGED: [409, 'The authorized GitHub agent identity or repository has changed.'],
  GITHUB_APP_AGENT_TARGET_CHANGED: [409, 'The GitHub action target has changed. Refresh and retry.'],
  GITHUB_APP_AGENT_CONFLICT: [409, 'This agent call was already recorded with different input.'],
  GITHUB_APP_AGENT_OUTCOME_UNKNOWN: [409, 'The GitHub write may have landed. Inspect GitHub before starting a new action.'],
  GITHUB_APP_AGENT_INVALID_RESPONSE: [502, 'GitHub returned an invalid or unexpected response.'],
  GITHUB_APP_AGENT_UNAVAILABLE: [502, 'Could not read GitHub.'],
  GITHUB_APP_AGENT_STORAGE_UNAVAILABLE: [503, 'GitHub agent action storage is unavailable.'],
  GITHUB_APP_AGENT_CANCELLED: [409, 'GitHub agent action was cancelled before dispatch.'],
  GITHUB_APP_AGENT_REJECTED: [422, 'GitHub rejected the requested action.'],
  GITHUB_APP_REAUTH_REQUIRED: [401, 'Reconnect GitHub App to continue.'],
  GITHUB_APP_RATE_LIMITED: [429, 'GitHub rate limit reached. Retry later.'],
} as const;
type FailureCode = keyof typeof errors;
const isFailureCode = (value: string): value is FailureCode => Object.hasOwn(errors, value);
const failure = (code: FailureCode) => new GitHubAppError(code, errors[code][0], errors[code][1]);
const parse = <T, Value>(schema: z.ZodType<T>, value: Value) => {
  const result = schema.safeParse(value);
  if (!result.success) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
  return result.data;
};
const isAction = (value: string): value is Action => Object.hasOwn(schemas, value);
const writes = (action: Action) => action.endsWith('.create') || action.endsWith('.update') || action.endsWith('.comment');
const profileFor = (action: Action): Profile => action.startsWith('github.pr.')
  ? writes(action) ? 'pull-write' : 'pull-read'
  : action.startsWith('github.issue.') ? writes(action) ? 'issue-write' : 'issue-read' : 'ci-read';
const ensureActive = (signal?: AbortSignal) => {
  if (signal?.aborted) throw failure('GITHUB_APP_AGENT_CANCELLED');
};

const entity = z.object({
  id: positiveId, number: positiveId, title: z.string().max(1_024), body: z.string().max(1_000_000).nullable(),
  state: z.enum(['open', 'closed']), user: userSchema.nullable(),
});
const pullSchema = entity.extend({
  draft: z.boolean(), merged: z.boolean().optional(),
  head: z.object({ sha: shaSchema, ref: z.string().max(256), repo: z.object({ id: positiveId }).nullable() }),
  base: z.object({ ref: z.string().max(256), repo: z.object({ id: positiveId }) }),
});
const issueSchema = entity.extend({ pull_request: z.object({}).optional() });
const refSchema = z.object({ ref: z.string(), object: z.object({ type: z.literal('commit'), sha: shaSchema }) });
const commentSchema = z.object({ id: positiveId, body: z.string(), user: userSchema, issue_url: z.string() });
type Pull = z.output<typeof pullSchema>;
type RedactText = (value: string) => string;
const safeEntity = (item: z.output<typeof entity>, redact: RedactText) => ({
  id: item.id, number: item.number, title: redact(item.title), body: redact(item.body ?? '').slice(0, 24_000),
  state: item.state, author: item.user ? redact(item.user.login) : null, untrustedContent: true,
});
const safePull = (pull: Pull, redact: RedactText) => ({
  ...safeEntity(pull, redact), headSha: pull.head.sha, head: redact(pull.head.ref), base: redact(pull.base.ref), draft: pull.draft,
});
const checkSchema = z.object({
  id: positiveId, name: z.string().max(1_024), head_sha: shaSchema,
  status: z.enum(['queued','in_progress','completed','waiting','requested','pending']),
  conclusion: z.enum(['success','failure','neutral','cancelled','skipped','timed_out','action_required','stale','startup_failure']).nullable(),
});
const statusSchema = z.object({ id: positiveId, context: z.string().max(1_024), state: z.enum(['success','pending','error','failure']) });
const runSchema = checkSchema.extend({ check_suite_id: positiveId.nullish(), repository: z.object({ id: positiveId }), run_attempt: positiveId });
const checkPage = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(checkSchema.extend({ check_suite: z.object({ id: positiveId }).nullish() })).max(100) });
const statusPage = z.object({ sha: shaSchema, total_count: z.number().int().nonnegative(), statuses: z.array(statusSchema).max(100) });
const runPage = z.object({ total_count: z.number().int().nonnegative(), workflow_runs: z.array(runSchema).max(100) });

const receiptSchema = z.strictObject({ number: positiveId, id: positiveId, headSha: shaSchema.optional(), commentId: positiveId.optional() });
type Receipt = z.output<typeof receiptSchema>;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const actorSchema = z.strictObject({ appId: positiveId, userId: positiveId, repositoryId: positiveId, installationId: positiveId,
  grantEpoch: z.string().min(1).max(256), revision: positiveId });
const recordSchema = z.strictObject({
  actor: actorSchema,
  action: z.enum(['github.pr.create','github.pr.update','github.issue.create','github.issue.update','github.issue.comment']),
  inputDigest: digestSchema, startedAt: z.number().int().nonnegative(), completedAt: z.number().int().nonnegative().optional(), state: z.enum(['running','succeeded','failed','outcome-unknown']),
  result: receiptSchema.optional(), errorCode: z.enum(Object.keys(errors)).optional(),
}).refine(record => (record.state === 'succeeded') === (record.result !== undefined)
  && (record.state === 'failed') === (record.errorCode !== undefined)
  && (record.state === 'running') === (record.completedAt === undefined));
const ledgerSchema = z.strictObject({
  version: z.literal(1), initiator: z.literal('agent'), sessionId: z.string().min(1).max(256),
  records: z.record(digestSchema, recordSchema),
});
type Ledger = z.output<typeof ledgerSchema>;
const storageLimit = 1_000;
const ledgerFor = (snapshot: GithubAppAgentSnapshot): Ledger => ({
  version: 1, initiator: 'agent', sessionId: snapshot.sessionId, records: {},
});
const loadLedger = async (file: string, snapshot: GithubAppAgentSnapshot) => {
  const initial = ledgerFor(snapshot);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1_024_000 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error();
    const ledger = ledgerSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
    const { records, ...recordMeta } = ledger;
    const { records: _empty, ...expectedMeta } = initial;
    if (digestMutationInput(recordMeta) !== digestMutationInput(expectedMeta) || Object.keys(records).length > storageLimit) throw new Error();
    return ledger;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return initial;
    throw failure('GITHUB_APP_AGENT_STORAGE_UNAVAILABLE');
  }
};
const saveLedger = (file: string, ledger: Ledger) => {
  try { writePrivateFileAtomic(file, JSON.stringify(ledgerSchema.parse(ledger))); }
  catch { throw failure('GITHUB_APP_AGENT_STORAGE_UNAVAILABLE'); }
};

export function createGithubAppAgentResources({
  authorizeSession, revalidateSession, catalog, ledgerDirectory, gitBinary = 'git', fetchImpl = fetch,
  readHead = (snapshot) => readAgentHead(snapshot, gitBinary),
}: ResourceOptions) {
  const execute = async <Input>(actionName: string, input: Input, suppliedContext: Context) => {
    const checked = contextSchema.safeParse(suppliedContext);
    if (!isAction(actionName) || !checked.success) throw failure('GITHUB_APP_AGENT_INVALID_REQUEST');
    const context = checked.data;
    const action = actionName;
    const parsed = schemas[action].safeParse(input);
    if (!parsed.success) throw failure('GITHUB_APP_AGENT_INVALID_REQUEST');
    const args = parsed.data;
    ensureActive(context.signal);
    const snapshot = await authorizeSession({ sessionId: context.sessionId, directory: context.directory });
    if (snapshot.sessionId !== context.sessionId) throw failure('GITHUB_APP_AGENT_DENIED');
    const verifyPolicy = async () => {
      ensureActive(context.signal);
      await revalidateSession(snapshot);
      ensureActive(context.signal);
    };
    const grant = await catalog.authorizeRepository(snapshot.installationId, snapshot.repositoryId, profileFor(action));
    const repo = grant.repository;
    if (grant.identity.appId !== snapshot.appId || grant.identity.userId !== snapshot.userId
      || grant.identity.grantEpoch !== snapshot.grantEpoch || grant.identity.mode !== 'development'
      || repo.id !== snapshot.repositoryId || repo.private !== snapshot.private || repo.defaultBranch !== snapshot.defaultBranch || repo.disabled
      || repo.fullName !== `${repo.owner}/${repo.name}` || snapshot.remoteUrl !== `https://github.com/${repo.fullName}.git`
      || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,98}$/.test(repo.owner) || !/^[a-zA-Z0-9_.-]{1,100}$/.test(repo.name)
      || repo.name === '.' || repo.name === '..' || !grant.accessToken || /[\r\n\0]/.test(grant.accessToken)) {
      throw failure('GITHUB_APP_AGENT_AUTHORIZATION_CHANGED');
    }
    const redact = (value: string) => value.replaceAll(grant.accessToken, '[redacted]');
    if (writes(action) && repo.archived) throw failure('GITHUB_APP_AGENT_DENIED');
    await verifyPolicy();
    const root = `/repos/${repo.owner}/${repo.name}`;
    const request = async <T>(relative: string, schema: z.ZodType<T>, method = 'GET', payload?: WritePayload, query?: Record<string, string>): Promise<T> => {
      await verifyPolicy();
      const url = new URL(root + relative, 'https://api.github.com');
      for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
      const signal = context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000);
      let response: Response;
      try {
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${grant.accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' };
        const options: RequestInit = { method, redirect: 'error', cache: 'no-store', signal, headers };
        if (payload) {
          options.body = JSON.stringify(payload);
        }
        response = await fetchImpl(url, options);
      } catch { throw failure('GITHUB_APP_AGENT_UNAVAILABLE'); }
      if (!response.ok) {
        if (response.status === 401) throw failure('GITHUB_APP_REAUTH_REQUIRED');
        if (response.status === 429 || (response.status === 403 && (response.headers.get('retry-after') !== null
          || response.headers.get('x-ratelimit-remaining') === '0'))) throw failure('GITHUB_APP_RATE_LIMITED');
        if (response.status === 403) throw failure('GITHUB_APP_AGENT_DENIED');
        if (response.status === 404 || response.status === 409) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
        if (response.status === 400 || response.status === 422) throw failure('GITHUB_APP_AGENT_REJECTED');
        throw failure('GITHUB_APP_AGENT_UNAVAILABLE');
      }
      try { return parse(schema, await response.json()); }
      catch { throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE'); }
    };
    const ownPull = (pull: Pull, expectedSha: string, number?: number) => {
      if ((number !== undefined && pull.number !== number) || pull.head.repo?.id !== repo.id || pull.base.repo.id !== repo.id
        || pull.head.ref !== snapshot.branch || pull.base.ref !== snapshot.defaultBranch || pull.head.sha !== expectedSha
        || pull.user?.id !== snapshot.userId || pull.state !== 'open' || pull.merged === true) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      return pull;
    };
    const getPull = async (number: number) => {
      const pull = await request(`/pulls/${number}`, pullSchema);
      if (pull.number !== number || pull.base.repo.id !== repo.id) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      return pull;
    };
    const getIssue = async (number: number) => {
      const issue = await request(`/issues/${number}`, issueSchema);
      if (issue.number !== number || issue.pull_request !== undefined) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      return issue;
    };
    const branchRef = async (branch: string) => {
      const parts = branch.split('/');
      if (!branch || branch.length > 256 || parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
        throw failure('GITHUB_APP_AGENT_DENIED');
      }
      const ref = await request(`/git/ref/heads/${parts.map(encodeURIComponent).join('/')}`, refSchema);
      if (ref.ref !== `refs/heads/${branch}`) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      return ref.object.sha;
    };
    const publishedHead = async () => {
      if (snapshot.branch === snapshot.defaultBranch) throw failure('GITHUB_APP_AGENT_DENIED');
      const head = await readHead(snapshot);
      if (!shaSchema.safeParse(head.headSha).success || await branchRef(snapshot.branch) !== head.headSha) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      return head.headSha;
    };
    const list = async <T>(relative: string, schema: z.ZodType<T>, page: number) => {
      const items = await request(relative, z.array(schema).max(100), 'GET', undefined, { per_page: '100', page: String(page), state: 'all' });
      return { items, nextPage: items.length === 100 && page < 100 ? page + 1 : null };
    };
    const readCI = async () => {
      const headSha = await publishedHead();
      const checks: z.output<typeof checkPage>['check_runs'] = [];
      const statuses = [];
      const runs = [];
      for (const kind of ['checks','statuses','runs'] as const) {
        let total: number | undefined;
        let seen = 0;
        for (let page = 1; page <= 10; page++) {
          const query = { per_page: '100', page: String(page) };
          const response = kind === 'checks'
            ? await request(`/commits/${headSha}/check-runs`, checkPage, 'GET', undefined, query)
            : kind === 'statuses' ? await request(`/commits/${headSha}/status`, statusPage, 'GET', undefined, query)
              : await request('/actions/runs', runPage, 'GET', undefined, { ...query, head_sha: headSha });
          if (total !== undefined && total !== response.total_count) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
          total = response.total_count;
          if (total > 1_000) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
          let count: number;
          if ('check_runs' in response) {
            if (response.check_runs.some(check => check.head_sha !== headSha)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
            checks.push(...response.check_runs);
            count = response.check_runs.length;
          } else if ('statuses' in response) {
            if (response.sha !== headSha) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
            statuses.push(...response.statuses);
            count = response.statuses.length;
          } else {
            if (response.workflow_runs.some(run => run.head_sha !== headSha || run.repository.id !== repo.id)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
            runs.push(...response.workflow_runs);
            count = response.workflow_runs.length;
          }
          seen += count;
          if (seen === total) break;
          if (count !== 100 || seen > total || page === 10) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
        }
      }
      if (new Set(checks.map(check => check.id)).size !== checks.length
        || new Set(statuses.map(status => status.id)).size !== statuses.length || new Set(runs.map(run => run.id)).size !== runs.length
        || await publishedHead() !== headSha) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
      const { requiredChecks = [] } = githubCiInput.parse(args);
      const succeeded = (item: z.output<typeof checkSchema>) => item.status === 'completed' && item.conclusion === 'success';
      const greenSuites = new Set(runs.filter(succeeded).map(run => run.check_suite_id));
      const proven = new Set(checks.filter(succeeded).map(check => check.name));
      for (const check of checks) if (!succeeded(check)) proven.delete(check.name);
      const optional = (check: typeof checks[number]) => check.status === 'completed' && check.conclusion === 'skipped'
        && check.check_suite != null && greenSuites.has(check.check_suite.id) && !requiredChecks.includes(check.name);
      const unverifiedChecks = requiredChecks.filter(name => !proven.has(name)).map(redact);
      const outcomes = [...checks.filter(check => !optional(check)), ...runs].map(item => item.status !== 'completed' ? 'pending'
        : item.conclusion === 'success' ? 'success'
          : item.conclusion === 'neutral' || item.conclusion === 'skipped' ? 'unknown' : 'failure');
      if (unverifiedChecks.length) outcomes.push('unknown');
      outcomes.push(...statuses.map(item => item.state === 'error' ? 'failure' : item.state));
      const state = outcomes.includes('failure') ? 'failure' : outcomes.includes('pending') ? 'pending'
        : outcomes.length > 0 && outcomes.every(outcome => outcome === 'success') ? 'success' : 'unknown';
      return { headSha, state, unverifiedChecks, untrustedContent: true,
        checks: checks.map(check => ({ ...check, name: redact(check.name) })),
        statuses: statuses.map(status => ({ ...status, context: redact(status.context) })),
        runs: runs.map(run => ({ ...run, name: redact(run.name) })),
      };
    };
    if (!writes(action)) {
      let result;
      if (action === 'github.pr.list') {
        const page = await list('/pulls', pullSchema, listInput.parse(args).page);
        if (page.items.some(item => item.base.repo.id !== repo.id)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
        result = { ...page, items: page.items.map(item => safePull(item, redact)) };
      } else if (action === 'github.pr.get') result = safePull(await getPull(numberInput.parse(args).number), redact);
      else if (action === 'github.issue.list') {
        const page = await list('/issues', issueSchema, listInput.parse(args).page);
        result = { ...page, items: page.items.filter(item => item.pull_request === undefined).map(item => safeEntity(item, redact)) };
      } else if (action === 'github.issue.get') result = safeEntity(await getIssue(numberInput.parse(args).number), redact);
      else result = await readCI();
      await verifyPolicy();
      return result;
    }

    const { records: _records, ...ledgerIdentity } = ledgerFor(snapshot);
    const ledgerFile = path.join(ledgerDirectory, digestMutationInput(ledgerIdentity) + '.json');
    const callKey = digestMutationInput(context.callId);
    const actor = actorSchema.parse({
      appId: snapshot.appId, userId: snapshot.userId, repositoryId: snapshot.repositoryId,
      installationId: snapshot.installationId, grantEpoch: snapshot.grantEpoch, revision: snapshot.revision,
    });
    const actorDigest = digestMutationInput(actor);
    const inputDigest = digestMutationInput({ action, args, actor, branch: snapshot.branch, remoteUrl: snapshot.remoteUrl });
    try { await fs.mkdir(ledgerDirectory, { recursive: true, mode: 0o700 }); }
    catch { throw failure('GITHUB_APP_AGENT_STORAGE_UNAVAILABLE'); }
    return withSourceControlFileLock(ledgerFile + '.lock', async () => {
      await verifyPolicy();
      const ledger = await loadLedger(ledgerFile, snapshot);
      const existing = ledger.records[callKey];
      if (existing) {
        if (existing.inputDigest !== inputDigest || existing.action !== action) throw failure('GITHUB_APP_AGENT_CONFLICT');
        if (existing.state === 'succeeded' && existing.result) return { ...existing.result, replayed: true };
        if (existing.state === 'failed' && existing.errorCode && isFailureCode(existing.errorCode)) throw failure(existing.errorCode);
        if (existing.state === 'running') {
          existing.state = 'outcome-unknown';
          existing.completedAt = Date.now();
          try { saveLedger(ledgerFile, ledger); } catch { throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN'); }
        }
        throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN');
      }
      if (Object.keys(ledger.records).length >= storageLimit) throw failure('GITHUB_APP_AGENT_STORAGE_UNAVAILABLE');
      let perform: () => Promise<Receipt>;
      if (action === 'github.pr.create' || action === 'github.pr.update') {
        const expectedSha = await publishedHead();
        const update = action === 'github.pr.update' ? numberedEdit.parse(args) : undefined;
        const owned = update ? Object.values(ledger.records).find(record => record.action === 'github.pr.create'
          && record.state === 'succeeded' && record.result?.number === update.number && digestMutationInput(record.actor) === actorDigest)?.result : undefined;
        if (update && !owned) throw failure('GITHUB_APP_AGENT_DENIED');
        const existingPull = update ? ownPull(await getPull(update.number), expectedSha, update.number) : undefined;
        if (existingPull && existingPull.id !== owned?.id) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
        if (!update) await branchRef(snapshot.defaultBranch);
        const edit = update ?? textEdit.parse(args);
        const payload: WritePayload = { title: edit.title };
        if (edit.body !== undefined) payload.body = edit.body;
        perform = async () => {
          if (await publishedHead() !== expectedSha) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
          if (update && ownPull(await getPull(update.number), expectedSha, update.number).id !== existingPull?.id) throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
          const answer = update
            ? await request(`/pulls/${update.number}`, pullSchema, 'PATCH', payload)
            : await request('/pulls', pullSchema, 'POST', { ...payload, head: snapshot.branch, base: snapshot.defaultBranch, draft: true, maintainer_can_modify: false });
          if (answer.title !== edit.title || (edit.body !== undefined && (answer.body ?? '') !== edit.body)
            || (existingPull && answer.id !== existingPull.id) || (!update && !answer.draft)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
          try { ownPull(answer, expectedSha, update?.number); } catch { throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE'); }
          return { number: answer.number, id: answer.id, headSha: expectedSha };
        };
      } else if (action === 'github.issue.create') {
        const edit = textEdit.parse(args);
        perform = async () => {
          const issue = await request('/issues', issueSchema, 'POST', edit);
          if (issue.pull_request !== undefined || issue.state !== 'open' || issue.user?.id !== snapshot.userId
            || issue.title !== edit.title || (edit.body !== undefined && (issue.body ?? '') !== edit.body)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
          return { number: issue.number, id: issue.id };
        };
      } else if (action === 'github.issue.update' || action === 'github.issue.comment') {
        const number = z.object({ number: positiveId }).parse(args).number;
        const owned = Object.values(ledger.records).find(record => record.action === 'github.issue.create'
          && record.state === 'succeeded' && record.result?.number === number && digestMutationInput(record.actor) === actorDigest)?.result;
        if (!owned) throw failure('GITHUB_APP_AGENT_DENIED');
        const issue = await getIssue(number);
        if (issue.id !== owned.id || issue.user?.id !== snapshot.userId || issue.state !== 'open') throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
        if (action === 'github.issue.update') {
          const edit = numberedEdit.parse(args);
          perform = async () => {
            const current = await getIssue(number);
            if (current.id !== issue.id || current.user?.id !== snapshot.userId || current.state !== 'open') throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
            const payload: WritePayload = { title: edit.title };
            if (edit.body !== undefined) payload.body = edit.body;
            const answer = await request(`/issues/${number}`, issueSchema, 'PATCH', payload);
            if (answer.id !== issue.id || answer.number !== number || answer.pull_request !== undefined || answer.title !== edit.title
              || (edit.body !== undefined && (answer.body ?? '') !== edit.body)) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
            return { number, id: issue.id };
          };
        } else {
          const comment = schemas['github.issue.comment'].parse(args);
          perform = async () => {
            const current = await getIssue(number);
            if (current.id !== issue.id || current.user?.id !== snapshot.userId || current.state !== 'open') throw failure('GITHUB_APP_AGENT_TARGET_CHANGED');
            const answer = await request(`/issues/${number}/comments`, commentSchema, 'POST', { body: comment.body });
            if (answer.body !== comment.body || answer.user.id !== snapshot.userId
              || answer.issue_url !== `https://api.github.com${root}/issues/${number}`) throw failure('GITHUB_APP_AGENT_INVALID_RESPONSE');
            return { number, id: issue.id, commentId: answer.id };
          };
        }
      } else throw failure('GITHUB_APP_AGENT_INVALID_REQUEST');

      await verifyPolicy();
      const mutation = recordSchema.parse({ action, actor, inputDigest, startedAt: Date.now(), state: 'running' });
      ledger.records[callKey] = mutation;
      saveLedger(ledgerFile, ledger);
      let receipt: Receipt;
      try { receipt = receiptSchema.parse(await perform()); }
      catch (error) {
        const definite = error instanceof GitHubAppError && error.status >= 400 && error.status < 500 && Object.hasOwn(errors, error.code);
        if (definite && error instanceof GitHubAppError) {
          const code = z.enum(Object.keys(errors)).parse(error.code);
          mutation.state = 'failed';
          mutation.errorCode = code;
        } else mutation.state = 'outcome-unknown';
        mutation.completedAt = Date.now();
        try { saveLedger(ledgerFile, ledger); } catch { throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN'); }
        if (definite) throw error;
        throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN');
      }
      mutation.state = 'succeeded';
      mutation.completedAt = Date.now();
      mutation.result = receipt;
      try { saveLedger(ledgerFile, ledger); }
      catch { throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN'); }
      try { await verifyPolicy(); } catch { throw failure('GITHUB_APP_AGENT_OUTCOME_UNKNOWN'); }
      return { ...receipt, replayed: false };
    }, { waitMs: 15_000 });
  };
  return { execute };
}
