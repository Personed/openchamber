import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { createGitHubAppSetup } from './app-setup.js';
import { createGitHubAppAPI } from './app-api.js';
import { createGithubAppBrowserOwner, registerGithubAppRoutes } from './app-routes.js';
import { createUiAuth } from '../ui-auth/ui-auth.js';

const registered = {
  id: 12, slug: 'test-importer', clientId: 'app-client', clientSecret: 'hidden-client-secret',
  owner: { id: 45, login: 'tester', type: 'User' },
};
const auth = { user: { id: 45, login: 'tester' }, accessToken: 'hidden-access-token',
  refreshToken: 'hidden-refresh-token', expiresAt: 20_000, refreshTokenExpiresAt: 80_000 };
const principal = { sessionId: 'test-session', origin: 'https://host.example' };

function fixture(initial = null, storageMode = 'protected') {
  let current = initial;
  let time = 1000;
  const store = {
    read: async () => current,
    write: async (record) => { current = record; },
    clear: async () => { current = null; },
    available: async () => true,
    storageMode: async () => storageMode,
    verifyWritable: vi.fn(async () => {}),
  };
  const api = {
    convert: vi.fn(async () => registered),
    exchange: vi.fn(async () => auth),
    refresh: vi.fn(async () => ({ ...auth, accessToken: 'fresh', refreshToken: 'fresh-refresh', expiresAt: 100_000 })),
    scopeRepository: vi.fn(async () => 'scoped-repo-token'),
  };
  const setup = createGitHubAppSetup({ store, api, now: () => time });
  return { setup, api, store, now: () => time, current: () => current, at: (next) => { time = next; } };
}

describe('GitHub App setup', () => {
  it('requires durable storage before creating the private read-only manifest', async () => {
    const { setup } = fixture(null, 'memory');
    await expect(setup.startManifest(principal)).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await setup.status(principal)).toMatchObject({ storage: 'memory', state: 'storage-unavailable' });
  });

  it('does not offer a registration manifest when the protected vault cannot write', async () => {
    const { setup, store, api } = fixture();
    store.verifyWritable.mockRejectedValueOnce(new Error('vault locked'));
    await expect(setup.startManifest(principal)).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect((await setup.status(principal)).pending).toBeUndefined();
    expect(api.convert).not.toHaveBeenCalled();
  });

  it('stages a one-use verified callback and redeems only from the same originating authenticated session', async () => {
    const { setup, api } = fixture();
    const { action, manifest, cookie } = await setup.startManifest(principal);
    const state = new URL(action).searchParams.get('state');
    expect(JSON.parse(manifest)).toMatchObject({
      public: false, default_permissions: { contents: 'read' },
      default_events: [], redirect_url: 'https://host.example/auth/github-app/manifest',
      callback_urls: ['https://host.example/auth/github-app/oauth'],
    });
    expect(JSON.parse(manifest).hook_attributes.active).toBe(false);
    expect(() => setup.stageCallback('manifest', { state, cookie: 'wrong', code: 'test-code' })).toThrow();
    expect(() => setup.stageCallback('manifest', { state: 'wrong', cookie, code: 'test-code' })).toThrow();
    setup.stageCallback('manifest', { state, cookie, code: 'test-code' });
    expect(api.convert).not.toHaveBeenCalled();
    await expect(setup.complete({ ...principal, sessionId: 'another-session' }, cookie)).rejects.toMatchObject({ code: 'GITHUB_APP_FLOW_INVALID' });
    expect(api.convert).not.toHaveBeenCalled();
    expect(JSON.stringify(await setup.status(principal))).not.toContain('test-code');
    expect(await setup.complete(principal, cookie)).toMatchObject({ state: 'registered', app: { slug: 'test-importer' } });
    expect(api.convert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await setup.status(principal))).not.toContain('hidden-client-secret');
    await expect(setup.complete(principal, cookie)).rejects.toMatchObject({ code: 'GITHUB_APP_FLOW_INVALID' });
  });

  it('pins OAuth to the registered app and refreshes a rotating token once under concurrency', async () => {
    const { setup, api, at, current } = fixture({ app: registered });
    const { url, cookie } = await setup.startOAuth(principal);
    const u = new URL(url);
    expect(u.origin).toBe('https://github.com');
    expect(u.searchParams.get('client_id')).toBe('app-client');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    setup.stageCallback('oauth', { state: u.searchParams.get('state'), cookie, code: 'code' });
    expect(await setup.complete(principal, cookie)).toMatchObject({ state: 'connected', user: { id: 45 } });
    at(21_000);
    expect(await Promise.all([setup.getAccessToken(), setup.getAccessToken()])).toEqual(['fresh','fresh']);
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(current()?.authorization?.refreshToken).toBe('fresh-refresh');
    expect(JSON.stringify(await setup.status(principal))).not.toContain('hidden-refresh-token');
    await setup.disconnect(principal);
    await expect(setup.getAccessToken()).rejects.toMatchObject({ code: 'GITHUB_APP_NOT_CONNECTED' });
  });

  it('does not redeem expired callbacks or overwrite saved app on failed reconnect', async () => {
    const { setup, api, at, current } = fixture({ app: registered, authorization: auth });
    const { url, cookie } = await setup.startOAuth(principal);
    at(3_000_000);
    expect(() => setup.stageCallback('oauth', { state: new URL(url).searchParams.get('state'), code: 'stale', cookie })).toThrow();
    const next = await setup.startOAuth(principal);
    setup.stageCallback('oauth', { state: new URL(next.url).searchParams.get('state'), code: 'bad', cookie: next.cookie });
    api.exchange.mockRejectedValueOnce(new Error('network failure'));
    await expect(setup.complete(principal, next.cookie)).rejects.toThrow();
    expect(current()?.authorization?.accessToken).toBe('hidden-access-token');
  });
});

