import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { execGit } from '../git-process/index.js';
import { isolateManagedHome, managedEnvironment } from '../git/managed-transport.js';
import { writePrivateFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { GitHubAppError } from './app-api.js';
import { verifyGithubAppImportedCheckout } from './app-import.js';
import type { GithubAppRepository } from './app-catalog.js';

const errors = {
  GITHUB_APP_AUTONOMY_INVALID_REQUEST: [400, 'Invalid GitHub App managed autonomy request.'],
  GITHUB_APP_AUTONOMY_DISABLED: [403, 'Managed GitHub operations have not been approved for this project.'],
  GITHUB_APP_AUTONOMY_DEVELOPMENT_REQUIRED: [403, 'Connect a GitHub App with the development grant before approving managed operations.'],
  GITHUB_APP_AUTONOMY_CONFLICT: [409, 'The project or authorization changed. Refresh and verify before approving again.'],
  GITHUB_APP_AUTONOMY_STORAGE_UNAVAILABLE: [503, 'Managed GitHub policy storage is unavailable.'],
  GITHUB_APP_AUTONOMY_AUTHORITY_UNAVAILABLE: [503, 'Current GitHub authorization could not be verified.'],
} as const;

type ErrorCode = keyof typeof errors;
const failure = (code: ErrorCode) => new GitHubAppError(code, errors[code][0], errors[code][1]);
const conflict = () => failure('GITHUB_APP_AUTONOMY_CONFLICT');
const disabled = () => failure('GITHUB_APP_AUTONOMY_DISABLED');
const storageError = () => failure('GITHUB_APP_AUTONOMY_STORAGE_UNAVAILABLE');
const invalid = () => failure('GITHUB_APP_AUTONOMY_INVALID_REQUEST');
const missing = (cause: unknown) => cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1).max(8192).refine(value => value.trim() === value && !/[\0\r\n]/.test(value));
const absoluteDirectory = text.refine(value => path.isAbsolute(value) && path.resolve(value) === value);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const attestationsSchema = z.strictObject({ reviewedWorkflows: z.literal(true), protectedRefs: z.literal(true), noBypass: z.literal(true), managedOnly: z.literal(true) });
const epoch = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const canonicalRemote = z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,98}\/[A-Za-z0-9_.-]{1,100}\.git$/);
const grantSchema = z.strictObject({ appId: id, userId: id, grantEpoch: epoch, mode: z.enum(['read','development']) });
type AgentGrant = z.infer<typeof grantSchema>;
const identitySchema = z.strictObject({ device: z.string().regex(/^\d+$/), inode: z.string().regex(/^\d+$/), created: z.number().finite() });
const policySchema = z.strictObject({
  directory: absoluteDirectory, installationId: id, repositoryId: id,
  remoteUrl: canonicalRemote, defaultBranch: text, private: z.boolean(), enabled: z.boolean(), revision: id,
  attestations: attestationsSchema,
  appId: id, userId: id, grantEpoch: epoch, commonIdentity: identitySchema,
});
type SavedPolicy = z.infer<typeof policySchema>;
const documentSchema = z.strictObject({ version: z.literal(1), policies: z.array(policySchema).max(1024) })
  .refine(({ policies }) => new Set(policies.map(policy => policy.directory)).size === policies.length);
export const githubAppAgentEnableSchema = z.strictObject({
  directory: absoluteDirectory, installationId: id, repositoryId: id, expectedRevision: revision, expectedPrivate:z.boolean(), expectedDefaultBranch:text.max(512), attestations: attestationsSchema,
});
export const githubAppAgentRevokeSchema = z.strictObject({ directory: absoluteDirectory, expectedRevision: revision });
type EnableInput = z.infer<typeof githubAppAgentEnableSchema>;
type RevokeInput = z.infer<typeof githubAppAgentRevokeSchema>;
const sessionSchema = z.strictObject({ sessionId: text.max(256), directory: absoluteDirectory });

export type GithubAppAgentSnapshot = {
  installationId: number; repositoryId: number; remoteUrl: string; defaultBranch: string; private: boolean;
  branch: string; sessionId: string; grantEpoch: string; appId: number; userId: number; revision: number;
  directory: string; projectDirectory: string; commonDirectory: string;
};

type PolicyDependencies = {
  dataDir: string; homeDirectory: string; gitBinary?: string;
  getAgentGrantIdentity: () => Promise<AgentGrant>;
  resolveAuthorizedRepository: (installationId: number, repositoryId: number) => Promise<GithubAppRepository>;
  resolveProjectDirectory: (directory: string) => Promise<string | null>;
};
const publicPolicy = ({ directory, installationId, repositoryId, remoteUrl, defaultBranch, private: isPrivate, enabled, revision, attestations }: SavedPolicy) =>
  ({ directory, installationId, repositoryId, remoteUrl, defaultBranch, private:isPrivate, enabled, revision, attestations });
const grantMatches = (policy: Pick<SavedPolicy,'appId'|'userId'|'grantEpoch'>, grant: AgentGrant) =>
  grant.mode === 'development' && policy.appId === grant.appId && policy.userId === grant.userId && policy.grantEpoch === grant.grantEpoch;
