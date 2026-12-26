import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createGithubAppCatalog, registerGithubAppCatalogRoutes } from './app-catalog.js';

const base = '/api/source-control/github/app';
const api = 'https://api.github.com';
const token = 'ghu_test_do_not_expose';
const scoped = 'github_pat_scoped_test_do_not_expose';
const installation = (id, login, extra = {}) => ({
  id, account: { id: id + 500, login, type: 'Organization' },
  repository_selection: 'selected', suspended_at: null, access_tokens_url: 'PRIVATE_MARKER', ...extra,
});
const repository = (id, owner, name, extra = {}) => ({
  id, owner: { id: 511, login: owner }, name, full_name: `${owner}/${name}`,
  private: true, default_branch: 'main', archived: false, disabled: false,
  clone_url: 'https://user:secret@example.test/repo', ...extra,
});
const response = (itemsKey, items, total = items.length, link) => Response.json({ total_count: total, [itemsKey]: items }, {
  headers: link ? { link } : undefined,
});
const next = (path, page) => `<${api}${path}?per_page=100&page=${page}>; rel="next"`;
const fixtures = ({ respond, getAccessToken = async () => token, getCatalogOwnerId = async () => 511, getRepositoryAccessToken = async () => scoped, getAgentGrantIdentity, invalidateAccessToken, requireOwner = (_req, _res, next) => next() } = {}) => {
  const calls = [];
  const catalog = createGithubAppCatalog({ getAccessToken, getCatalogOwnerId, getRepositoryAccessToken, getAgentGrantIdentity, invalidateAccessToken }, {
    fetchImpl: async (url, options) => {
      const endpoint = new URL(String(url));
      expect(endpoint.origin).toBe(api);
      expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${token}`);
      expect(options.redirect).toBe('error');
      calls.push(endpoint.pathname + endpoint.search);
      return respond(endpoint);
    },
  });
  const app = express();
  registerGithubAppCatalogRoutes(app, catalog, requireOwner);
  return { catalog, app, calls };
};

const list = (items, total, link) => response('installations', items, total, link);
const repos = (items, total, link) => response('repositories', items, total, link);
const installationPath = '/user/installations';
const repoPath = '/user/installations/11/repositories';

const normal = (url) => {
  if (url.pathname === installationPath) return list([installation(11, 'acme')]);
  if (url.pathname === repoPath) return repos([repository(33, 'acme', 'private-code')]);
  throw new Error('Unexpected provider request');
};

describe('GitHub App repository catalog', () => {
  it('projects only verified installation and repository metadata, with no credentials or upstream URLs', async () => {
    const { app } = fixtures({ respond: normal });
    const installs = await request(app).get(`${base}/installations`).expect(200);
    expect(installs.headers['cache-control']).toBe('no-store');
    expect(installs.body).toEqual({ installations: [{ id: 11, account: { id: 511, login: 'acme', type: 'Organization' }, repositorySelection: 'selected', suspended: false }], nextPage: null });
    const found = await request(app).get(`${base}/installations/11/repositories`).expect(200);
    expect(found.headers['cache-control']).toBe('no-store');
    expect(found.body).toEqual({ repositories: [{ id: 33, owner: 'acme', name: 'private-code', fullName: 'acme/private-code', private: true, defaultBranch: 'main', archived: false, disabled: false }], nextPage: null });
    expect(found.text).not.toMatch(/secret|token|clone_url/);
    expect(installs.text).not.toMatch(/PRIVATE_MARKER|access_tokens/);
  });

  it('paginates through organizations and repositories on GitHub without dropping private results', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => installation(i + 100, `org-${i}`));
    const pages = Array.from({ length: 100 }, (_, i) => repository(i + 100, 'acme', `repo-${i}`));
    const { catalog, app, calls } = fixtures({ respond: (url) => {
      const page = url.searchParams.get('page');
      if (url.pathname === installationPath) return page === '1'
        ? list(ids, 101, next(installationPath, 2))
        : list([installation(11, 'acme')], 101);
      return page === '1' ? repos(pages, 101, next(repoPath, 2)) : repos([repository(33, 'acme', 'private-code')], 101);
    } });
    expect((await request(app).get(`${base}/installations`).expect(200)).body.nextPage).toBe(2);
    expect((await request(app).get(`${base}/installations?page=2`).expect(200)).body.installations[0].id).toBe(11);
    expect((await request(app).get(`${base}/installations/11/repositories`).expect(200)).body.nextPage).toBe(2);
    expect((await request(app).get(`${base}/installations/11/repositories?page=2`).expect(200)).body.repositories[0].id).toBe(33);
    const authorized = await catalog.authorizeRepository(11, 33);
    expect(authorized.repository.id).toBe(33);
    expect(authorized.accessToken).toBe(scoped);
    expect(calls).toContain(`${repoPath}?per_page=100&page=2`);
  });

  it('mints only an exact repository scoped credential and refuses fallback to the catalog token', async () => {
    const mint = vi.fn(async () => scoped);
    const { catalog } = fixtures({ respond: normal, getRepositoryAccessToken: mint });
    const authorized = await catalog.authorizeRepository(11, 33);
    expect(authorized.accessToken).toBe(scoped);
    expect(mint).toHaveBeenCalledWith(11, 511, 33, token, { owner: 'acme', name: 'private-code' });
    const { catalog: insecure } = fixtures({ respond: normal, getRepositoryAccessToken: async () => token });
    await expect(insecure.authorizeRepository(11, 33)).rejects.toMatchObject({ status: 403 });
  });

  it('does not dereference a supplied installation ID absent from the user-authorized installations', async () => {
    const { app, calls, catalog } = fixtures({ respond: normal });
    await request(app).get(`${base}/installations/99/repositories`).expect(403);
    await expect(catalog.resolveAuthorizedRepository(99, 33)).rejects.toMatchObject({ status: 403 });
    expect(calls.every((call) => call.startsWith(`${installationPath}?`))).toBe(true);
  });

  it('rejects a suspended installation even if its repository listing could still answer', async () => {
    const { app, calls } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme', { suspended_at: '2026-12-25T00:00:00Z' })])
      : repos([repository(33, 'acme', 'private-code')]) });
    const blocked = await request(app).get(`${base}/installations/11/repositories`).expect(403);
    expect(blocked.body.code).toBe('GITHUB_APP_INSTALLATION_UNAVAILABLE');
    expect(calls).toHaveLength(1);
  });

  it('rechecks membership before import and denies revoked access although the list was previously successful', async () => {
    let granted = true;
    const { app, catalog } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')]) : repos(granted ? [repository(33, 'acme', 'private-code')] : []) });
    await request(app).get(`${base}/installations/11/repositories`).expect(200);
    granted = false;
    await expect(catalog.authorizeRepository(11, 33)).rejects.toMatchObject({ status: 403, code: 'GITHUB_APP_REPOSITORY_UNAVAILABLE' });
  });

  it('uses current authoritative repository coordinates after a rename', async () => {
    const { catalog } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')]) : repos([repository(33, 'acme', 'renamed')]) });
    await expect(catalog.resolveAuthorizedRepository(11, 33)).resolves.toMatchObject({ id: 33, fullName: 'acme/renamed' });
  });

  it('refuses import of a disabled repository', async () => {
    const { catalog } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')]) : repos([repository(33, 'acme', 'private-code', { disabled: true })]) });
    await expect(catalog.authorizeRepository(11, 33)).rejects.toMatchObject({ status: 403, code: 'GITHUB_APP_REPOSITORY_UNAVAILABLE' });
  });

  it('permits an authorized archived repository to be imported read-only', async () => {
    const { catalog } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')]) : repos([repository(33, 'acme', 'private-code', { archived: true })]) });
    await expect(catalog.authorizeRepository(11, 33)).resolves.toMatchObject({ repository: { archived: true }, accessToken: scoped });
  });

  it.each(['0', '-1','1e3','1.2','10001','9007199254740993'])('rejects invalid page %s before any credential or network work', async (page) => {
    const getAccessToken = vi.fn(async () => token);
    const { app } = fixtures({ respond: normal, getAccessToken });
    await request(app).get(`${base}/installations?page=${page}`).expect(400);
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('does not replace a real empty inventory with an error, or errors with an empty inventory', async () => {
    const { app } = fixtures({ respond: () => list([]) });
    expect((await request(app).get(`${base}/installations`).expect(200)).body).toEqual({ installations: [], nextPage: null });
    const { app: broken } = fixtures({ respond: () => Response.json({ secret: token }) });
    const failed = await request(broken).get(`${base}/installations`).expect(502);
    expect(failed.body.code).toBe('GITHUB_APP_CATALOG_UNAVAILABLE');
    expect(failed.text).not.toContain(token);
  });

  it.each([
    [401, {}, 401, 'GITHUB_APP_REAUTH_REQUIRED'],
    [403, {}, 403, 'GITHUB_APP_ACCESS_DENIED'],
    [403, { 'x-ratelimit-remaining': '0' }, 429, 'GITHUB_APP_RATE_LIMITED'],
    [429, {}, 429, 'GITHUB_APP_RATE_LIMITED'],
    [503, {}, 502, 'GITHUB_APP_CATALOG_UNAVAILABLE'],
  ])('maps provider HTTP %i without leaking provider error body', async (status, headers, expectedStatus, code) => {
    const { app } = fixtures({ respond: () => Response.json({ message: token }, { status, headers }) });
    const result = await request(app).get(`${base}/installations`).expect(expectedStatus);
    expect(result.body.code).toBe(code);
    expect(result.text).not.toContain(token);
  });

  it('fails closed on missing connection and never substitutes another provider credential', async () => {
    const { app, calls } = fixtures({ respond: normal, getAccessToken: async () => {
      throw Object.assign(new Error(token), { status: 401, code: 'GITHUB_APP_NOT_CONNECTED' });
    } });
    const result = await request(app).get(`${base}/installations`).expect(401);
    expect(result.body.code).toBe('GITHUB_APP_NOT_CONNECTED');
    expect(result.text).not.toContain(token);
    expect(calls).toEqual([]);
  });

  it('refuses repository coordinates that are not a safe GitHub owner/name pair', async () => {
    const { catalog } = fixtures({ respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')]) : repos([repository(33, 'acme', '../escape')]) });
    await expect(catalog.authorizeRepository(11, 33)).rejects.toMatchObject({ status: 502 });
  });

  it('denies the catalog before credentials when the owner gate refuses', async () => {
    const getAccessToken = vi.fn(async () => token);
    const { app, calls } = fixtures({ respond: normal, getAccessToken, requireOwner: (_req, res) => res.status(403).json({ code: 'OWNER_REQUIRED' }) });
    const denied = await request(app).get(`${base}/installations/11/repositories`).expect(403);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('discards a successful repo page if the connected account changes during its read', async () => {
    let current = token;
    const { app } = fixtures({ getAccessToken: async () => current, respond: (url) => {
      if (url.pathname === installationPath) return list([installation(11, 'acme')]);
      current = 'another_account';
      return repos([repository(33, 'acme', 'private-code')]);
    } });
    const failed = await request(app).get(`${base}/installations/11/repositories`).expect(401);
    expect(failed.text).not.toContain('private-code');
  });

  it('marks the exact revoked credential unavailable on 401, without invalidating it for throttling', async () => {
    const invalidateAccessToken = vi.fn(async () => {});
    const { app } = fixtures({ invalidateAccessToken, respond: () => Response.json({}, { status: 429 }) });
    await request(app).get(`${base}/installations`).expect(429);
    expect(invalidateAccessToken).not.toHaveBeenCalled();
    const { app: revoked } = fixtures({ invalidateAccessToken, respond: () => Response.json({}, { status: 401 }) });
    await request(revoked).get(`${base}/installations`).expect(401);
    expect(invalidateAccessToken).toHaveBeenCalledExactlyOnceWith(token);
  });

  it('never follows an off-origin pagination URL', async () => {
    const { app, calls } = fixtures({ respond: () => list([installation(11, 'acme')], 101, '<https://example.test/steal>; rel="next"') });
    await request(app).get(`${base}/installations`).expect(502);
    expect(calls).toHaveLength(1);
  });

  it('omits and refuses installations outside the registered private App owner even if the user token can see them', async () => {
    const mint = vi.fn(async () => scoped);
    const { app, catalog, calls } = fixtures({ getRepositoryAccessToken: mint, respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme'), installation(12, 'other-owner')])
      : repos([repository(33, 'other-owner', 'private-other', { owner: { id: 512, login: 'other-owner' } })]) });
    const found = (await request(app).get(`${base}/installations`).expect(200)).body.installations;
    expect(found.map(item => item.id)).toEqual([11]);
    await request(app).get(`${base}/installations/12/repositories`).expect(403);
    await expect(catalog.authorizeRepository(12, 33)).rejects.toMatchObject({ status: 403 });
    expect(mint).not.toHaveBeenCalled();
    expect(calls.every(call => call.startsWith(`${installationPath}?`))).toBe(true);
  });

  it('requires the immutable owner ID rather than a matching repository-owner login', async () => {
    const mint = vi.fn(async () => scoped);
    const { catalog, app } = fixtures({ getRepositoryAccessToken: mint, respond: (url) => url.pathname === installationPath
      ? list([installation(11, 'acme')])
      : repos([repository(33, 'acme', 'private-code', { owner: { id: 888, login: 'acme' } })]) });
    await request(app).get(`${base}/installations/11/repositories`).expect(502);
    await expect(catalog.authorizeRepository(11, 33)).rejects.toMatchObject({ status: 502 });
    expect(mint).not.toHaveBeenCalled();
  });

  it('discards pages if the verified App owner changes during a request even with the same token', async () => {
    let ownerId = 511;
    const { app } = fixtures({ getCatalogOwnerId: async () => ownerId, respond: (url) => {
      if (url.pathname === installationPath) return list([installation(11, 'acme')]);
      ownerId = 888;
      return repos([repository(33, 'acme', 'private-code')]);
    } });
    const failed = await request(app).get(`${base}/installations/11/repositories`).expect(409);
    expect(failed.text).not.toContain('private-code');
  });
});


describe('Development repository authorization', () => {
  const identity = { appId:123, userId:456, grantEpoch:'a'.repeat(43), mode:'development' };
  it.each(['contents-read','contents-write','pull-read','pull-write','issue-read','issue-write','ci-read'])('binds the %s scope to the exact development grant', async profile => {
    const mint = vi.fn(async () => scoped);
    const { catalog } = fixtures({ respond: normal, getRepositoryAccessToken:mint, getAgentGrantIdentity:async()=>identity });
    expect(await catalog.authorizeRepository(11,33,profile)).toMatchObject({repository:{id:33,fullName:'acme/private-code'},accessToken:scoped,identity});
    expect(mint).toHaveBeenCalledExactlyOnceWith(11,511,33,token,{owner:'acme',name:'private-code'},profile);
  });
  it('denies a read-only grant and archived repositories before minting an agent token', async () => {
    const mint = vi.fn(async()=>scoped);
    const { catalog } = fixtures({ respond:normal,getRepositoryAccessToken:mint,getAgentGrantIdentity:async()=>({...identity,mode:'read'}) });
    await expect(catalog.authorizeRepository(11,33,'contents-write')).rejects.toMatchObject({ code:'GITHUB_APP_DEVELOPMENT_REQUIRED' });
    const archived = fixtures({ respond:url=>url.pathname===installationPath?list([installation(11,'acme')]):repos([repository(33,'acme','private-code',{archived:true})]), getRepositoryAccessToken:mint,getAgentGrantIdentity:async()=>identity });
    await expect(archived.catalog.authorizeRepository(11,33,'contents-write')).rejects.toMatchObject({ code:'GITHUB_APP_REPOSITORY_UNAVAILABLE' });
    expect(mint).not.toHaveBeenCalled();
  });
  it('discards a minted token when a renewed explicit consent rotates the grant epoch even if the catalog token string is unchanged', async () => {
    let current = identity;
    const { catalog } = fixtures({ respond:normal, getAgentGrantIdentity:async()=>current, getRepositoryAccessToken:async()=>{
      current={...identity,grantEpoch:'b'.repeat(43)};
      return scoped;
    } });
    await expect(catalog.authorizeRepository(11,33,'pull-write')).rejects.toMatchObject({code:'GITHUB_APP_AUTHORIZATION_CHANGED'});
  });
});