describe('GitHub App API', () => {
  it('converts the manifest without retaining or returning PEM, and rejects provider redirects', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: 12, slug: 'test-importer', client_id: 'app-client', client_secret: 'hidden-client-secret',
      owner: registered.owner, pem: 'hidden-key', webhook_secret: 'hidden-hook', public: false,
      permissions: { contents: 'read', metadata: 'read' }, events: [],
    }));
    const api = createGitHubAppAPI({ fetchImpl });
    expect(await api.convert('test-code')).toEqual(registered);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.github.com/app-manifests/test-code/conversions', expect.objectContaining({ method: 'POST', redirect: 'error' }));
  });

  it('uses user authorization and validates its exact identity before returning credentials', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url) === 'https://github.com/login/oauth/access_token') return Response.json({
        access_token: 'uat', refresh_token: 'refresh', expires_in: 3600, refresh_token_expires_in: 7200, token_type: 'bearer',
      });
      return Response.json({ id: 45, login: 'tester' });
    });
    const api = createGitHubAppAPI({ fetchImpl, now: () => 5_000 });
    expect(await api.exchange(registered, { code: 'code', verifier: 'verifier', redirectUri: 'https://host.example/auth/github-app/oauth' })).toEqual({
      user: { id: 45, login: 'tester' }, accessToken: 'uat', refreshToken: 'refresh', expiresAt: 3_605_000, refreshTokenExpiresAt: 7_205_000,
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.github.com/user', expect.objectContaining({ redirect: 'error' }));
  });
});

describe('GitHub App owner routes', () => {
  it('refuses unauthenticated starts, leaves callback GET free of credentials and completes only for its owner', async () => {
    const { setup, api } = fixture();
    const app = express();
    app.use(express.json());
    const authPrincipal = (req, _res) => Promise.resolve(req.headers['x-test-session'] === 'owner' ? principal : null);
    registerGithubAppRoutes(app, { setup, authPrincipal, readOrigin: () => principal.origin });
    const client = supertest(app);
    const base = '/api/source-control/github/app';
    await client.post(base + '/manifest/start').send({}).expect(403);
    const started = await client.post(base + '/manifest/start').set('x-test-session','owner').send({}).expect(200);
    const cookie = String(started.headers['set-cookie'][0]).split(';')[0];
    const setupCookie = String(started.headers['set-cookie'][1]).split(';')[0];
    expect(started.headers['set-cookie'][0]).toContain('SameSite=Lax');
    expect(started.body).not.toHaveProperty('cookie');
    const state = new URL(started.body.action).searchParams.get('state');
    await client.get('/auth/github-app/manifest').query({ state, code: 'no-cookie' }).expect(400);
    await client.get('/auth/github-app/manifest').set('Cookie', cookie).query({ state, code: 'code' }).expect(303);
    expect(api.convert).not.toHaveBeenCalled();
    await client.post(base + '/complete').send({}).expect(403);
    const done = await client.post(base + '/complete').set('x-test-session','owner').set('Cookie',setupCookie).send({}).expect(200);
    expect(done.body.state).toBe('registered');
    expect(JSON.stringify(done.body)).not.toContain('hidden-client-secret');
    expect(api.convert).toHaveBeenCalledTimes(1);
  });
});

