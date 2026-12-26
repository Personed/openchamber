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

const modeSchema = z.enum(['read', 'development']);
export type GitHubAppMode = z.infer<typeof modeSchema>;

const statusSchema = z.object({
  state: z.enum(['unconfigured', 'registered', 'connected', 'reauth-required', 'storage-unavailable']),
  setupAvailable: z.boolean(),
  storage: z.enum(['protected', 'memory', 'unavailable']),
  app: z.object({
    id: z.number().int().positive(), slug: z.string().min(1),
    owner: z.object({ id: z.number().int().positive(), login: z.string().min(1), type: z.string().min(1) }),
    mode: modeSchema.optional(),
    settingsUrl: scopedGitHubUrl(/^\/(?:settings|organizations\/[a-zA-Z0-9-]+\/settings)\/apps\/[a-zA-Z0-9-]+$/).optional(),
    installationUrl: scopedGitHubUrl(/^\/apps\/[a-zA-Z0-9-]+\/installations\/new$/),
  }).optional(),
  authorizationMode: modeSchema.optional(),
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

type GitHubAppRequestBody = { organization?: string; mode?: GitHubAppMode };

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
  if (!response.ok) {
    const data = z.object({ code: z.string() }).safeParse(await response.json().catch(() => null));
    throw new GitHubAppRequestError(response.status, data.success ? data.data.code : undefined);
  }
  return schema.parse(await response.json());
};

export class GitHubAppRequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super('GitHub App request failed');
  }
}

export const readGitHubAppSettings = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('status', statusSchema, signal, isCurrentVisit);
export const prepareGitHubAppManifest = (organization: string, mode: GitHubAppMode, signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('manifest/start', manifestSchema, signal, isCurrentVisit, organization ? { organization, mode } : { mode });
export const prepareGitHubAppOAuth = (mode: GitHubAppMode, signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('oauth/start', oauthSchema, signal, isCurrentVisit, { mode });
export const completeGitHubAppSetup = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('complete', statusSchema, signal, isCurrentVisit, {});
export const disconnectGitHubApp = (signal: AbortSignal, isCurrentVisit: () => boolean) =>
  appRequest('disconnect', statusSchema, signal, isCurrentVisit, {});
