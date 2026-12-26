import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { acceptsSecretVersion, createPluginSecretVault, type PluginSecretVault } from '../guests/plugin-secret-vault.js';
import { writePrivateFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { githubAppModeSchema } from './app-permissions.js';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1).max(8192).refine(value => value.trim() === value && !/[\0\r\n]/.test(value));
const login = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const credentialsSchema = z.object({
  app: z.object({
    id, slug: login, clientId: text, clientSecret: text, mode: githubAppModeSchema.optional(),
    owner: z.object({ id, login, type: z.enum(['User', 'Organization']) }).strict(),
  }).strict(),
  authorization: z.object({
    user: z.object({ id, login }).strict(),
    accessToken: text, refreshToken: text,
    expiresAt: id, refreshTokenExpiresAt: id,
    mode: githubAppModeSchema.optional(), grantEpoch: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  }).strict().optional(),
}).strict().refine(({ app, authorization }) => !authorization || (
  (authorization.mode === undefined) === (authorization.grantEpoch === undefined)
  && (authorization.mode !== 'development' || app.mode === 'development')
));

export type GitHubAppCredentials = z.infer<typeof credentialsSchema>;

const MAX_RETIRED = 32;
const secretVersion = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const pointerSchema = z.object({
  version: z.literal(1),
  current: secretVersion.nullable(),
  retired: z.array(secretVersion).max(MAX_RETIRED + 1),
}).strict().refine(({ current, retired }) => new Set(retired).size === retired.length
  && (current === null || (retired.length <= MAX_RETIRED && !retired.includes(current))));
type Pointer = z.infer<typeof pointerSchema>;

const storageError = () => Object.assign(new Error('Protected GitHub App credential storage is unavailable.'), {
  code: 'GITHUB_APP_STORAGE_UNAVAILABLE',
});

const missing = (error: unknown): error is { code: 'ENOENT' } =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';

const keyFor = (version: string) => ({ guestId: 'github-app', installationId: 'machine', fieldId: 'credentials', version });
const emptyPointer = (): Pointer => ({ version: 1, current: null, retired: [] });

interface GitHubAppCredentialStoreOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  vault?: () => PluginSecretVault;
}

type Storage = { mode: 'memory' } | { mode: 'protected'; vault: PluginSecretVault; pointer: Pointer | null };