describe('Scoped GitHub App repository tokens', () => {
  const scoped = {
    token: 'scoped-token', expires_at: '2030-01-01T00:00:00Z',
    app: { client_id: registered.clientId }, user: auth.user,
    installation: { account: { id: registered.owner.id }, permissions: { contents: 'read', metadata: 'read' }, repository_selection: 'selected' },
  };
  const expectedRepository = { owner: 'tester', name: 'original' };
  const target = { installationId: 9, targetId: 45, repositoryId: 13, expectedRepository };
  const row = { id: 13, owner: { login: 'tester' }, name: 'original', full_name: 'tester/original' };
  it('requires the exact refreshed catalog grant before minting', async () => {
    const { setup, api } = fixture({ app: registered, authorization: auth });
    await expect(setup.getRepositoryAccessToken(9,45,13,'other-token',expectedRepository)).rejects.toMatchObject({ code: 'GITHUB_APP_AUTHORIZATION_CHANGED' });
    expect(api.scopeRepository).not.toHaveBeenCalled();
    await expect(setup.getCatalogOwnerId('other-token')).rejects.toMatchObject({ code: 'GITHUB_APP_AUTHORIZATION_CHANGED' });
    expect(await setup.getCatalogOwnerId(auth.accessToken)).toBe(45);
    expect(await setup.getRepositoryAccessToken(9,45,13,auth.accessToken,expectedRepository)).toBe('scoped-repo-token');
  });
  it('requests and verifies a single read-only scoped user token', async () => {
    const fetchImpl = vi.fn(async (url) => String(url).endsWith('/token/scoped') ? Response.json(scoped) : Response.json({
      total_count: 1, repositories: [row],
    }));
    const api = createGitHubAppAPI({ fetchImpl });
    expect(await api.scopeRepository(registered, auth, target)).toBe('scoped-token');
    const [mintUrl,mint] = fetchImpl.mock.calls[0];
    expect(mintUrl).toBe('https://api.github.com/applications/app-client/token/scoped');
    expect(JSON.parse(mint.body)).toEqual({ access_token: auth.accessToken, target_id: 45, repository_ids: [13], permissions: { contents: 'read', metadata: 'read' } });
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe('Bearer scoped-token');
  });
  it('refuses stale clone coordinates if the selected repository was renamed before the scoped mint', async () => {
    const fetchImpl = vi.fn(async (url) => String(url).endsWith('/token/scoped') ? Response.json(scoped) : Response.json({
      total_count:1, repositories:[{ ...row, name:'renamed', full_name:'tester/renamed' }],
    }));
    await expect(createGitHubAppAPI({ fetchImpl }).scopeRepository(registered,auth,target)).rejects.toMatchObject({ code:'GITHUB_APP_AUTHORIZATION_CHANGED', status:409 });
  });
  it.each([
    { total_count: 2, repositories: [row, { ...row, id: 14 }] },
    { total_count: 1, repositories: [{ ...row, id: 14 }] },
    { total_count: 2, repositories: [row] },
  ])('refuses a token whose verified repository list differs from the chosen repository', async (repositories) => {
    const fetchImpl = vi.fn(async (url) => String(url).endsWith('/token/scoped') ? Response.json(scoped) : Response.json(repositories));
    await expect(createGitHubAppAPI({ fetchImpl }).scopeRepository(registered, auth, target)).rejects.toMatchObject({ code: 'GITHUB_APP_INVALID_RESPONSE' });
  });
});

