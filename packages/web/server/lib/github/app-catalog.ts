import { z } from 'zod';
import { githubAppProfileSchema, type GitHubAppProfile, type GitHubAppGrantIdentity } from './app-permissions.js';
import type { Application, QueryValue, RequestHandler, Response as RouteResponse } from '../shared/http-contracts.js';

const API_ORIGIN = 'https://api.github.com';
const API_PREFIX = '/api/source-control/github/app';
const INSTALLATIONS_PATH = '/user/installations';
const PAGE_SIZE = 100;
const MAX_PAGE = 10_000;
const TIMEOUT_MS = 15_000;

const failures = {
  GITHUB_APP_INVALID_REQUEST: [400, 'Invalid GitHub App catalog request'],
  GITHUB_APP_NOT_CONNECTED: [401, 'Connect a GitHub App to view repositories'],
  GITHUB_APP_REAUTH_REQUIRED: [401, 'Reconnect GitHub App to renew repository access'],
  GITHUB_APP_INSTALLATION_UNAVAILABLE: [403, 'GitHub App installation access is unavailable'],
  GITHUB_APP_REPOSITORY_UNAVAILABLE: [403, 'GitHub App repository access is unavailable'],
  GITHUB_APP_ACCESS_DENIED: [403, 'GitHub refused the catalog request'],
  GITHUB_APP_DEVELOPMENT_REQUIRED: [403, 'Authorize GitHub App development access first'],
  GITHUB_APP_PERMISSION_MISMATCH: [403, 'Review and approve the GitHub App permissions on GitHub'],
  GITHUB_APP_RATE_LIMITED: [429, 'GitHub rate limit reached. Try again later'],
  GITHUB_APP_AUTHORIZATION_CHANGED: [409, 'GitHub App authorization changed. Refresh the repository list'],
  GITHUB_APP_CATALOG_UNAVAILABLE: [502, 'GitHub repository catalog is temporarily unavailable'],
  GITHUB_APP_STORAGE_UNAVAILABLE: [503, 'GitHub App credential storage is unavailable'],
} as const;
type CatalogFailureCode = keyof typeof failures;
const catalogError = (code: CatalogFailureCode) => {
  const [status, message] = failures[code];
  return Object.assign(new Error(message), { status, code });
};
const publicError = (error: Error | null) => {
  if (error && 'code' in error) {
    switch (error.code) {
      case 'GITHUB_APP_INVALID_REQUEST':
      case 'GITHUB_APP_NOT_CONNECTED':
      case 'GITHUB_APP_REAUTH_REQUIRED':
      case 'GITHUB_APP_INSTALLATION_UNAVAILABLE':
      case 'GITHUB_APP_REPOSITORY_UNAVAILABLE':
      case 'GITHUB_APP_ACCESS_DENIED':
      case 'GITHUB_APP_DEVELOPMENT_REQUIRED':
      case 'GITHUB_APP_PERMISSION_MISMATCH':
      case 'GITHUB_APP_RATE_LIMITED':
      case 'GITHUB_APP_AUTHORIZATION_CHANGED':
      case 'GITHUB_APP_STORAGE_UNAVAILABLE':
        return catalogError(error.code);
      case 'GITHUB_APP_RATE_LIMIT': return catalogError('GITHUB_APP_RATE_LIMITED');
      case 'GITHUB_APP_REPOSITORY_NOT_AUTHORIZED': return catalogError('GITHUB_APP_REPOSITORY_UNAVAILABLE');
      case 'GITHUB_APP_OWNER_MISMATCH': return catalogError('GITHUB_APP_ACCESS_DENIED');
    }
  }
  return catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
};

