import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { githubCiInput } from '../github/app-ci.js';
import type { JsonValue } from '../shared/json-values.js';
import type { AgentToolPayload } from './call-context.js';
import type { ControlOptions } from '../openchamber-control/contracts.js';
import type { createOpenCodeClient } from '../openchamber-sessions/opencode-client.js';

const toolName = 'openchamber_github';
const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const title = z.string().min(1).max(200);
const body = z.string().min(1).max(8000);
const empty = z.strictObject({});
const item = z.strictObject({ number });
const create = z.strictObject({ title, body: body.optional() });
const update = create.extend({ number });
const list = z.strictObject({ page: number.max(100).optional() });
export const GITHUB_AGENT_COMMIT_SCHEMA = z.strictObject({ paths: z.array(z.string().min(1).max(8192)).min(1).max(100), message: z.string().min(1).max(2000) });
const definitions = [
  ['github.branch.prepare', 'Prepare a task branch', 'Create or reuse this session’s assigned branch in its approved worktree', empty],
  ['github.commit', 'Commit selected files', 'Commit only the explicitly selected relative paths in the assigned task branch; paths and message', GITHUB_AGENT_COMMIT_SCHEMA],
  ['github.push', 'Push task branch', 'Push the committed HEAD of the assigned branch without force, deletion or changing the default branch', empty],
  ['github.pr.list', 'List pull requests', 'List pull requests in the approved repository, optional page', list],
  ['github.pr.get', 'Read a pull request', 'Read a pull request by number in the approved repository', item],
  ['github.pr.create', 'Open a draft pull request', 'Create a draft pull request from the assigned branch to the approved default base; title and optional body', create],
  ['github.pr.update', 'Update own pull request', 'Update title and optional body of an approved task’s own pull request by number', update],
  ['github.issue.list', 'List issues', 'List issues in the approved repository, optional page', list],
  ['github.issue.get', 'Read an issue', 'Read an issue by number in the approved repository', item],
  ['github.issue.create', 'Create an issue', 'Create an issue with title and optional body in the approved repository', create],
  ['github.issue.update', 'Update own issue', 'Update an issue created by this task, by number, title and optional body', update],
  ['github.issue.comment', 'Comment on own issue', 'Comment on an issue created by this task; number and body', z.strictObject({ number, body: body.min(1) })],
  ['github.ci.read', 'Read task branch CI', 'Check the pushed HEAD. Pass requiredChecks for exact job names that must succeed. Missing proof stays unknown. Inspect unverifiedChecks before waiting again.', githubCiInput],
] as const;
export const GITHUB_AGENT_TOOL = toolName;
export const GITHUB_AGENT_ACTION_DEFINITIONS = definitions.map(([action, title, description]) => ({ action, title, description }));
export const GITHUB_AGENT_ACTIONS: readonly string[] = GITHUB_AGENT_ACTION_DEFINITIONS.map(({ action }) => action);
export const GITHUB_AGENT_PARAMETERS = { requiredChecks: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 }, maxItems: 100 }, number: { type: 'integer', minimum: 1 }, page: { type: 'integer', minimum: 1, maximum: 100 }, title: { type: 'string', maxLength: 200 }, body: { type: 'string', maxLength: 8000 }, paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 }, message: { type: 'string', maxLength: 2000 } };

type GithubAgentCall = { sessionId: string; directory: string; callId: string; signal?: AbortSignal | undefined };
export type GithubAgentExecutor = (action: string, input: Record<string, JsonValue | undefined>, context: GithubAgentCall) => Promise<JsonValue>;
export interface GithubAgentToolDependencies {
  assertEnabled: () => Promise<void>;
  readSession: (sessionId: string, signal: AbortSignal) => Promise<GithubToolSession | null>;
  readMessage: (input: { sessionId: string; messageId: string; signal: AbortSignal }) => Promise<GithubToolMessage | null>;
  execute: GithubAgentExecutor;
}