describe('Browser owner session', () => {
  it('denies a bearer client, a second owner browser and cross-origin writes without exchanging GitHub code', async () => {
    const { setup, api } = fixture();
    const authController = createUiAuth({ password: 'test-password', clientAuthController: {
      authenticateBearerToken: async () => ({ ok: true, clientId: 'test-client', sessionToken: 'test-client-session' }),
    } });
    const app = express();
    app.use(express.json());
    app.post('/auth/session', authController.handleSessionCreate);
    app.use('/api', authController.requireAuth);
    registerGithubAppRoutes(app, { setup, ...createGithubAppBrowserOwner({ uiAuthController: authController }) });
    const client = supertest(app);
    const request = (method, path, origin='http://localhost') => client[method](path).set('Host','localhost').set('Origin',origin);
    const login = async () => {
      const response = await request('post','/auth/session').send({ password: 'test-password' }).expect(200);
      return response.headers['set-cookie'][0].split(';')[0];
    };
    try {
      const owner = await login();
      const other = await login();
      const base = '/api/source-control/github/app';
      await request('post',base+'/manifest/start').set('Authorization','Bearer client').send({}).expect(403);
      await request('post',base+'/manifest/start','http://malicious.example').set('Cookie',owner).send({}).expect(403);
      const started = await request('post',base+'/manifest/start').set('Cookie',owner).send({}).expect(200);
      const transaction = started.headers['set-cookie'][0].split(';')[0];
      const browserCookie = started.headers['set-cookie'][1].split(';')[0];
      expect(started.headers['set-cookie'][1]).toContain('SameSite=Strict');
      const state = new URL(started.body.action).searchParams.get('state');
      await client.get('/auth/github-app/manifest').set('Host','localhost').set('Cookie',transaction).query({ state, code:'test-code' }).expect(303);
      await request('post',base+'/complete').set('Cookie',other).send({}).expect(400);
      expect(api.convert).not.toHaveBeenCalled();
      await request('post',base+'/complete').set('Cookie', owner + '; ' + browserCookie).send({}).expect(200);
      expect(api.convert).toHaveBeenCalledTimes(1);
    } finally {
      authController.dispose();
    }
  });
});

describe('Shared credential renewal', () => {
  it('serializes refreshes across runtimes sharing the same authorization lock', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(),'github-app-lock-'));
    try {
      const { store, api, now, at } = fixture({ app: registered, authorization: auth });
      at(21_000);
      const options = { store, api, now, authorizationLockPath: path.join(home,'authorization.lock') };
      const a = createGitHubAppSetup(options);
      const b = createGitHubAppSetup(options);
      expect(await Promise.all([a.getAccessToken(), b.getAccessToken()])).toEqual(['fresh','fresh']);
      expect(api.refresh).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(home, { recursive:true, force:true });
    }
  });
});

describe('Owner boundary for protected Apps', () => {
  it('refuses a live account-login browser session even when the main API accepts it', async () => {
    const { setup, api } = fixture({ app: registered, authorization: auth });
    const authController = createUiAuth({ password: 'test-password', accountLogin: {
      target: () => null, isCurrent: () => true, browserLive: async () => true,
    } });
    const app = express();
    app.use(express.json());
    app.post('/fixture/account-session', async (req,res) => {
      await authController.issueAccountSession(req,res,{accountId:'account-fixture',accessEpoch:1,browserDeviceId:'browser-fixture'});
      res.json({ok:true});
    });
    app.use('/api', authController.requireAuth);
    app.get('/api/fixture', (_req,res) => res.json({ok:true}));
    registerGithubAppRoutes(app, { setup, ...createGithubAppBrowserOwner({ uiAuthController: authController }) });
    const client = supertest(app);
    try {
      const session = await client.post('/fixture/account-session').set('Host','localhost').expect(200);
      const cookie = session.headers['set-cookie'][0].split(';')[0];
      await client.get('/api/fixture').set('Host','localhost').set('Cookie',cookie).expect(200);
      const before = await client.get('/api/source-control/github/app/status').set('Host','localhost').set('Cookie',cookie).expect(200);
      expect(before.body.setupAvailable).toBe(false);
      expect(before.body).not.toHaveProperty('app');
      await client.post('/api/source-control/github/app/oauth/start').set('Host','localhost').set('Origin','http://localhost').set('Cookie',cookie).send({}).expect(403);
      expect(api.exchange).not.toHaveBeenCalled();
    } finally {
      authController.dispose();
    }
  });

  it('requires an exact configured public origin and a trusted TLS hop', async () => {
    const uiAuthController = { enabled:true, resolveAuthContext: async () => ({type:'session',token:'test-owner'}) };
    const req = (remoteAddress) => ({ method:'GET', headers:{host:'host.example','x-forwarded-proto':'https'}, socket:{remoteAddress} });
    expect(await createGithubAppBrowserOwner({uiAuthController}).authPrincipal(req('127.0.0.1'),null)).toBeNull();
    const owner = createGithubAppBrowserOwner({uiAuthController, configuredOrigin:'https://host.example'});
    expect(await owner.authPrincipal(req('203.0.113.7'),null)).toBeNull();
    expect(await owner.authPrincipal(req('127.0.0.1'),null)).toMatchObject({origin:'https://host.example'});
  });
});