const idSchema = z.number().int().positive();
const ownerSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,98}$/);
const nameSchema = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).refine((name) => name !== '.' && name !== '..');
const installationSchema = z.object({
  id: idSchema,
  account: z.object({ id: idSchema, login: ownerSchema, type: z.enum(['User', 'Organization']) }),
  repository_selection: z.enum(['all', 'selected']),
  suspended_at: z.string().nullable(),
}).transform(({ id, account, repository_selection, suspended_at }) => ({
  id, account, repositorySelection: repository_selection, suspended: suspended_at !== null,
}));
const repositorySchema = z.object({
  id: idSchema,
  owner: z.object({ id: idSchema, login: ownerSchema }),
  name: nameSchema,
  full_name: z.string(),
  private: z.boolean(),
  default_branch: z.string(),
  archived: z.boolean(),
  disabled: z.boolean(),
}).refine((repo) => repo.full_name === `${repo.owner.login}/${repo.name}`)
  .transform(({ id, owner, name, full_name, private: isPrivate, default_branch, archived, disabled }) => ({
    id, owner: owner.login, ownerId: owner.id, name, fullName: full_name, private: isPrivate, defaultBranch: default_branch, archived, disabled,
  }));

export type GithubAppRepository = Omit<z.output<typeof repositorySchema>, 'ownerId'>;
type GithubAppInstallation = z.output<typeof installationSchema>;

type AuthService = {
  getAgentGrantIdentity(): Promise<GitHubAppGrantIdentity>;
  getAccessToken(): Promise<string>;
  getCatalogOwnerId(expectedCatalogToken: string): Promise<number>;
  getRepositoryAccessToken(installationId: number, targetId: number, repositoryId: number, expectedCatalogToken: string, expectedRepository: { owner: string; name: string }, profile?: GitHubAppProfile): Promise<string>;
  invalidateAccessToken?(expectedToken: string): Promise<void>;
};
type CatalogPage<Item> = { items: Item[]; nextPage: number | null };
type RepositoryCredential = { repository: GithubAppRepository; accessToken: string };
type AgentRepositoryCredential = RepositoryCredential & { identity: GitHubAppGrantIdentity };
const sameIdentity = (a: GitHubAppGrantIdentity, b: GitHubAppGrantIdentity) => a.appId === b.appId
  && a.userId === b.userId && a.grantEpoch === b.grantEpoch && a.mode === b.mode;

