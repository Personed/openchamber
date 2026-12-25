import { z } from 'zod';
import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';

const githubUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.origin === 'https://github.com' && !url.username && !url.password && !url.hash;
});
const scopedGitHubUrl = (pattern: RegExp, requiresState = false) => githubUrl.refine((value) => {
  const url = new URL(value);
  return pattern.test(url.pathname) && (!requiresState || Boolean(url.searchParams.get('state')));
});

const statusSchema = z.object({
  state: z.enum(['unconfigured', 'registered', 'connected', 'reauth-required', 'storage-unavailable']),
  setupAvailable: z.boolean(),
  storage: z.enum(['protected', 'memory', 'unavailable']),
  app: z.object({
    id: z.number().int().positive(), slug: z.string().min(1),
    owner: z.object({ id: z.number().int().positive(), login: z.string().min(1), type: z.string().min(1) }),
    installationUrl: scopedGitHubUrl(/^\/apps\/[a-zA-Z0-9-]+\/installations\/new$/),
  }).optional(),
  user: z.object({ id: z.number().int().positive(), login: z.string().min(1) }).optional(),
  pending: z.object({
    kind: z.enum(['manifest', 'oauth']),
    phase: z.enum(['waiting', 'returned']),
  }).optional(),
});
export type GitHubAppSettingsStatus = z.infer<typeof statusSchema>;

const manifestSchema = z.object({
  action: scopedGitHubUrl(/^\/(?:settings|organizations\/[a-zA-Z0-9-]+\/settings)\/apps\/new$/, true),
  manifest: z.string().min(1),
});
const oauthSchema = z.object({ url: scopedGitHubUrl(/^\/login\/oauth\/authorize$/, true) });

type GitHubAppRequestBody = { organization?: string };

const appRequest = async <T>(
  route: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  isCurrentVisit: () => boolean,
  body?: GitHubAppRequestBody,
): Promise<T> => {
  const init: RuntimeFetchOptions = {
    signal,
    isCurrentVisit,
    cache: 'no-store',
    credentials: 'include',
  };
  if (body !== undefined) {
    init.method = 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await runtimeFetch(`/api/source-control/github/app/${route}`, init);
  if (!response.ok) throw new GitHubAppRequestError(response.status);
  return schema.parse(await response.json());
};

export class GitHubAppRequestError extends Error {
  constructor(readonly status: number) {
    super('GitHub App request failed');
  }
}

export const readGitHubAppSettings = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('status', statusSchema, signal, isCurrentVisit);
export const prepareGitHubAppManifest = (organization: string, signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('manifest/start', manifestSchema, signal, isCurrentVisit, organization ? { organization } : {});
export const prepareGitHubAppOAuth = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('oauth/start', oauthSchema, signal, isCurrentVisit, {});
export const completeGitHubAppSetup = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('complete', statusSchema, signal, isCurrentVisit, {});
export const disconnectGitHubApp = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('disconnect', statusSchema, signal, isCurrentVisit, {});