const developmentPermissions = {
  contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read',
};
const readPermissions = { contents: 'read', metadata: 'read' };
const appResponse = (permissions) => ({
  id: registered.id, slug: registered.slug, client_id: registered.clientId, client_secret: registered.clientSecret,
  owner: registered.owner, public: false, events: [], permissions,
});
const finishOAuth = async (setup, mode) => {
  const { url, cookie } = await setup.startOAuth(principal, mode);
  setup.stageCallback('oauth', { state: new URL(url).searchParams.get('state'), cookie, code: 'code' });
  return setup.complete(principal, cookie);
};

describe('Explicit GitHub App development grant', () => {
  it('requests only the development permission profile in an explicitly selected private manifest', async () => {
    const { setup } = fixture();
    const { action, cookie, manifest } = await setup.startManifest(principal, undefined, 'development');
    expect(JSON.parse(manifest)).toMatchObject({ public: false, default_permissions: developmentPermissions, default_events: [] });
    expect(JSON.parse(manifest).default_permissions).toEqual(developmentPermissions);
    setup.stageCallback('manifest', { state: new URL(action).searchParams.get('state'), cookie, code: 'manifest-code' });
    expect(await setup.complete(principal,cookie)).toMatchObject({ app: { mode: 'development' } });
  });

  it('rejects broader permissions or a different manifest profile at conversion', async () => {
    let permissions = developmentPermissions;
    const api = createGitHubAppAPI({ fetchImpl: async () => Response.json(appResponse(permissions)) });
    await expect(api.convert('code', 'read')).rejects.toMatchObject({ code: 'GITHUB_APP_PERMISSION_MISMATCH' });
    await expect(api.convert('code', 'development')).resolves.toMatchObject({ mode: 'development' });
    permissions = { ...developmentPermissions, workflows: 'write' };
    await expect(api.convert('code','development')).rejects.toMatchObject({ code: 'GITHUB_APP_PERMISSION_MISMATCH' });
  });

  it('does not upgrade a v1 authorization or a default OAuth reconnect to development', async () => {
    const { setup, api } = fixture({ app: registered, authorization: auth });
    expect(await setup.getAgentGrantIdentity()).toMatchObject({ mode: 'read', appId: registered.id, userId: auth.user.id });
    const target = { owner: 'tester', name: 'original' };
    await expect(setup.getRepositoryAccessToken(9,45,13,auth.accessToken,target,'contents-write')).rejects.toMatchObject({ code: 'GITHUB_APP_DEVELOPMENT_REQUIRED' });
    expect(api.scopeRepository).not.toHaveBeenCalled();
    expect(await finishOAuth(setup, undefined)).toMatchObject({ authorizationMode: 'read' });
    expect(await setup.getAgentGrantIdentity()).toMatchObject({ mode: 'read' });
  });

  it('rotates the grant epoch on explicit consent, preserves it across refresh, and returns read mode on ordinary reconnect', async () => {
    const { setup, api, current, at } = fixture({ app: registered, authorization: auth });
    api.verifyRegistration = vi.fn(async () => {});
    const old = await setup.getAgentGrantIdentity();
    expect(await finishOAuth(setup,'development')).toMatchObject({ authorizationMode:'development', app:{mode:'development'} });
    const next = await setup.getAgentGrantIdentity();
    expect(next).toMatchObject({ mode:'development', appId:registered.id, userId: auth.user.id });
    expect(next.grantEpoch).not.toBe(old.grantEpoch);
    expect(api.verifyRegistration).toHaveBeenCalledTimes(1);
    at(21_000);
    await setup.getAccessToken();
    expect(await setup.getAgentGrantIdentity()).toEqual(next);
    expect(current()?.authorization).toMatchObject({ grantEpoch: next.grantEpoch, mode:'development' });
    expect(await finishOAuth(setup,'read')).toMatchObject({ authorizationMode:'read' });
    expect((await setup.getAgentGrantIdentity()).grantEpoch).not.toBe(next.grantEpoch);
  });

  it('rechecks the registered App identity and permissions before granting development, without overwriting a prior grant on refusal', async () => {
    const { setup, api, current } = fixture({ app: registered, authorization: auth });
    api.verifyRegistration = vi.fn(async () => { throw Object.assign(new Error('needs GitHub approval'),{ code:'GITHUB_APP_PERMISSION_MISMATCH' }); });
    await expect(finishOAuth(setup,'development')).rejects.toMatchObject({ code:'GITHUB_APP_PERMISSION_MISMATCH' });
    expect(current()).toEqual({app:registered, authorization:auth});
    expect(await setup.getAgentGrantIdentity()).toMatchObject({mode:'read'});
  });

  it('verifies the current registration using its new user token, rejecting permission drift and a different App', async () => {
    let payload = appResponse(readPermissions);
    const fetchImpl = vi.fn(async () => Response.json(payload));
    const api = createGitHubAppAPI({ fetchImpl });
    await expect(api.verifyRegistration(registered, auth,'development')).rejects.toMatchObject({ code:'GITHUB_APP_PERMISSION_MISMATCH' });
    payload = appResponse(developmentPermissions);
    await expect(api.verifyRegistration(registered,auth,'development')).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenLastCalledWith('https://api.github.com/apps/test-importer',expect.objectContaining({ headers:expect.objectContaining({Authorization:'Bearer '+auth.accessToken}),redirect:'error'}));
    payload = { ...payload, id:registered.id+1 };
    await expect(api.verifyRegistration(registered,auth,'development')).rejects.toMatchObject({ code:'GITHUB_APP_PERMISSION_MISMATCH' });
  });

  it('requests development scope only with local development consent and rejects provider tokens with too many or too few permissions', async () => {
    const developer = { ...auth, mode: 'development', grantEpoch: 'x'.repeat(43) };
    const target = { installationId: 9, targetId:45, repositoryId:13, expectedRepository:{ owner:'tester',name:'original' }, profile:'contents-write' };
    let permissions = { contents:'write',metadata:'read' };
    const fetchImpl = vi.fn(async (url) => String(url).endsWith('/token/scoped')
      ? Response.json({token:'scoped-token',expires_at:'2030-01-01T00:00:00Z',app:{client_id:registered.clientId},user:auth.user,
        installation:{account:{id:45},permissions,repository_selection:'selected'}})
      : Response.json({total_count:1,repositories:[{id:13,owner:{login:'tester'},name:'original',full_name:'tester/original'}]}));
    const api = createGitHubAppAPI({fetchImpl});
    await expect(api.scopeRepository(registered, auth, target)).rejects.toMatchObject({code:'GITHUB_APP_DEVELOPMENT_REQUIRED'});
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await api.scopeRepository({...registered,mode:'development'},developer,target)).toBe('scoped-token');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).permissions).toEqual(permissions);
    permissions = {...permissions,pull_requests:'write'};
    await expect(api.scopeRepository({...registered,mode:'development'},developer,target)).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH'});
    permissions = readPermissions;
    await expect(api.scopeRepository({...registered,mode:'development'},developer,target)).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH'});
  });

  it('accepts mode only on authenticated, explicit owner routes and never exposes a grant epoch in status', async () => {
    const {setup,api} = fixture({app:registered,authorization:auth});
    api.verifyRegistration = vi.fn(async () => {});
    const app = express();
    app.use(express.json());
    registerGithubAppRoutes(app, {setup, authPrincipal: (req) => Promise.resolve(req.headers['x-test-session']==='owner' ? principal:null), readOrigin:()=>principal.origin});
    const client = supertest(app);
    const base = '/api/source-control/github/app';
    await client.post(base+'/oauth/start').send({mode:'development'}).expect(403);
    await client.post(base+'/oauth/start').set('x-test-session','owner').send({mode:'admin'}).expect(400);
    const started=await client.post(base+'/oauth/start').set('x-test-session','owner').send({mode:'development'}).expect(200);
    const [callbackCookie, setupCookie]=started.headers['set-cookie'].map((value)=>value.split(';')[0]);
    await client.get('/auth/github-app/oauth').set('Cookie',callbackCookie).query({state:new URL(started.body.url).searchParams.get('state'),code:'ok'}).expect(303);
    const done=await client.post(base+'/complete').set('x-test-session','owner').set('Cookie',setupCookie).expect(200);
    expect(done.body.authorizationMode).toBe('development');
    expect(done.body.app).toMatchObject({mode:'development',settingsUrl:'https://github.com/settings/apps/test-importer'});
    expect(JSON.stringify(done.body)).not.toContain((await setup.getAgentGrantIdentity()).grantEpoch);
  });
});