const id = z.string().min(1).max(160);
const sessionSchema = z.object({ id, location: z.object({ directory: z.string().min(1) }) });
const callSchema = z.object({ id, type: z.literal('tool'), name: z.literal(toolName), state: z.object({ status: z.literal('running'), input: z.record(z.string(), z.json()) }) });
const messageSchema = z.object({ id, type: z.literal('assistant'), content: z.array(z.json()) });
type GithubToolSession = z.infer<typeof sessionSchema>;
type GithubToolMessage = z.infer<typeof messageSchema>;
type OpenCodeSessionApi = ReturnType<typeof createOpenCodeClient>['session'];
export const parseGithubToolSession = (value: Awaited<ReturnType<OpenCodeSessionApi['get']>>) => sessionSchema.safeParse(value).data ?? null;
export const parseGithubToolMessage = (value: Awaited<ReturnType<OpenCodeSessionApi['message']['get']>>) => messageSchema.safeParse(value).data ?? null;
const rawCall = z.object({ action: z.string(), parameters: z.record(z.string(), z.json()).optional() }).catchall(z.json());

class GithubToolRefusal extends Error {}
const refused = () => new GithubToolRefusal('Managed GitHub action does not match an active authorized session tool invocation.');
const canonicalInput = (input: AgentToolPayload['input'] | JsonValue | undefined, action: string) => {
  const parsed = rawCall.safeParse(input);
  if (!parsed.success) throw refused();
  const { action: requested, parameters, ...fields } = parsed.data;
  if (requested.trim() !== action && `github.${requested.trim()}` !== action) throw refused();
  const definition = definitions.find(([name]) => name === action);
  const values = definition?.[3].safeParse({ ...fields, ...parameters });
  if (!values?.success) { const unexpected = values?.error.issues.find((issue) => issue.code === 'unrecognized_keys')?.keys[0]; throw new GithubToolRefusal(unexpected ? `Invalid field ${JSON.stringify(unexpected.slice(0, 80))} for this GitHub action.` : 'Invalid fields for this GitHub action.'); }
  return values.data;
};

export const invokeGithubAgentTool = async ({ action, payload, options, githubAgent, assertWorkerAction }: {
  action: string; payload: AgentToolPayload; options: ControlOptions; githubAgent?: GithubAgentToolDependencies | undefined;
  assertWorkerAction?: ((action: string, options: ControlOptions) => Promise<void>) | undefined;
}) => {
  const args = canonicalInput(payload.input, action);
  if (!githubAgent || !assertWorkerAction || payload.tool !== toolName || payload.contextDirectory != null || payload.contextSessionId != null || options.hubCaller) throw refused();
  const caller = z.object({ sessionID: id, messageID: id, callID: id }).safeParse(payload);
  if (!caller.success) throw refused();
  const { sessionID, messageID, callID } = caller.data;
  const timeout = AbortSignal.timeout(5000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  await githubAgent.assertEnabled();
  const session = sessionSchema.safeParse(await githubAgent.readSession(sessionID, signal));
  if (!session.success || session.data.id !== sessionID) throw refused();
  const message = messageSchema.safeParse(await githubAgent.readMessage({ sessionId: sessionID, messageId: messageID, signal }));
  if (!message.success || message.data.id !== messageID) throw refused();
  const matches = message.data.content.flatMap((part) => {
    const parsed = callSchema.safeParse(part);
    return parsed.success && parsed.data.id === callID ? [parsed.data] : [];
  });
  if (matches.length !== 1 || !isDeepStrictEqual(canonicalInput(matches[0]?.state.input, action), args)) throw refused();
  signal.throwIfAborted();
  await assertWorkerAction(action, { ...options, contextSessionId: sessionID, contextMessageId: messageID, contextCallId: callID });
  await githubAgent.assertEnabled();
  options.signal?.throwIfAborted();
  return githubAgent.execute(action, args, { sessionId: sessionID, directory: session.data.location.directory, callId: createHash('sha256').update(messageID).digest('hex').slice(0, 32) + ':' + callID, signal: options.signal });
};

type GithubToolErrorResult = { message: string; kind: 'runtime' | 'usage'; code?: string };
export const githubToolError = (failure: Error) => {
  if (failure instanceof GithubToolRefusal) return { message: failure.message, kind: 'usage' as const };
  const known = z.object({ code: z.string().regex(/^GITHUB_APP_[A-Z_]+$/) }).safeParse(failure).data;
  const uncertain = known?.code === 'GITHUB_APP_AGENT_OUTCOME_UNKNOWN';
  const result: GithubToolErrorResult = { message: uncertain ? 'The remote result is uncertain. Do not retry automatically; inspect GitHub and the operation history first.' : known ? `Managed GitHub action refused (${known.code}). Check project authorization.` : 'Managed GitHub action unavailable or failed. Check project authorization and operation history.', kind: 'runtime' };
  if (known) result.code = known.code;
  return result;
};
