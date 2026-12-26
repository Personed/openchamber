import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGitHubAppCredentialStore } from './app-credentials.js';
import { createPluginSecretVault } from '../guests/plugin-secret-vault.js';

const roots = [];
const credentials = () => ({
  app: {
    id: 431, slug: 'test-project-import', clientId: 'Iv1.fixtureTest', clientSecret: 'synthetic-client-secret',
    owner: { id: 75, login: 'fixture-owner', type: 'User' },
  },
  authorization: {
    user: { id: 75, login: 'fixture-owner' },
    accessToken: 'synthetic-user-access-token', refreshToken: 'synthetic-refresh-token',
    expiresAt: 1810000000000, refreshTokenExpiresAt: 1820000000000,
  },
});

const fixture = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-github-app-'));
  roots.push(root);
  const dataDir = path.join(root, 'data');
  const keyFile = path.join(root, 'key');
  await fs.mkdir(dataDir, { mode: 0o700 });
  await fs.writeFile(keyFile, '4a'.repeat(32), { mode: 0o600 });
  const env = { PATH: '', OPENCHAMBER_PLUGIN_KEY_FILE: keyFile };
  const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' });
  return { root, dataDir, keyFile, env, store };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('GitHub App credential store', () => {
  it('keeps a grant only in memory if no protected backend was configured', async () => {
    const { dataDir } = await fixture();
    const options = { dataDir, env: { PATH: '' }, platform: 'linux' };
    const store = createGitHubAppCredentialStore(options);
    expect(await store.available()).toBe(true);
    expect(await store.storageMode()).toBe('memory');
    expect(await store.read()).toBeNull();
    const original = credentials();
    await store.write(original);
    original.app.clientSecret = 'mutated';
    const answer = await store.read();
    expect(answer).toEqual(credentials());
    answer.app.clientSecret = 'mutated-again';
    expect(await store.read()).toEqual(credentials());
    expect(await fs.readdir(dataDir)).toEqual([]);
    expect(await createGitHubAppCredentialStore(options).read()).toBeNull();
    await store.clear();
    expect(await store.read()).toBeNull();
  });

  it('round-trips a protected grant after recreation, never writes plaintext and removes the grant on clear', async () => {
    const { dataDir, env, store } = await fixture();
    expect(await store.available()).toBe(true);
    expect(await store.storageMode()).toBe('protected');
    expect(await store.read()).toBeNull();
    await store.write(credentials());
    const files = await fs.readdir(dataDir, { recursive: true, withFileTypes: true });
    for (const file of files.filter((entry) => entry.isFile())) {
      const location = path.join(file.parentPath, file.name);
      const contents = await fs.readFile(location, 'utf8');
      for (const secret of [credentials().app.clientSecret, credentials().authorization.accessToken, credentials().authorization.refreshToken]) {
        expect(contents).not.toContain(secret);
      }
      if (process.platform !== 'win32') expect((await fs.stat(location)).mode & 0o077).toBe(0);
    }
    const recreated = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' });
    expect(await recreated.read()).toEqual(credentials());
    await recreated.clear();
    expect(await recreated.read()).toBeNull();
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toBeNull();
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toEqual([]);
  });

  it('does not silently downgrade persisted secrets to memory if the key disappears or changes', async () => {
    const { dataDir, keyFile, env, store } = await fixture();
    await store.write(credentials());
    await fs.writeFile(keyFile, '6b'.repeat(32), { mode: 0o600 });
    const wrongKey = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' });
    expect(await wrongKey.available()).toBe(false);
    await expect(wrongKey.read()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    await expect(wrongKey.write(credentials())).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    await fs.rm(keyFile);
    const missingKey = createGitHubAppCredentialStore({ dataDir, env: { PATH: '' }, platform: 'linux' });
    expect(await missingKey.available()).toBe(false);
    expect(await missingKey.storageMode()).toBe('protected');
    await expect(missingKey.read()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    await fs.writeFile(keyFile, '4a'.repeat(32), { mode: 0o600 });
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toEqual(credentials());
  });

  it('fails closed when a stored secret is corrupted instead of appearing disconnected', async () => {
    const { dataDir, env, store } = await fixture();
    await store.write(credentials());
    const dir = path.join(dataDir, 'plugin-secrets-vault');
    const [file] = await fs.readdir(dir);
    await fs.writeFile(path.join(dir, file), 'not-an-authenticated-payload');
    const recreated = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' });
    expect(await recreated.available()).toBe(false);
    await expect(recreated.read()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
  });

  it('rejects unexpected private key material or invalid records without replacing the committed grant', async () => {
    const { store } = await fixture();
    await store.write(credentials());
    await expect(store.write({ ...credentials(), pem: 'UNEXPECTED PRIVATE KEY' })).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    await expect(store.write({ ...credentials(), authorization: { ...credentials().authorization, accessToken: 'bad\r\n' } })).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await store.read()).toEqual(credentials());
  });

  it('preserves the committed grant when writing a replacement fails', async () => {
    const { dataDir, env } = await fixture();
    const underlying = createPluginSecretVault({ dataDir, env, platform: 'linux' });
    let fail = false;
    const vault = { ...underlying, set: async (key, value) => {
      await underlying.set(key, value);
      if (fail) throw new Error('write interrupted');
    } };
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux', vault: () => vault });
    await store.write(credentials());
    fail = true;
    const next = credentials();
    next.authorization.accessToken = 'replacement-token';
    await expect(store.write(next)).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await store.read()).toEqual(credentials());
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toEqual(credentials());
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toHaveLength(1);
  });

  it('rotates the protected grant and keeps just the new value across reload', async () => {
    const { dataDir, env, store } = await fixture();
    await store.write(credentials());
    const next = credentials();
    next.authorization.accessToken = 'replacement-access';
    next.authorization.refreshToken = 'replacement-refresh';
    await store.write(next);
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toEqual(next);
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toHaveLength(1);
  });

  it('detaches credentials immediately when protected deletion must be retried', async () => {
    const { dataDir, env } = await fixture();
    const underlying = createPluginSecretVault({ dataDir, env, platform: 'linux' });
    let fail = false;
    const vault = { ...underlying, delete: async key => {
      if (fail) throw new Error('storage temporarily inaccessible');
      await underlying.delete(key);
    } };
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux', vault: () => vault });
    await store.write(credentials());
    fail = true;
    await expect(store.clear()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await store.read()).toBeNull();
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toBeNull();
    fail = false;
    await store.clear();
    expect(await fs.readdir(dataDir)).toEqual(['plugin-secrets-vault']);
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toEqual([]);
  });

  it('refuses an explicitly configured but unusable protected backend before writing any secret', async () => {
    const { dataDir, keyFile, env } = await fixture();
    await fs.rm(keyFile);
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' });
    expect(await store.available()).toBe(false);
    expect(await store.storageMode()).toBe('protected');
    await expect(store.write(credentials())).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await fs.readdir(dataDir)).toEqual([]);
  });

  it('detaches the current grant even if the bounded retirement backlog is full', async () => {
    const { dataDir, env } = await fixture();
    const underlying = createPluginSecretVault({ dataDir, env, platform: 'linux' });
    const vault = { ...underlying, delete: async () => { throw new Error('deletion unavailable'); } };
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux', vault: () => vault });
    await store.write(credentials());
    for (let i = 0; i < 32; i++) {
      const next = credentials();
      next.authorization.accessToken = `replacement-${i}`;
      await store.write(next);
    }
    await expect(store.clear()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await store.read()).toBeNull();
    expect(await createGitHubAppCredentialStore({ dataDir, env, platform: 'linux' }).read()).toBeNull();
  });

  it('proves an empty protected store can write and retrieve before creating an App, without passive probes or retained records', async () => {
    const { dataDir, env } = await fixture();
    const underlying = createPluginSecretVault({ dataDir, env, platform: 'linux' });
    let probes = 0;
    const vault = { ...underlying, set: async (key, value) => {
      probes++;
      await underlying.set(key, value);
    } };
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux', vault: () => vault });
    expect(await store.available()).toBe(true);
    expect(await store.storageMode()).toBe('protected');
    expect(probes).toBe(0);
    await store.verifyWritable();
    expect(probes).toBe(1);
    expect(await store.read()).toBeNull();
    expect(await fs.readdir(dataDir)).toEqual(['plugin-secrets-vault']);
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toEqual([]);
  });

  it('refuses registration when a nominally available protected store fails the actual write', async () => {
    const { dataDir, env } = await fixture();
    const underlying = createPluginSecretVault({ dataDir, env, platform: 'linux' });
    const vault = { ...underlying, set: async (key, value) => {
      await underlying.set(key, value);
      throw new Error('locked or interrupted storage');
    } };
    const store = createGitHubAppCredentialStore({ dataDir, env, platform: 'linux', vault: () => vault });
    expect(await store.available()).toBe(true);
    await expect(store.verifyWritable()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await store.read()).toBeNull();
    expect(await fs.readdir(dataDir)).toEqual(['plugin-secrets-vault']);
    expect(await fs.readdir(path.join(dataDir, 'plugin-secrets-vault'))).toEqual([]);
  });

  it('does not accept process memory as verified durable storage for creating a GitHub App', async () => {
    const { dataDir } = await fixture();
    const store = createGitHubAppCredentialStore({ dataDir, env: { PATH: '' }, platform: 'linux' });
    await expect(store.verifyWritable()).rejects.toMatchObject({ code: 'GITHUB_APP_STORAGE_UNAVAILABLE' });
    expect(await fs.readdir(dataDir)).toEqual([]);
  });
});

it('preserves new grant metadata in protected storage while rejecting incomplete development consent', async () => {
  const { dataDir, env, store } = await fixture();
  await store.write(credentials());
  const upgraded = credentials();
  upgraded.app.mode = 'development';
  upgraded.authorization.mode = 'development';
  upgraded.authorization.grantEpoch = 'x'.repeat(43);
  await store.write(upgraded);
  expect(await createGitHubAppCredentialStore({ dataDir, env, platform:'linux' }).read()).toEqual(upgraded);
  const incomplete = credentials();
  incomplete.authorization.mode = 'development';
  await expect(store.write(incomplete)).rejects.toMatchObject({code:'GITHUB_APP_STORAGE_UNAVAILABLE'});
  expect(await store.read()).toEqual(upgraded);
});