const requestIdSchema = z.union([idSchema, z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(idSchema);
const positiveId = (input: QueryValue | number | undefined) => {
  const id = requestIdSchema.safeParse(input);
  if (!id.success) throw catalogError('GITHUB_APP_INVALID_REQUEST');
  return id.data;
};
const pageOf = (input: QueryValue | number | undefined) => {
  const page = input === undefined ? 1 : positiveId(input);
  if (page > MAX_PAGE) throw catalogError('GITHUB_APP_INVALID_REQUEST');
  return page;
};
const nextPageOf = (link: string | null, path: string, page: number, total: number, count: number) => {
  const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(link ?? '');
  const next = page + 1;
  if (match?.[1]) {
    let url: URL;
    try { url = new URL(match[1]); }
    catch { throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE'); }
    if (url.origin !== API_ORIGIN || url.username || url.password || url.pathname !== path || url.searchParams.get('page') !== String(next)) {
      throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    }
    if (next > MAX_PAGE) throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    return next;
  }
  if (page * PAGE_SIZE < total && count > 0) {
    if (next > MAX_PAGE) throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    return next;
  }
  return null;
};

export const createGithubAppCatalog = (auth: AuthService, { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {}) => {
  const accessToken = async () => {
    try {
      const token = await auth.getAccessToken();
      if (!token || /[\r\n\0]/.test(token)) throw catalogError('GITHUB_APP_REAUTH_REQUIRED');
      return token;
    } catch (error) { throw publicError(error instanceof Error ? error : null); }
  };
  const catalogOwnerId = async (token: string) => {
    try {
      const owner = idSchema.safeParse(await auth.getCatalogOwnerId(token));
      if (!owner.success) throw catalogError('GITHUB_APP_ACCESS_DENIED');
      return owner.data;
    } catch (error) { throw publicError(error instanceof Error ? error : null); }
  };
  const assertCurrentAuthority = async (token: string, ownerId: number) => {
    if (await accessToken() !== token) throw catalogError('GITHUB_APP_REAUTH_REQUIRED');
    if (await catalogOwnerId(token) !== ownerId) throw catalogError('GITHUB_APP_AUTHORIZATION_CHANGED');
  };
  const throwProviderFailure = async (response: Response, token: string): Promise<never> => {
    if (response.status === 401) {
      await auth.invalidateAccessToken?.(token).catch(() => undefined);
      throw catalogError('GITHUB_APP_REAUTH_REQUIRED');
    }
    if (response.status === 429 || (response.status === 403
      && (response.headers.get('retry-after') !== null || response.headers.get('x-ratelimit-remaining') === '0'))) {
      throw catalogError('GITHUB_APP_RATE_LIMITED');
    }
    if ([403, 404].includes(response.status)) throw catalogError('GITHUB_APP_ACCESS_DENIED');
    throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
  };
  const readPage = async <Item>(token: string, path: string, key: 'installations' | 'repositories', itemSchema: z.ZodType<Item>, page: number, signal: AbortSignal): Promise<CatalogPage<Item>> => {
    const url = new URL(path, API_ORIGIN);
    url.searchParams.set('per_page', String(PAGE_SIZE));
    url.searchParams.set('page', String(page));
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        redirect: 'error', cache: 'no-store', signal,
      });
    } catch { throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE'); }
    if (!response.ok) return throwProviderFailure(response, token);
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE'); }
    const parsed = z.looseObject({ total_count: z.number().int().nonnegative() }).safeParse(payload);
    if (!parsed.success) throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    const items = z.array(itemSchema).max(PAGE_SIZE).safeParse(parsed.data[key]);
    if (!items.success || (items.data.length === 0 && (page - 1) * PAGE_SIZE < parsed.data.total_count)) throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    return { items: items.data, nextPage: nextPageOf(response.headers.get('link'), path, page, parsed.data.total_count, items.data.length) };
  };
  const installationsPage = (token: string, page: number, signal: AbortSignal) => readPage(token, INSTALLATIONS_PATH, 'installations', installationSchema, page, signal);
  const findInstallation = async (token: string, ownerId: number, id: number, signal: AbortSignal): Promise<GithubAppInstallation> => {
    let page: number | null = 1;
    while (page !== null) {
      const result = await installationsPage(token, page, signal);
      const installation = result.items.find((item) => item.id === id);
      if (installation && installation.account.id === ownerId && !installation.suspended) return installation;
      if (installation) break;
      page = result.nextPage;
    }
    throw catalogError('GITHUB_APP_INSTALLATION_UNAVAILABLE');
  };
  const repositoriesPage = async (token: string, installation: GithubAppInstallation, page: number, signal: AbortSignal) => {
    const result = await readPage(token, `${INSTALLATIONS_PATH}/${installation.id}/repositories`, 'repositories', repositorySchema, page, signal);
    if (result.items.some((repo) => repo.ownerId !== installation.account.id || repo.owner.toLowerCase() !== installation.account.login.toLowerCase())) throw catalogError('GITHUB_APP_CATALOG_UNAVAILABLE');
    return { items: result.items.map(({ ownerId: _ownerId, ...repo }) => repo), nextPage: result.nextPage };
  };
  const findAuthorizedRepository = async (installationId: number, repositoryId: number) => {
    const id = positiveId(installationId);
    const repoId = positiveId(repositoryId);
    const token = await accessToken();
    const ownerId = await catalogOwnerId(token);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const installation = await findInstallation(token, ownerId, id, signal);
    let page: number | null = 1;
    while (page !== null) {
      const result = await repositoriesPage(token, installation, page, signal);
      const repository = result.items.find((item) => item.id === repoId);
      if (repository && !repository.disabled) return { repository, installation, catalogToken: token, ownerId };
      if (repository) break;
      page = result.nextPage;
    }
    throw catalogError('GITHUB_APP_REPOSITORY_UNAVAILABLE');
  };
  const agentIdentity = async () => {
    let identity: GitHubAppGrantIdentity;
    try { identity = await auth.getAgentGrantIdentity(); }
    catch (error) { throw publicError(error instanceof Error ? error : null); }
    if (identity.mode !== 'development') throw catalogError('GITHUB_APP_DEVELOPMENT_REQUIRED');
    return identity;
  };
  async function authorizeRepository(installationId: number, repositoryId: number, profile?: 'clone'): Promise<RepositoryCredential>;
  async function authorizeRepository(installationId: number, repositoryId: number, profile: Exclude<GitHubAppProfile, 'clone'>): Promise<AgentRepositoryCredential>;
  async function authorizeRepository(installationId: number, repositoryId: number, profile: GitHubAppProfile = 'clone'): Promise<RepositoryCredential | AgentRepositoryCredential> {
    if (!githubAppProfileSchema.safeParse(profile).success) throw catalogError('GITHUB_APP_INVALID_REQUEST');
    const { repository, installation, catalogToken, ownerId } = await findAuthorizedRepository(installationId, repositoryId);
    await assertCurrentAuthority(catalogToken, ownerId);
    if (profile !== 'clone' && repository.archived && ['contents-write', 'issue-write', 'pull-write'].includes(profile)) {
      throw catalogError('GITHUB_APP_REPOSITORY_UNAVAILABLE');
    }
    const identity = profile === 'clone' ? null : await agentIdentity();
    let scoped: string;
    const coordinates = { owner: repository.owner, name: repository.name };
    try {
      scoped = profile === 'clone'
        ? await auth.getRepositoryAccessToken(installation.id, installation.account.id, repository.id, catalogToken, coordinates)
        : await auth.getRepositoryAccessToken(installation.id, installation.account.id, repository.id, catalogToken, coordinates, profile);
    } catch (error) { throw publicError(error instanceof Error ? error : null); }
    if (!scoped || scoped === catalogToken || /[\r\n\0]/.test(scoped)) throw catalogError('GITHUB_APP_REPOSITORY_UNAVAILABLE');
    await assertCurrentAuthority(catalogToken, ownerId);
    if (identity && !sameIdentity(identity, await agentIdentity())) throw catalogError('GITHUB_APP_AUTHORIZATION_CHANGED');
    return identity ? { repository, accessToken: scoped, identity } : { repository, accessToken: scoped };
  }
  return Object.freeze({
    listInstallations: async (page = 1) => {
      const requested = pageOf(page);
      const token = await accessToken();
      const ownerId = await catalogOwnerId(token);
      const { items, nextPage } = await installationsPage(token, requested, AbortSignal.timeout(TIMEOUT_MS));
      await assertCurrentAuthority(token, ownerId);
      return { installations: items.filter(item => item.account.id === ownerId), nextPage };
    },
    listRepositories: async (installationId: number, page = 1) => {
      const id = positiveId(installationId);
      const requested = pageOf(page);
      const token = await accessToken();
      const ownerId = await catalogOwnerId(token);
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const installation = await findInstallation(token, ownerId, id, signal);
      const { items, nextPage } = await repositoriesPage(token, installation, requested, signal);
      await assertCurrentAuthority(token, ownerId);
      return { repositories: items, nextPage };
    },
    authorizeRepository,
    resolveAuthorizedRepository: async (installationId: number, repositoryId: number) => {
      const { repository, catalogToken, ownerId } = await findAuthorizedRepository(installationId, repositoryId);
      await assertCurrentAuthority(catalogToken, ownerId);
      return repository;
    },
  });
};

export type GithubAppCatalog = ReturnType<typeof createGithubAppCatalog>;

const sendError = (res: RouteResponse, cause: Error | null) => {
  const error = publicError(cause);
  return res.status(error.status).json({ code: error.code, error: error.message });
};

export function registerGithubAppCatalogRoutes(app: Application, catalog: GithubAppCatalog, requireOwner: RequestHandler) {
  const noStore: RequestHandler = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
  app.get(`${API_PREFIX}/installations`, noStore, requireOwner, async (req, res) => {
    try { return res.json(await catalog.listInstallations(pageOf(req.query.page))); }
    catch (error) { return sendError(res, error instanceof Error ? error : null); }
  });
  app.get(`${API_PREFIX}/installations/:id/repositories`, noStore, requireOwner, async (req, res) => {
    try { return res.json(await catalog.listRepositories(positiveId(req.params.id), pageOf(req.query.page))); }
    catch (error) { return sendError(res, error instanceof Error ? error : null); }
  });
}
