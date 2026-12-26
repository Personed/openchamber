import { z } from 'zod';
import type { GitHubAppCredentials } from './app-credentials.js';
import { githubAppPermissionSchema, manifestPermissions, matchesPermissions, profilePermissions, type GitHubAppMode, type GitHubAppProfile } from './app-permissions.js';

type App = GitHubAppCredentials['app'];
type Authorization = NonNullable<GitHubAppCredentials['authorization']>;
type OAuthInput = { code: string; verifier: string; redirectUri: string };
type GithubHeaders = { Accept: string; 'X-GitHub-Api-Version': string; Authorization?: string };

const apiOrigin = 'https://api.github.com';
const tokenUrl = 'https://github.com/login/oauth/access_token';
const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const loginSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/);
const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/);
const secretSchema = z.string().min(1).max(8192).regex(/^[!-~]+$/);
const userSchema = z.object({ id: idSchema, login: loginSchema });
const registrationSchema = z.object({
  id: idSchema, slug: slugSchema, client_id: secretSchema,
  owner: userSchema.extend({ type: z.enum(['User', 'Organization']) }),
  public: z.boolean().optional(),
  permissions: githubAppPermissionSchema,
  events: z.array(z.string()),
});
const appSchema = registrationSchema.extend({ client_secret: secretSchema });
const tokenSchema = z.object({
  access_token: secretSchema, refresh_token: secretSchema,
  token_type: z.string().refine((value) => value.toLowerCase() === 'bearer'),
  expires_in: z.number().int().positive().max(365 * 24 * 60 * 60),
  refresh_token_expires_in: z.number().int().positive().max(365 * 24 * 60 * 60),
});
const scopedSchema = z.object({
  token: secretSchema,
  expires_at: z.string().datetime({ offset: true }),
  app: z.object({ client_id: secretSchema }),
  user: userSchema,
  installation: z.object({
    account: z.object({ id: idSchema }),
    permissions: githubAppPermissionSchema,
    repository_selection: z.enum(['all', 'selected']),
  }),
});
const repositoryListSchema = z.object({ total_count: z.number().int().nonnegative(), repositories: z.array(z.object({
  id: idSchema, owner: z.object({ login: loginSchema }), name: z.string().min(1).max(100), full_name: z.string().min(1).max(201),
})) });

export class GitHubAppError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'GitHubAppError';
    this.code = code;
    this.status = status;
  }
}

const invalidResponse = () => new GitHubAppError('GITHUB_APP_INVALID_RESPONSE', 502, 'GitHub returned an invalid App response.');
const reauth = () => new GitHubAppError('GITHUB_APP_REAUTH_REQUIRED', 401, 'GitHub App authorization expired or was revoked.');
const permissionMismatch = () => new GitHubAppError('GITHUB_APP_PERMISSION_MISMATCH', 403, 'Review the GitHub App permissions and approve them on GitHub.');
export const developmentRequired = () => new GitHubAppError('GITHUB_APP_DEVELOPMENT_REQUIRED', 403, 'Authorize GitHub App development access first.');
const exactRegistration = (registration: z.infer<typeof registrationSchema>, mode: GitHubAppMode) =>
  registration.public !== true && registration.events.length === 0
  && matchesPermissions(registration.permissions, manifestPermissions(mode), mode === 'read');