it('does not use a development token when the installation has not approved new permissions', async () => {
  const app = {...registered,mode:'development'};
  const authorization = {...auth,mode:'development',grantEpoch:'a'.repeat(43)};
  const target = {installationId:9,targetId:45,repositoryId:13,expectedRepository:{owner:'tester',name:'original'}, profile:'contents-write'};
  const fetchImpl = vi.fn(async () => Response.json({message:'Approval required'}, {status:403}));
  await expect(createGitHubAppAPI({fetchImpl}).scopeRepository(app,authorization,target)).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH',status:403});
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('does not accept a development manifest whose privacy setting is missing', async () => {
  const payload = appResponse(developmentPermissions);
  delete payload.public;
  await expect(createGitHubAppAPI({fetchImpl:async()=>Response.json(payload)}).convert('code','development')).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH'});
});

describe('GitHub App private visibility proof', () => {
  const anonymous404 = () => Response.json({message:'Not Found',status:'404'},{status:404});
  it('verifies omitted visibility through the public-only endpoint without sending the user token', async () => {
    const {public:_public, ...payload} = appResponse(developmentPermissions);
    const fetchImpl = vi.fn(async (_url,init)=>init.headers.Authorization ? Response.json(payload) : anonymous404());
    await expect(createGitHubAppAPI({fetchImpl}).verifyRegistration(registered,auth,'development')).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.github.com/apps/test-importer');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer '+auth.accessToken);
    expect(fetchImpl.mock.calls[1][0]).toBe('https://api.github.com/apps/test-importer');
    expect(fetchImpl.mock.calls[1][1].headers).not.toHaveProperty('Authorization');
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({ redirect:'error', cache:'no-store' });
  });
  it('uses the same visibility proof when the manifest conversion omits the field', async () => {
    const {public:_public,...payload}=appResponse(developmentPermissions);
    const fetchImpl=vi.fn(async(url)=>String(url).includes('/app-manifests/')?Response.json(payload):anonymous404());
    await expect(createGitHubAppAPI({fetchImpl}).convert('code','development')).resolves.toMatchObject({mode:'development'});
    expect(fetchImpl.mock.calls[1][1].headers).not.toHaveProperty('Authorization');
  });
  it.each([200,403,429,302,404])('fails closed on an ambiguous or public visibility result (%s)',async status=>{
    const {public:_public,...payload}=appResponse(developmentPermissions);
    const fetchImpl=vi.fn(async(_url,init)=>init.headers.Authorization ? Response.json(payload):Response.json({message:'unexpected'},{status}));
    await expect(createGitHubAppAPI({fetchImpl}).verifyRegistration(registered,auth,'development')).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH'});
  });
  it('rejects a mismatched authenticated app before any anonymous visibility probe',async()=>{
    const {public:_public,...payload}=appResponse(developmentPermissions);
    const fetchImpl=vi.fn(async()=>Response.json({...payload,id:registered.id+1}));
    await expect(createGitHubAppAPI({fetchImpl}).verifyRegistration(registered,auth,'development')).rejects.toMatchObject({code:'GITHUB_APP_PERMISSION_MISMATCH'});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
