import fs from 'node:fs/promises';
import path from 'node:path';
import { execGit } from '../git-process/index.js';
import { z } from 'zod';
import { isolateManagedHome, managedEnvironment } from '../git/managed-transport.js';
import type { GithubAppCatalog, GithubAppRepository } from './app-catalog.js';
import type { createNetworkOperations } from '../git/network-operations.js';

const importErrors = {
  GITHUB_APP_INVALID_REQUEST: [400, 'Invalid GitHub App import request'],
  GITHUB_APP_NOT_CONNECTED: [401, 'Connect a GitHub App to import repositories'],
  GITHUB_APP_REAUTH_REQUIRED: [401, 'Reconnect GitHub App to renew repository access'],
  GITHUB_APP_INSTALLATION_UNAVAILABLE: [403, 'GitHub App installation access is unavailable'],
  GITHUB_APP_REPOSITORY_UNAVAILABLE: [403, 'GitHub App repository access is unavailable'],
  GITHUB_APP_ACCESS_DENIED: [403, 'GitHub refused repository access'],
  GITHUB_APP_AUTHORIZATION_CHANGED: [409, 'GitHub App authorization changed. Refresh the repository list'],
  GITHUB_APP_IMPORT_CONFLICT: [409, 'Repository or import destination changed. Refresh before trying again'],
  GITHUB_APP_RATE_LIMITED: [429, 'GitHub rate limit reached. Try again later'],
  GITHUB_APP_CATALOG_UNAVAILABLE: [502, 'GitHub repository catalog is temporarily unavailable'],
  GITHUB_APP_IMPORT_FAILED: [502, 'GitHub App repository import failed'],
  GITHUB_APP_STORAGE_UNAVAILABLE: [503, 'GitHub App credential storage is unavailable'],
  GITHUB_APP_UNAVAILABLE: [503, 'GitHub App import is unavailable on this server'],
  GITHUB_APP_IMPORT_TIMEOUT: [504, 'GitHub App repository import timed out'],
} as const;

type FailureCode = keyof typeof importErrors;
const failure = (code: FailureCode) => {
  const [status, message] = importErrors[code];
  return Object.assign(new Error(message), { status, code });
};

export const githubAppImportFailure = (cause: unknown) => {
  if (cause instanceof Error && 'code' in cause) {
    switch (cause.code) {
      case 'GITHUB_APP_INVALID_REQUEST':
      case 'GITHUB_APP_NOT_CONNECTED':
      case 'GITHUB_APP_REAUTH_REQUIRED':
      case 'GITHUB_APP_INSTALLATION_UNAVAILABLE':
      case 'GITHUB_APP_REPOSITORY_UNAVAILABLE':
      case 'GITHUB_APP_ACCESS_DENIED':
      case 'GITHUB_APP_AUTHORIZATION_CHANGED':
      case 'GITHUB_APP_IMPORT_CONFLICT':
      case 'GITHUB_APP_RATE_LIMITED':
      case 'GITHUB_APP_CATALOG_UNAVAILABLE':
      case 'GITHUB_APP_IMPORT_FAILED':
      case 'GITHUB_APP_STORAGE_UNAVAILABLE':
      case 'GITHUB_APP_UNAVAILABLE':
      case 'GITHUB_APP_IMPORT_TIMEOUT': return failure(cause.code);
      case 'EEXIST':
      case 'CONFLICT': return failure('GITHUB_APP_IMPORT_CONFLICT');
    }
  }
  return failure('GITHUB_APP_IMPORT_FAILED');
};

const repositoryEndpoint = (repository: GithubAppRepository, id: number) => {
  if (repository.id !== id || repository.fullName !== `${repository.owner}/${repository.name}`
    || !/^[A-Za-z0-9][A-Za-z0-9-]{0,98}$/.test(repository.owner)
    || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.name) || ['.', '..'].includes(repository.name)) {
    throw failure('GITHUB_APP_REPOSITORY_UNAVAILABLE');
  }
  return `https://github.com/${repository.fullName}.git`;
};

