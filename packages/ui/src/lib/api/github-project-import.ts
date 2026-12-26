import { z } from 'zod';
import { runtimeFetch } from '@/lib/runtime-fetch';

const base = '/api/source-control/github/app';
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nextPage = id.nullable();
const status = z.object({
  state: z.enum(['unconfigured', 'registered', 'connected', 'reauth-required', 'storage-unavailable']),
  setupAvailable: z.boolean(),
}).transform(({ state, setupAvailable }) => state === 'storage-unavailable' || setupAvailable ? state : 'browser-required' as const);
const installation = z.object({
  id, account: z.object({ id, login: z.string().min(1), type: z.enum(['User', 'Organization']) }),
  repositorySelection: z.enum(['all', 'selected']), suspended: z.boolean(),
});
const repository = z.object({
  id, owner: z.string().min(1), name: z.string().min(1), fullName: z.string().min(1), private: z.boolean(),
  defaultBranch: z.string(), archived: z.boolean(), disabled: z.boolean(),
});
const installations = z.object({ installations: z.array(installation), nextPage });
const repositories = z.object({ repositories: z.array(repository), nextPage });
const imported = z.object({ path: z.string().min(1), setupRequired: z.boolean().optional() });

export type GitHubProjectInstallation = z.infer<typeof installation>;
type GitHubProjectRepository = z.infer<typeof repository>;
export type GitHubProjectStatus = z.infer<typeof status>;
export type GitHubProjectImportFailure = 'unavailable' | 'unsupported' | 'access' | 'rate-limit' | 'conflict';
export type GitHubProjectPage<T> = { items: T[]; nextPage: number | null };

export class GitHubProjectImportError extends Error {
  constructor(readonly reason: GitHubProjectImportFailure) { super(reason); }
}

type Request = (path: string, init: RequestInit) => Promise<Response>;
const responseReason = (httpStatus: number): GitHubProjectImportFailure => {
  if (httpStatus === 401 || httpStatus === 403) return 'access';
  if (httpStatus === 404 || httpStatus === 501) return 'unsupported';
  if (httpStatus === 429) return 'rate-limit';
  if (httpStatus === 409) return 'conflict';
  return 'unavailable';
};

export const githubProjectImportClient = (request: Request = runtimeFetch) => {
  const read = async <T>(path: string, schema: z.ZodType<T>, init: RequestInit): Promise<T> => {
    const response = await request(`${base}${path}`, init);
    if (!response.ok) throw new GitHubProjectImportError(responseReason(response.status));
    const result = schema.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new GitHubProjectImportError('unavailable');
    return result.data;
  };
  const checkedId = (value: number) => {
    if (!id.safeParse(value).success) throw new GitHubProjectImportError('unavailable');
    return value;
  };
  return {
    status: (signal?: AbortSignal) => read('/status', status, { signal }),
    installations: async (page: number, signal?: AbortSignal): Promise<GitHubProjectPage<GitHubProjectInstallation>> => {
      const data = await read(`/installations?page=${checkedId(page)}`, installations, { signal });
      return { items: data.installations, nextPage: data.nextPage };
    },
    repositories: async (installationId: number, page: number, signal?: AbortSignal): Promise<GitHubProjectPage<GitHubProjectRepository>> => {
      const data = await read(`/installations/${checkedId(installationId)}/repositories?page=${checkedId(page)}`, repositories, { signal });
      return { items: data.repositories, nextPage: data.nextPage };
    },
    importRepository: async (installationId: number, repositoryId: number, signal?: AbortSignal) => read('/repositories/import', imported, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ installationId: checkedId(installationId), repositoryId: checkedId(repositoryId) }),
    }),
  };
};

export type GitHubProjectImportClient = ReturnType<typeof githubProjectImportClient>;
export const githubProjectImport = githubProjectImportClient();