const endpointOf = (repository: GithubAppRepository, repositoryId: number) => {
  if (repository.id !== repositoryId || repository.disabled || repository.archived
    || repository.fullName !== `${repository.owner}/${repository.name}`
    || !/^[A-Za-z0-9][A-Za-z0-9-]{0,98}$/.test(repository.owner)
    || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.name) || ['.', '..'].includes(repository.name)) throw conflict();
  return `https://github.com/${repository.fullName}.git`;
};

export const githubAppAgentPolicyFailure = (cause: unknown) => {
  const parsed = z.object({ code: z.string() }).safeParse(cause);
  if (parsed.success) {
    const found = Object.entries(errors).find(([code]) => code === parsed.data.code);
    if (found) return new GitHubAppError(found[0], found[1][0], found[1][1]);
  }
  return failure('GITHUB_APP_AUTONOMY_AUTHORITY_UNAVAILABLE');
};

export const createGithubAppAgentPolicy = ({
  dataDir, homeDirectory, gitBinary = 'git', getAgentGrantIdentity, resolveAuthorizedRepository, resolveProjectDirectory,
}: PolicyDependencies) => {
  if (!path.isAbsolute(dataDir)) throw storageError();
  const file = path.join(dataDir,'github-app-agent-policy.json');
  const lock = file + '.lock';
  const read = async () => {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw storageError();
      return documentSchema.parse(JSON.parse(await fs.readFile(file,'utf8'))).policies;
    } catch (cause) {
      if (missing(cause)) return [];
      throw storageError();
    }
  };
  const write = (policies: SavedPolicy[]) => {
    try { writePrivateFileAtomic(file, JSON.stringify(documentSchema.parse({ version:1, policies }))); }
    catch { throw storageError(); }
  };
  const update = async <T>(operation: () => Promise<T>) => {
    try { return await withSourceControlFileLock(lock, operation); }
    catch (cause) {
      if (cause instanceof GitHubAppError) throw cause;
      throw storageError();
    }
  };
  const find = async (directory: string) => (await read()).find(policy => policy.directory === directory) ?? null;
  const parseDirectory = (directory: string) => {
    const parsed = absoluteDirectory.safeParse(directory);
    if (!parsed.success) throw invalid();
    return parsed.data;
  };
  const grant = async () => {
    try { return grantSchema.parse(await getAgentGrantIdentity()); }
    catch { throw failure('GITHUB_APP_AUTONOMY_AUTHORITY_UNAVAILABLE'); }
  };
  const getProject = async (directory: string) => {
    const root = await resolveProjectDirectory(directory);
    if (!root) throw disabled();
    if (!absoluteDirectory.safeParse(root).success) throw conflict();
    return root;
  };
  const repository = async (installationId: number, repositoryId: number) => {
    try { return await resolveAuthorizedRepository(installationId, repositoryId); }
    catch (cause) {
      if (cause instanceof Error && 'status' in cause && [401,403,404,409].some(status => status === cause.status)) throw conflict();
      throw failure('GITHUB_APP_AUTONOMY_AUTHORITY_UNAVAILABLE');
    }
  };
  const runGit = async (directory: string, args: string[]) => {
    const env = managedEnvironment(process.env,process.platform);
    isolateManagedHome(env,process.platform);
    const result = await execGit(gitBinary,args,{ cwd:directory, env, timeout:5_000, maxBuffer:128 * 1024, windowsHide:true });
    return result.stdout.replace(/\r?\n$/, '');
  };
  const verifyCheckout = async (directory: string, repositoryId: number, remoteUrl: string) => {
    try {
      await verifyGithubAppImportedCheckout({ homeDirectory, directory, repositoryId, remoteUrl, gitBinary });
      const common = path.join(directory,'.git');
      const stats = await fs.lstat(common,{ bigint:true });
      if (!stats.isDirectory() || await fs.realpath(common) !== common) throw conflict();
      return { common, identity:{ device:String(stats.dev), inode:String(stats.ino), created:Number(stats.birthtimeMs) } };
    } catch { throw conflict(); }
  };
  const verifyDirectory = async (directory: string, common: string, remoteUrl: string) => {
    try {
      if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory()) throw conflict();
      const output = await runGit(directory,['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','--git-dir']);
      const [root, commonDir, gitDir, ...extra] = output.split(/\r?\n/);
      if (!root || !commonDir || !gitDir || extra.length || root !== directory || await fs.realpath(commonDir) !== common) throw conflict();
      if (await fs.realpath(gitDir) !== gitDir || !(await fs.lstat(gitDir)).isDirectory()) throw conflict();
      if (gitDir !== common) {
        if (path.dirname(gitDir) !== path.join(common,'worktrees') || !(await fs.lstat(path.join(directory,'.git'))).isFile()) throw conflict();
        const back = (await fs.readFile(path.join(gitDir,'gitdir'),'utf8')).replace(/\r?\n$/, '');
        if (back !== path.join(directory,'.git')) throw conflict();
      } else if (common !== path.join(directory,'.git')) throw conflict();
      if (await runGit(directory,['remote','get-url','--all','origin']) !== remoteUrl
        || await runGit(directory,['remote','get-url','--push','--all','origin']) !== remoteUrl) throw conflict();
    } catch { throw conflict(); }
  };
  const verifyDefault = async (directory: string, branch: string) => {
    if (!text.max(512).safeParse(branch).success) throw conflict();
    try { await runGit(directory,['check-ref-format',`refs/heads/${branch}`]); }
    catch { throw conflict(); }
  };
  const nextRevision = (previous: SavedPolicy | null, expected: number) => {
    const current = previous?.revision ?? 0;
    if (current !== expected || !revision.safeParse(current).success) throw conflict();
    return current + 1;
  };
  const enable = async (input: EnableInput) => {
    const parsed = githubAppAgentEnableSchema.safeParse(input);
    if (!parsed.success) throw invalid();
    const { directory, installationId, repositoryId, expectedRevision, expectedPrivate, expectedDefaultBranch, attestations } = parsed.data;
    nextRevision(await find(directory), expectedRevision);
    if (await getProject(directory) !== directory) throw conflict();
    const authority = await grant();
    if (authority.mode !== 'development') throw failure('GITHUB_APP_AUTONOMY_DEVELOPMENT_REQUIRED');
    const repo = await repository(installationId,repositoryId);
    const remoteUrl = endpointOf(repo,repositoryId);
    if (repo.private !== expectedPrivate || repo.defaultBranch !== expectedDefaultBranch) throw conflict();
    const { common, identity } = await verifyCheckout(directory,repositoryId,remoteUrl);
    await verifyDirectory(directory,common,remoteUrl);
    await verifyDefault(directory,repo.defaultBranch);
    if (!grantMatches(authority,await grant())) throw conflict();
    return update(async () => {
      const policies = await read();
      const current = policies.find(policy => policy.directory === directory) ?? null;
      const value = policySchema.parse({ directory, installationId, repositoryId, remoteUrl, defaultBranch:repo.defaultBranch, private:repo.private,
        enabled:true, revision:nextRevision(current,expectedRevision), attestations,
        appId:authority.appId,userId:authority.userId,grantEpoch:authority.grantEpoch,commonIdentity:identity });
      write([...policies.filter(policy => policy.directory !== directory),value]);
      return publicPolicy(value);
    });
  };
  const revoke = async (input: RevokeInput) => {
    const parsed = githubAppAgentRevokeSchema.safeParse(input);
    if (!parsed.success) throw invalid();
    const { directory, expectedRevision } = parsed.data;
    return update(async () => {
      const policies = await read();
      const current = policies.find(policy => policy.directory === directory) ?? null;
      if (!current) throw conflict();
      const value = { ...current, enabled:false, revision:nextRevision(current,expectedRevision) };
      write([...policies.filter(policy => policy.directory !== directory),value]);
      return publicPolicy(value);
    });
  };
  const authorizeSession = async (input: {sessionId:string;directory:string}): Promise<GithubAppAgentSnapshot> => {
    const parsed = sessionSchema.safeParse(input);
    if (!parsed.success) throw invalid();
    const { directory, sessionId } = parsed.data;
    const projectDirectory = await getProject(directory);
    const current = await find(projectDirectory);
    if (!current?.enabled) throw disabled();
    const authority = await grant();
    if (!grantMatches(current,authority)) throw conflict();
    const repo = await repository(current.installationId,current.repositoryId);
    if (endpointOf(repo,current.repositoryId) !== current.remoteUrl || repo.defaultBranch !== current.defaultBranch || repo.private !== current.private) throw conflict();
    const branch = 'openchamber/agent-' + createHash('sha256').update(sessionId).digest('hex').slice(0,24);
    if (branch === current.defaultBranch) throw conflict();
    const { common, identity } = await verifyCheckout(projectDirectory,current.repositoryId,current.remoteUrl);
    if (!isDeepStrictEqual(current.commonIdentity, identity)) throw conflict();
    await verifyDirectory(directory,common,current.remoteUrl);
    if (!grantMatches(current,await grant()) || await getProject(directory) !== projectDirectory) throw conflict();
    const latest = await find(projectDirectory);
    if (!latest?.enabled) throw disabled();
    if (!isDeepStrictEqual(latest,current)) throw conflict();
    return { installationId:current.installationId, repositoryId:current.repositoryId, remoteUrl:current.remoteUrl,
      defaultBranch:current.defaultBranch, private:current.private, branch, sessionId, grantEpoch:current.grantEpoch, appId:current.appId, userId:current.userId,
      revision:current.revision, directory, projectDirectory, commonDirectory:common };
  };
  const revalidateSession = async (snapshot: GithubAppAgentSnapshot) => {
    const latest = await authorizeSession({ sessionId:snapshot.sessionId, directory:snapshot.directory });
    if (!isDeepStrictEqual(latest,snapshot)) throw conflict();
    return latest;
  };
  return Object.freeze({
    list: async () => (await read()).map(publicPolicy),
    get: async (directory: string) => {
      const current = await find(parseDirectory(directory));
      return current ? publicPolicy(current) : null;
    },
    enable,revoke,authorizeSession,revalidateSession,
  });
};