const readEntry = async (file: string) => {
  try { return await fs.lstat(file); }
  catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return null;
    throw cause;
  }
};

const ensureDirectory = async (directory: string) => {
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'EEXIST')) throw cause;
  }
  if (!(await fs.lstat(directory)).isDirectory()) throw failure('GITHUB_APP_IMPORT_CONFLICT');
};

const destinationFor = async (homeDirectory: string, repositoryId: number) => {
  let directory = await fs.realpath(homeDirectory);
  for (const part of ['OpenChamberProjects', 'github', `repo-${repositoryId}`]) {
    directory = path.join(directory, part);
    await ensureDirectory(directory);
  }
  return path.join(directory, 'checkout');
};

const verifyExistingCheckout = async (directory: string, endpoint: string, gitBinary: string) => {
  if (!(await readEntry(directory))?.isDirectory() || !(await readEntry(path.join(directory, '.git')))?.isDirectory()) {
    throw failure('GITHUB_APP_IMPORT_CONFLICT');
  }
  if (!(await readEntry(path.join(directory, '.git', 'HEAD')))?.isFile()
    || !(await readEntry(path.join(directory, '.git', 'objects')))?.isDirectory()) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  const config = path.join(directory, '.git', 'config');
  if (!(await readEntry(config))?.isFile()) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  const env = managedEnvironment(process.env, process.platform);
  isolateManagedHome(env, process.platform);
  try {
    const { stdout } = await execGit(gitBinary, ['config', '--no-includes', '--file', config, '--get-all', 'remote.origin.url'], {
      cwd: directory, env, timeout: 5_000, maxBuffer: 8 * 1024, windowsHide: true,
    });
    if (stdout.trim() !== endpoint) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  } catch { throw failure('GITHUB_APP_IMPORT_CONFLICT'); }
};

const markerPath = (directory: string) => path.join(path.dirname(directory), '.openchamber-github-import.json');
const markerSchema = z.strictObject({ repositoryId: z.number(), remoteUrl: z.string(), device: z.string(), inode: z.string(), created: z.number(), setupRequired: z.boolean() });
const markerFor = async (directory: string, repositoryId: number, remoteUrl: string) => {
  const stats = await fs.lstat(directory, { bigint: true });
  if (!stats.isDirectory()) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  return { repositoryId, remoteUrl, device: String(stats.dev), inode: String(stats.ino), created: Number(stats.birthtimeMs) };
};

const verifyMarker = async (directory: string, repositoryId: number, remoteUrl: string) => {
  const marker = markerPath(directory);
  const stats = await readEntry(marker);
  if (!stats?.isFile() || stats.size > 4096) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  try {
    const stored = markerSchema.parse(JSON.parse(await fs.readFile(marker, 'utf8')));
    const current = await markerFor(directory, repositoryId, remoteUrl);
    if (stored.repositoryId !== current.repositoryId || stored.remoteUrl !== current.remoteUrl || stored.device !== current.device
      || stored.inode !== current.inode || stored.created !== current.created) throw failure('GITHUB_APP_IMPORT_CONFLICT');
    return stored.setupRequired;
  } catch { throw failure('GITHUB_APP_IMPORT_CONFLICT'); }
};

export const verifyGithubAppImportedCheckout = async ({ homeDirectory, directory, repositoryId, remoteUrl, gitBinary = 'git' }: {
  homeDirectory: string; directory: string; repositoryId: number; remoteUrl: string; gitBinary?: string;
}) => {
  let expected = await fs.realpath(homeDirectory);
  for (const part of ['OpenChamberProjects', 'github', `repo-${repositoryId}`, 'checkout']) {
    expected = path.join(expected, part);
    if (!(await readEntry(expected))?.isDirectory()) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  }
  if (directory !== expected || await fs.realpath(directory) !== directory) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  if (await verifyMarker(directory, repositoryId, remoteUrl)) throw failure('GITHUB_APP_IMPORT_CONFLICT');
  await verifyExistingCheckout(directory, remoteUrl, gitBinary);
};

