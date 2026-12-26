import { z } from 'zod';
import { runtimeFetch } from '@/lib/runtime-fetch';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const attestations = z.object({ reviewedWorkflows: z.literal(true), protectedRefs: z.literal(true), noBypass: z.literal(true), managedOnly: z.literal(true) });
const policy = z.object({
  directory: z.string().min(1), installationId: id, repositoryId: id,
  remoteUrl: z.string().min(1), private: z.boolean(), defaultBranch: z.string().min(1), enabled: z.boolean(), revision: id, attestations,
});
const envelope = z.object({ policy: policy.nullable() });
export type GitHubAutonomyPolicy = z.infer<typeof policy>;
export type GitHubAutonomyAttestations = z.infer<typeof attestations>;
export type GitHubAutonomySelection = { installationId: number; repositoryId: number; expectedPrivate: boolean; expectedDefaultBranch: string; attestations: GitHubAutonomyAttestations };
export type GitHubAutonomyFailure = 'conflict' | 'access' | 'unsupported' | 'unavailable';

export class GitHubAutonomyError extends Error {
  constructor(readonly reason: GitHubAutonomyFailure) { super(reason); }
}

type MutationBody = { expectedRevision: number } | ({ expectedRevision: number } & GitHubAutonomySelection);
const request = async (route: string, directory: string, signal: AbortSignal, isCurrentVisit: () => boolean, body?: MutationBody) => {
  const response = await runtimeFetch(`/api/source-control/github/app/autonomy${route}`, {
    signal, isCurrentVisit, cache: 'no-store', credentials: 'include',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ directory, ...body }) } : { query: { directory } }),
  });
  if (!response.ok) throw new GitHubAutonomyError(response.status === 409 ? 'conflict'
    : response.status === 401 || response.status === 403 ? 'access'
      : response.status === 404 || response.status === 501 ? 'unsupported' : 'unavailable');
  const data = envelope.safeParse(await response.json());
  if (!data.success || (body && !data.data.policy)) throw new GitHubAutonomyError('unavailable');
  return data.data.policy;
};

export const readGitHubAutonomy = (directory: string, signal: AbortSignal, isCurrentVisit: () => boolean) => request('', directory, signal, isCurrentVisit);
export const enableGitHubAutonomy = (directory: string, expectedRevision: number, selection: GitHubAutonomySelection, signal: AbortSignal, isCurrentVisit: () => boolean) =>
  request('/enable', directory, signal, isCurrentVisit, { expectedRevision, ...selection });
export const revokeGitHubAutonomy = (directory: string, expectedRevision: number, signal: AbortSignal, isCurrentVisit: () => boolean) =>
  request('/revoke', directory, signal, isCurrentVisit, { expectedRevision });
