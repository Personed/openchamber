import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { GitHubAppError, createGitHubAppAPI, developmentRequired } from './app-api.js';
import type { GitHubAppCredentials, createGitHubAppCredentialStore } from './app-credentials.js';
import { manifestPermissions, type GitHubAppMode, type GitHubAppProfile, type GitHubAppGrantIdentity } from './app-permissions.js';

type Store = ReturnType<typeof createGitHubAppCredentialStore>;
type App = GitHubAppCredentials['app'];
type API = Pick<ReturnType<typeof createGitHubAppAPI>, 'convert'|'exchange'|'refresh'|'scopeRepository'|'verifyRegistration'>;
export type GitHubAppPrincipal = { sessionId: string; origin: string };
type FlowKind = 'manifest' | 'oauth';
type Flow = {
  kind: FlowKind; mode: GitHubAppMode; principal: GitHubAppPrincipal; state: string; cookie: string; expiresAt: number;
  code?: string; denied?: boolean; verifier?: string; appId?: number; organization?: string;
};
const ttlMs = 10 * 60_000;
const maxFlows = 64;
export const githubAppFlowTtlSeconds = ttlMs / 1000;
const invalidFlow = () => new GitHubAppError('GITHUB_APP_FLOW_INVALID', 400, 'GitHub App setup is expired or belongs to another browser. Start again.');
const unavailable = () => new GitHubAppError('GITHUB_APP_STORAGE_UNAVAILABLE', 503, 'Protected GitHub App storage is unavailable.');
const notConnected = () => new GitHubAppError('GITHUB_APP_NOT_CONNECTED', 401, 'Connect a GitHub App first.');
const reauth = () => new GitHubAppError('GITHUB_APP_REAUTH_REQUIRED', 401, 'Authorize the GitHub App again.');
const randomToken = () => randomBytes(32).toString('base64url');
const sameToken = (expected: string, supplied: string | undefined) => supplied !== undefined && /^[A-Za-z0-9_-]{43}$/.test(supplied)
  && Buffer.byteLength(supplied) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
const samePrincipal = (a: GitHubAppPrincipal, b: GitHubAppPrincipal) => a.sessionId === b.sessionId && a.origin === b.origin;
const callbackPath = (kind: FlowKind) => `/auth/github-app/${kind}`;
const publicApp = (app: App) => ({ id: app.id, slug: app.slug, owner: app.owner, mode: app.mode ?? 'read',
  settingsUrl: app.owner.type === 'Organization' ? `https://github.com/organizations/${app.owner.login}/settings/apps/${app.slug}` : `https://github.com/settings/apps/${app.slug}`,
  installationUrl: `https://github.com/apps/${app.slug}/installations/new` });

type SetupStatus = {
  state: 'storage-unavailable'|'unconfigured'|'registered'|'connected'|'reauth-required';
  storage: 'protected'|'memory'|'unavailable';
  setupAvailable: boolean;
  pending?: { kind: FlowKind; phase: 'returned'|'waiting' };
  app?: ReturnType<typeof publicApp>;
  user?: NonNullable<GitHubAppCredentials['authorization']>['user'];
  authorizationMode?: GitHubAppMode;
};