export const createGitHubAppCredentialStore = ({
  dataDir, env = process.env, platform = process.platform,
  vault: resolveVault = () => createPluginSecretVault({ dataDir, env, platform }),
}: GitHubAppCredentialStoreOptions) => {
  if (!path.isAbsolute(dataDir)) throw storageError();
  const pointerFile = path.join(dataDir, 'github-app-credential-ref.json');
  const lockPath = pointerFile + '.lock';
  let memory: GitHubAppCredentials | null = null;
  let tail = Promise.resolve();

  const readPointer = async (): Promise<Pointer | null> => {
    try {
      const stat = await fs.lstat(pointerFile);
      if (!stat.isFile() || stat.size > 16_384 || (platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw storageError();
      return pointerSchema.parse(JSON.parse(await fs.readFile(pointerFile, 'utf8')));
    } catch (error) {
      if (missing(error)) return null;
      throw storageError();
    }
  };

  const writePointer = (pointer: Pointer) => writePrivateFileAtomic(pointerFile, JSON.stringify(pointerSchema.parse(pointer)));

  const requireVersions = (vault: PluginSecretVault, pointer: Pointer | null) => {
    if (pointer && [...pointer.retired, ...(pointer.current ? [pointer.current] : [])]
      .some(version => !acceptsSecretVersion(vault, version))) throw storageError();
  };

  const serialize = <Result>(operation: (storage: Storage) => Promise<Result>): Promise<Result> => {
    const task = tail.then(async () => {
      try {
        const vault = resolveVault();
        if (vault.available) {
          return await withSourceControlFileLock(lockPath, async () => {
            const pointer = await readPointer();
            requireVersions(vault, pointer);
            return operation({ mode: 'protected', vault, pointer });
          });
        }
        if (env.OPENCHAMBER_PLUGIN_KEY_FILE !== undefined || await readPointer()) throw storageError();
        return await operation({ mode: 'memory' });
      } catch {
        throw storageError();
      }
    });
    tail = task.then(() => undefined, () => undefined);
    return task;
  };

  const readProtected = async (vault: PluginSecretVault, pointer: Pointer | null) => {
    if (!pointer?.current) return null;
    const value = await vault.get(keyFor(pointer.current));
    if (value === null) throw storageError();
    return credentialsSchema.parse(JSON.parse(value));
  };

  const retire = async (vault: PluginSecretVault, pointer: Pointer) => {
    const remaining: string[] = [];
    for (const version of pointer.retired) {
      try { await vault.delete(keyFor(version)); }
      catch { remaining.push(version); }
    }
    if (pointer.current === null && remaining.length === 0) await fs.rm(pointerFile, { force: true });
    else if (remaining.length !== pointer.retired.length) writePointer({ ...pointer, retired: remaining });
    return remaining;
  };

  const read = () => serialize(async storage => storage.mode === 'memory'
    ? (memory === null ? null : credentialsSchema.parse(memory))
    : readProtected(storage.vault, storage.pointer));

  const write = (record: GitHubAppCredentials) => serialize(async storage => {
    const parsed = credentialsSchema.parse(record);
    if (storage.mode === 'memory') {
      memory = parsed;
      return;
    }
    const { vault } = storage;
    const previous = storage.pointer ?? emptyPointer();
    await readProtected(vault, previous);
    const retired = await retire(vault, previous);
    if (retired.length >= MAX_RETIRED) throw storageError();
    const next = (vault.versionPrefix ?? '') + randomUUID();
    const staged: Pointer = { version: 1, current: previous.current, retired: [...retired, next] };
    writePointer(staged);
    const committed: Pointer = {
      version: 1, current: next, retired: previous.current ? [...retired, previous.current] : retired,
    };
    try {
      const value = JSON.stringify(parsed);
      await vault.set(keyFor(next), value);
      if (await vault.get(keyFor(next)) !== value) throw storageError();
      writePointer(committed);
    } catch {
      await retire(vault, staged).catch(() => undefined);
      throw storageError();
    }
    await retire(vault, committed).catch(() => undefined);
    memory = null;
  });

  const clear = () => serialize(async storage => {
    memory = null;
    if (storage.mode === 'memory' || !storage.pointer) return;
    const { vault, pointer } = storage;
    const retired = await retire(vault, pointer);
    const detached = { version: 1 as const, current: null, retired: pointer.current ? [...retired, pointer.current] : retired };
    writePointer(detached);
    if ((await retire(vault, detached)).length > 0) throw storageError();
  });

  const verifyWritable = () => serialize(async storage => {
    if (storage.mode !== 'protected') throw storageError();
    const { vault } = storage;
    const nonce = randomUUID();
    const key = keyFor((vault.versionPrefix ?? '') + nonce);
    const probePath = path.join(dataDir, `.github-app-storage-probe-${nonce}`);
    let proved = false;
    let attemptedVaultWrite = false;
    try {
      writePrivateFileAtomic(probePath, nonce);
      if (await fs.readFile(probePath, 'utf8') !== nonce) throw storageError();
      attemptedVaultWrite = true;
      await vault.set(key, nonce);
      proved = await vault.get(key) === nonce;
    } catch { proved = false; }
    if (attemptedVaultWrite) {
      try {
        await vault.delete(key);
        if (await vault.get(key) !== null) proved = false;
      } catch { proved = false; }
    }
    try { await fs.rm(probePath, { force: true }); }
    catch { proved = false; }
    if (!proved) throw storageError();
  });

  return {
    read, write, clear, verifyWritable,
    available: async () => { try { await read(); return true; } catch { return false; } },
    storageMode: async (): Promise<'protected' | 'memory'> => {
      try {
        return env.OPENCHAMBER_PLUGIN_KEY_FILE !== undefined || await readPointer() || resolveVault().available
          ? 'protected' : 'memory';
      } catch {
        return 'protected';
      }
    },
  };
};
