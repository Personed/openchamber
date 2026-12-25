import { describe, expect, test } from 'bun:test';
import { githubProjectImportClient } from '@/lib/api/github-project-import';

const installation = { id: 23, account: { id: 42, login: 'acme', type: 'Organization' }, repositorySelection: 'selected', suspended: false };
const repository = { id: 15, owner: 'acme', name: 'private-repo', fullName: 'acme/private-repo', private: true, defaultBranch: 'main', archived: false, disabled: false };

const fixture = (responses: Response[]) => {
  const requests: Array<{ path: string; init: RequestInit }> = [];
  const client = githubProjectImportClient(async (path, init) => {
    requests.push({ path, init });
    const response = responses.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  });
  return { client, requests };
};

describe('GitHub project import client', () => {
  test('loads installed accounts and repository pages without exposing credentials', async () => {
    const { client, requests } = fixture([
      Response.json({ state: 'connected', setupAvailable: true, user: { id: 42, login: 'acme' } }),
      Response.json({ installations: [installation], nextPage: null }),
      Response.json({ repositories: [{ ...repository, ignored: 'not a UI field' }], nextPage: 2 }),
    ]);
    const signal = new AbortController().signal;
    expect(await client.status(signal)).toBe('connected');
    expect(await client.installations(1, signal)).toEqual({ items: [installation], nextPage: null });
    expect(await client.repositories(23, 1, signal)).toEqual({ items: [repository], nextPage: 2 });
    expect(requests.map(request => request.path)).toEqual([
      '/api/source-control/github/app/status', '/api/source-control/github/app/installations?page=1',
      '/api/source-control/github/app/installations/23/repositories?page=1',
    ]);
    expect(requests.every(request => request.init.signal === signal)).toBe(true);
  });
  test('distinguishes revoked access, throttling, malformed responses and successful empty lists', async () => {
    const { client } = fixture([
      Response.json({ code: 'forbidden' }, { status: 403 }),
      Response.json({ code: 'rate_limited' }, { status: 429 }),
      Response.json({ installations: [] }),
      Response.json({ installations: [], nextPage: null }),
    ]);
    expect(await client.installations(1).catch(error => error)).toMatchObject({ reason: 'access' });
    expect(await client.installations(1).catch(error => error)).toMatchObject({ reason: 'rate-limit' });
    expect(await client.installations(1).catch(error => error)).toMatchObject({ reason: 'unavailable' });
    expect(await client.installations(1)).toEqual({ items: [], nextPage: null });
  });
  test('uses only explicit installation and repository IDs to request import', async () => {
    const { client, requests } = fixture([Response.json({ path: '/work/acme/private-repo' })]);
    expect(await client.importRepository(23, 15)).toEqual({ path: '/work/acme/private-repo' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe('/api/source-control/github/app/repositories/import');
    expect(requests[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ installationId: 23, repositoryId: 15 });
    expect(await client.importRepository(-1, 15).catch(error => error)).toMatchObject({ reason: 'unavailable' });
    expect(requests).toHaveLength(1);
  });
});


test('connected server without owner access does not advertise the authorized catalog', async () => {
  const { client } = fixture([
    Response.json({ state: 'connected', setupAvailable: false }),
    Response.json({ state: 'storage-unavailable', setupAvailable: false }),
    Response.json({ state: 'connected' }),
  ]);
  expect(await client.status()).toBe('browser-required');
  expect(await client.status()).toBe('storage-unavailable');
  expect(await client.status().catch(error => error)).toMatchObject({ reason: 'unavailable' });
});