export const createGitHubAppSetup = ({ store, api = createGitHubAppAPI(), now = Date.now, authorizationLockPath }: {
  store: Store; api?: API; now?: () => number; authorizationLockPath?: string;
}) => {
  const flows = new Map<string, Flow>();
  let tail: Promise<unknown> = Promise.resolve();
  let invalidatedAppId: number | null = null;
  const queued = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(() => authorizationLockPath ? withSourceControlFileLock(authorizationLockPath, operation) : operation());
    tail = result.catch(() => {});
    return result;
  };
  const prune = () => {
    for (const [state, flow] of flows) if (flow.expiresAt <= now()) flows.delete(state);
  };
  const pendingOf = (principal: GitHubAppPrincipal | null, cookie?: string) => {
    prune();
    if (!principal) return undefined;
    return [...flows.values()].find((flow) => samePrincipal(flow.principal, principal) && sameToken(flow.cookie, cookie));
  };
  const removeFor = (principal: GitHubAppPrincipal) => {
    for (const [state, flow] of flows) if (samePrincipal(flow.principal, principal)) flows.delete(state);
  };
  const createFlow = (kind: FlowKind, mode: GitHubAppMode, principal: GitHubAppPrincipal, fields: Partial<Pick<Flow, 'organization'|'appId'|'verifier'>>) => {
    prune();
    removeFor(principal);
    if (flows.size >= maxFlows) throw new GitHubAppError('GITHUB_APP_FLOW_CAPACITY', 429, 'Too many GitHub App setup attempts. Retry later.');
    const flow: Flow = { kind, mode, principal, state: randomToken(), cookie: randomToken(), expiresAt: now() + ttlMs, ...fields };
    flows.set(flow.state, flow);
    return flow;
  };
  const readStorage = async () => {
    const available = await store.available().catch(() => false);
    const storage = await store.storageMode().catch(() => 'unavailable' as const);
    return { storage: available ? storage : 'unavailable' as const, ready: available && storage === 'protected' };
  };
  const readRecord = async () => {
    if (!(await readStorage()).ready) throw unavailable();
    return store.read();
  };
  const status = async (principal: GitHubAppPrincipal | null, cookie?: string) => {
    const { storage, ready } = await readStorage();
    const result: SetupStatus = { state: 'storage-unavailable', storage, setupAvailable: Boolean(ready && principal) };
    if (!ready) return result;
    let record: GitHubAppCredentials | null;
    try {
      record = await store.read();
    } catch {
      return { state: 'storage-unavailable', storage: 'unavailable', setupAvailable: false };
    }
    const pending = pendingOf(principal, cookie);
    if (pending) result.pending = { kind: pending.kind, phase: pending.code || pending.denied ? 'returned' : 'waiting' };
    if (!record) {
      result.state = 'unconfigured';
      return result;
    }
    const { app, authorization } = record;
    result.state = invalidatedAppId === app.id || (authorization && authorization.refreshTokenExpiresAt <= now())
      ? 'reauth-required' : authorization ? 'connected' : 'registered';
    if (principal) {
      result.app = publicApp(app);
      if (authorization) {
        result.user = authorization.user;
        result.authorizationMode = authorization.mode ?? 'read';
      }
    }
    return result;
  };
  const startManifest = (principal: GitHubAppPrincipal, organization?: string, mode: GitHubAppMode = 'read') => queued(async () => {
    if (await readRecord()) throw new GitHubAppError('GITHUB_APP_ALREADY_REGISTERED', 409, 'A GitHub App is already registered.');
    try { await store.verifyWritable(); } catch { throw unavailable(); }
    const flow = createFlow('manifest', mode, principal, organization ? { organization } : {});
    const action = new URL(organization ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new` : '/settings/apps/new', 'https://github.com');
    action.searchParams.set('state', flow.state);
    const manifest = JSON.stringify({
      name: `OpenChamber Projects ${flow.state.slice(0, 8)}`, url: principal.origin, public: false,
      hook_attributes: { active: false, url: principal.origin + '/auth/github-app/webhook-disabled' },
      redirect_url: principal.origin + callbackPath('manifest'),
      callback_urls: [principal.origin + callbackPath('oauth')],
      default_permissions: manifestPermissions(mode), default_events: [],
    });
    return { action: action.toString(), manifest, cookie: flow.cookie };
  });
  const startOAuth = (principal: GitHubAppPrincipal, mode: GitHubAppMode = 'read') => queued(async () => {
    const record = await readRecord();
    if (!record) throw notConnected();
    const verifier = randomToken();
    const flow = createFlow('oauth', mode, principal, { appId: record.app.id, verifier });
    const url = new URL('/login/oauth/authorize', 'https://github.com');
    url.searchParams.set('client_id', record.app.clientId);
    url.searchParams.set('redirect_uri', principal.origin + callbackPath('oauth'));
    url.searchParams.set('state', flow.state);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    return { url: url.toString(), cookie: flow.cookie };
  });
  const stageCallback = (kind: FlowKind, input: { state: string | null; cookie: string; code: string | null; origin?: string; denied?: boolean }) => {
    prune();
    const flow = input.state ? flows.get(input.state) : undefined;
    if (!flow || flow.kind !== kind || !sameToken(flow.cookie, input.cookie) || flow.code || flow.denied
      || (input.origin !== undefined && flow.principal.origin !== input.origin)) throw invalidFlow();
    if (input.denied) flow.denied = true;
    else {
      if (!input.code || !/^[A-Za-z0-9_-]{1,256}$/.test(input.code)) throw invalidFlow();
      flow.code = input.code;
    }
  };
  const complete = (principal: GitHubAppPrincipal, cookie: string) => queued(async () => {
    const flow = pendingOf(principal, cookie);
    if (!flow || (!flow.code && !flow.denied)) throw invalidFlow();
    flows.delete(flow.state);
    if (flow.denied || !flow.code) throw new GitHubAppError('GITHUB_APP_AUTH_CANCELLED', 400, 'GitHub App authorization was cancelled.');
    const record = await readRecord();
    if (flow.kind === 'manifest') {
      if (record) throw invalidFlow();
      const app = await api.convert(flow.code, flow.mode);
      if (flow.organization
        ? app.owner.type !== 'Organization' || app.owner.login.toLowerCase() !== flow.organization.toLowerCase()
        : app.owner.type !== 'User') throw new GitHubAppError('GITHUB_APP_OWNER_MISMATCH', 403, 'The App was registered to another account.');
      await store.write({ app: { ...app, mode: flow.mode } });
    } else {
      if (!record || record.app.id !== flow.appId || !flow.verifier) throw invalidFlow();
      const authorization = await api.exchange(record.app, { code: flow.code, verifier: flow.verifier, redirectUri: principal.origin + callbackPath('oauth') });
      if (flow.mode === 'development') await api.verifyRegistration(record.app, authorization, flow.mode);
      const app = flow.mode === 'development' ? { ...record.app, mode: flow.mode } : record.app;
      await store.write({ app, authorization: { ...authorization, mode: flow.mode, grantEpoch: randomToken() } });
      invalidatedAppId = null;
    }
    return status(principal);
  });
  const disconnect = (principal: GitHubAppPrincipal) => queued(async () => {
    await store.clear();
    flows.clear();
    invalidatedAppId = null;
    return status(principal);
  });
  const requireGrant = async () => {
    const record = await readRecord();
    if (!record) throw notConnected();
    if (!record.authorization) {
      if (invalidatedAppId === record.app.id) throw reauth();
      throw notConnected();
    }
    if (invalidatedAppId === record.app.id || record.authorization.refreshTokenExpiresAt <= now()) throw reauth();
    return { app: record.app, authorization: record.authorization };
  };
  const getAccessToken = () => queued(async () => {
    const { app, authorization } = await requireGrant();
    if (authorization.expiresAt > now() + 15_000) return authorization.accessToken;
    try {
      const next = await api.refresh(app, authorization);
      await store.write({ app, authorization: { ...next, mode: authorization.mode, grantEpoch: authorization.grantEpoch } });
      return next.accessToken;
    } catch (error) {
      if (error instanceof GitHubAppError && error.code === 'GITHUB_APP_REAUTH_REQUIRED') invalidatedAppId = app.id;
      throw error;
    }
  });
  const invalidateAccessToken = (expectedToken: string) => queued(async () => {
    const record = await readRecord();
    if (record?.authorization?.accessToken !== expectedToken) return;
    invalidatedAppId = record.app.id;
    await store.write({ app: record.app });
  });
  const requireCatalogGrant = async (expectedCatalogToken: string) => {
    const { app, authorization } = await requireGrant();
    if (authorization.accessToken !== expectedCatalogToken || authorization.expiresAt <= now()) {
      throw new GitHubAppError('GITHUB_APP_AUTHORIZATION_CHANGED', 409, 'The GitHub App authorization changed. Refresh the repository list.');
    }
    return { app, authorization };
  };
  const getCatalogOwnerId = (expectedCatalogToken: string) => queued(async () => (await requireCatalogGrant(expectedCatalogToken)).app.owner.id);
  const getAgentGrantIdentity = (): Promise<GitHubAppGrantIdentity> => queued(async () => {
    const { app, authorization } = await requireGrant();
    return { appId: app.id, userId: authorization.user.id, mode: authorization.mode ?? 'read',
      grantEpoch: authorization.grantEpoch ?? createHash('sha256').update(`legacy-read:${app.id}:${authorization.user.id}`).digest('base64url') };
  });
  const getRepositoryAccessToken = (installationId: number, targetId: number, repositoryId: number, expectedCatalogToken: string, expectedRepository: { owner: string; name: string }, profile: GitHubAppProfile = 'clone') => queued(async () => {
    const { app, authorization } = await requireCatalogGrant(expectedCatalogToken);
    if (profile !== 'clone' && (app.mode !== 'development' || authorization.mode !== 'development' || !authorization.grantEpoch)) throw developmentRequired();
    return api.scopeRepository(app, authorization, { installationId, targetId, repositoryId, expectedRepository, profile });
  });
  return { status, startManifest, startOAuth, stageCallback, complete, disconnect, getAccessToken, invalidateAccessToken, getCatalogOwnerId, getRepositoryAccessToken, getAgentGrantIdentity };
};