export const createGitHubAppAPI = ({ fetchImpl = fetch, now = Date.now }: {
  fetchImpl?: typeof fetch;
  now?: () => number;
} = {}) => {
  const read = async <T>(url: string, init: RequestInit, schema: z.ZodType<T>, permissionScoped = false): Promise<T> => {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12_000) });
    } catch {
      throw new GitHubAppError('GITHUB_APP_UPSTREAM_UNAVAILABLE', 502, 'Could not reach GitHub.');
    }
    if (!response.ok) {
      if (response.status === 429 || (response.status === 403 && (response.headers.get('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'))) {
        throw new GitHubAppError('GITHUB_APP_RATE_LIMITED', 429, 'GitHub rate limit reached. Retry later.');
      }
      if (permissionScoped && [403, 404, 422].includes(response.status)) throw permissionMismatch();
      throw new GitHubAppError('GITHUB_APP_UPSTREAM_REJECTED', response.status === 401 ? 401 : 502, 'GitHub rejected the App request.');
    }
    try {
      const payload = schema.safeParse(await response.json());
      if (!payload.success) throw invalidResponse();
      return payload.data;
    } catch {
      throw invalidResponse();
    }
  };
  const githubHeaders = (accessToken?: string) => {
    const headers: GithubHeaders = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return headers;
  };

  const verifyPrivate = async (registration: z.infer<typeof registrationSchema>) => {
    if (registration.public === false) return;
    if (registration.public === true) throw permissionMismatch();
    try {
      const response = await fetchImpl(`${apiOrigin}/apps/${encodeURIComponent(registration.slug)}`, {
        headers: githubHeaders(), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
      });
      const missing = z.object({ message: z.literal('Not Found'), status: z.union([z.literal('404'), z.literal(404)]).optional() });
      if (response.status === 404 && !response.headers.has('retry-after') && response.headers.get('x-ratelimit-remaining') !== '0'
        && missing.safeParse(await response.json()).success) return;
    } catch { throw permissionMismatch(); }
    throw permissionMismatch();
  };

  const convert = async (code: string, mode: GitHubAppMode = 'read'): Promise<App> => {
    const payload = await read(`${apiOrigin}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST', headers: githubHeaders(),
    }, appSchema);
    if (!exactRegistration(payload, mode)) throw permissionMismatch();
    if (mode === 'development') await verifyPrivate(payload);
    const app = { id: payload.id, slug: payload.slug, clientId: payload.client_id, clientSecret: payload.client_secret, owner: payload.owner };
    return mode === 'development' ? { ...app, mode } : app;
  };
  const issue = async (app: App, fields: Record<string, string>): Promise<Authorization> => {
    const result = await read(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...fields }).toString(),
    }, z.union([tokenSchema, z.object({ error: z.string() })]));
    if ('error' in result) {
      if (['bad_refresh_token','invalid_grant','bad_verification_code'].includes(result.error)) throw reauth();
      throw new GitHubAppError('GITHUB_APP_UPSTREAM_REJECTED', 502, 'GitHub rejected the App authorization.');
    }
    const token = result;
    const timestamp = now();
    const user = await read(`${apiOrigin}/user`, { headers: githubHeaders(token.access_token) }, userSchema);
    if (app.owner.type === 'User' && user.id !== app.owner.id) {
      throw new GitHubAppError('GITHUB_APP_OWNER_MISMATCH', 403, 'Authorize this private App using the account that owns it.');
    }
    return { user, accessToken: token.access_token, refreshToken: token.refresh_token,
      expiresAt: timestamp + token.expires_in * 1000, refreshTokenExpiresAt: timestamp + token.refresh_token_expires_in * 1000 };
  };
  const exchange = (app: App, { code, verifier, redirectUri }: OAuthInput) => issue(app, { code, code_verifier: verifier, redirect_uri: redirectUri });
  const refresh = async (app: App, previous: Authorization) => {
    const grant = await issue(app, { grant_type: 'refresh_token', refresh_token: previous.refreshToken });
    if (grant.user.id !== previous.user.id) throw reauth();
    return grant;
  };
  const verifyRegistration = async (app: App, authorization: Authorization, mode: GitHubAppMode) => {
    const result = await read(`${apiOrigin}/apps/${encodeURIComponent(app.slug)}`, {
      headers: githubHeaders(authorization.accessToken),
    }, registrationSchema);
    if (!exactRegistration(result, mode) || result.id !== app.id
      || result.slug !== app.slug || result.client_id !== app.clientId || result.owner.id !== app.owner.id
      || result.owner.type !== app.owner.type) throw permissionMismatch();
    await verifyPrivate(result);
  };
  const scopeRepository = async (app: App, authorization: Authorization, { installationId, targetId, repositoryId, expectedRepository, profile = 'clone' }: {
    installationId: number; targetId: number; repositoryId: number; expectedRepository: { owner: string; name: string }; profile?: GitHubAppProfile;
  }) => {
    if (profile !== 'clone' && (app.mode !== 'development' || authorization.mode !== 'development' || !authorization.grantEpoch)) throw developmentRequired();
    const permissions = profilePermissions(profile);
    if (app.owner.id !== targetId || !idSchema.safeParse(installationId).success || !idSchema.safeParse(repositoryId).success) {
      throw new GitHubAppError('GITHUB_APP_REPOSITORY_UNAVAILABLE', 403, 'The repository is outside the connected App.');
    }
    const result = await read(`${apiOrigin}/applications/${encodeURIComponent(app.clientId)}/token/scoped`, {
      method: 'POST',
      headers: { ...githubHeaders(), 'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}` },
      body: JSON.stringify({ access_token: authorization.accessToken, target_id: targetId,
        repository_ids: [repositoryId], permissions }),
    }, scopedSchema, profile !== 'clone');
    if (result.app.client_id !== app.clientId || result.user.id !== authorization.user.id || result.installation.account.id !== targetId
      || !Number.isFinite(Date.parse(result.expires_at)) || Date.parse(result.expires_at) <= now()) throw invalidResponse();
    if (!matchesPermissions(result.installation.permissions, permissions, profile === 'clone')) throw permissionMismatch();
    const scopedRepos = await read(`${apiOrigin}/user/installations/${installationId}/repositories?per_page=100`, {
      headers: githubHeaders(result.token),
    }, repositoryListSchema);
    const repository = scopedRepos.repositories[0];
    if (scopedRepos.total_count !== 1 || scopedRepos.repositories.length !== 1 || repository?.id !== repositoryId) throw invalidResponse();
    if (repository.owner.login !== expectedRepository.owner || repository.name !== expectedRepository.name
      || repository.full_name !== `${expectedRepository.owner}/${expectedRepository.name}`) {
      throw new GitHubAppError('GITHUB_APP_AUTHORIZATION_CHANGED', 409, 'The GitHub repository changed. Refresh the repository list.');
    }
    return result.token;
  };
  return { convert, exchange, refresh, scopeRepository, verifyRegistration };
};