type ImportResult = { path: string; setupRequired?: true };
type ImportDependencies = Pick<GithubAppCatalog, 'resolveAuthorizedRepository' | 'authorizeRepository'> & {
  homeDirectory: string;
  gitBinary?: string;
  cloneRepository: ReturnType<typeof createNetworkOperations>['cloneGithubAppRepository'];
};

export const createGithubAppImporter = ({ homeDirectory, gitBinary = 'git', resolveAuthorizedRepository, authorizeRepository, cloneRepository }: ImportDependencies) => {
  const activeImports = new Map<string, Promise<ImportResult>>();
  return {
    async importRepository(installationId: number, repositoryId: number): Promise<ImportResult> {
      if (!Number.isSafeInteger(installationId) || installationId <= 0 || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
        throw failure('GITHUB_APP_INVALID_REQUEST');
      }
      const remoteUrl = repositoryEndpoint(await resolveAuthorizedRepository(installationId, repositoryId), repositoryId);
      const key = `${installationId}:${repositoryId}:${remoteUrl}`;
      const active = activeImports.get(key);
      if (active) return active;
      const pending = (async (): Promise<ImportResult> => {
        const destinationPath = await destinationFor(homeDirectory, repositoryId);
        if (await readEntry(destinationPath)) {
          const setupRequired = await verifyMarker(destinationPath, repositoryId, remoteUrl);
          await verifyExistingCheckout(destinationPath, remoteUrl, gitBinary);
          return setupRequired ? { path: destinationPath, setupRequired: true } : { path: destinationPath };
        }
        if (await readEntry(markerPath(destinationPath))) throw failure('GITHUB_APP_IMPORT_CONFLICT');
        let authorizationFailure: ReturnType<typeof failure> | undefined;
        const result = await cloneRepository({
          remoteUrl, destinationPath, installationId, repositoryId,
          authorize: async () => {
            try {
              const grant = await authorizeRepository(installationId, repositoryId);
              if (repositoryEndpoint(grant.repository, repositoryId) !== remoteUrl) throw failure('GITHUB_APP_IMPORT_CONFLICT');
              return grant.accessToken;
            } catch (cause) {
              authorizationFailure = githubAppImportFailure(cause);
              throw authorizationFailure;
            }
          },
        }).catch((cause: unknown) => { throw authorizationFailure ?? cause; });
        if (authorizationFailure) throw authorizationFailure;
        if (result.state === 'succeeded' || (result.state === 'partial' && result.completedSteps.includes('checked-out'))) {
          const current = await resolveAuthorizedRepository(installationId, repositoryId).catch((cause: unknown) => {
            const error = githubAppImportFailure(cause);
            if (error.status === 401 || error.status === 403 || error.status === 409) throw failure('GITHUB_APP_AUTHORIZATION_CHANGED');
            throw error;
          });
          if (repositoryEndpoint(current, repositoryId) !== remoteUrl) throw failure('GITHUB_APP_AUTHORIZATION_CHANGED');
          await verifyExistingCheckout(destinationPath, remoteUrl, gitBinary);
          try {
            const marker = await markerFor(destinationPath, repositoryId, remoteUrl);
            await fs.writeFile(markerPath(destinationPath), JSON.stringify({ ...marker, setupRequired: result.state === 'partial' }), { mode: 0o600, flag: 'wx' });
          } catch { return { path: destinationPath, setupRequired: true }; }
          return result.state === 'partial' ? { path: destinationPath, setupRequired: true } : { path: destinationPath };
        }
        if (result.state === 'conflicted') throw failure('GITHUB_APP_IMPORT_CONFLICT');
        if (result.error?.code === 'TIMEOUT') throw failure('GITHUB_APP_IMPORT_TIMEOUT');
        if (result.error?.code === 'AUTHENTICATION_REQUIRED' || result.error?.code === 'AUTHENTICATION_FAILED') throw failure('GITHUB_APP_REPOSITORY_UNAVAILABLE');
        throw failure('GITHUB_APP_IMPORT_FAILED');
      })();
      activeImports.set(key, pending);
      try { return await pending; }
      finally { activeImports.delete(key); }
    },
  };
};
