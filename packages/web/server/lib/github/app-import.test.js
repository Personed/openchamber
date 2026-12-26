import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGithubAppImporter } from './app-import.js';

const repository = { id: 77, owner: 'octocat', name: 'secret-project', fullName: 'octocat/secret-project', private: true };
const endpoint = 'https://github.com/octocat/secret-project.git';
const homes = [];

const setup = async ({ resolveAuthorizedRepository = vi.fn(async () => repository), authorizeRepository = vi.fn(async () => ({ repository, accessToken: 'fixture-secret' })), cloneRepository, partial = false } = {}) => {
  const homeDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-app-import-'));
  homes.push(homeDirectory);
  const clone = cloneRepository ?? vi.fn(async (request) => {
    expect(await request.authorize()).toBe('fixture-secret');
    await fs.mkdir(request.destinationPath, { recursive: true });
    await fs.mkdir(path.join(request.destinationPath, '.git'));
    await fs.mkdir(path.join(request.destinationPath, '.git', 'objects'));
    await fs.writeFile(path.join(request.destinationPath, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.writeFile(path.join(request.destinationPath, '.git', 'config'), `[remote "origin"]\n\turl = ${endpoint}\n`);
    return partial ? { state: 'partial', completedSteps: ['checked-out'] } : { state: 'succeeded' };
  });
  return { homeDirectory, clone, resolveAuthorizedRepository, authorizeRepository, importer: createGithubAppImporter({ homeDirectory, resolveAuthorizedRepository, authorizeRepository, cloneRepository: clone }) };
};

afterEach(async () => {
  await Promise.all(homes.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('GitHub App repository import', () => {
  it('clones the authorized repository and uses fresh authorization for transfer', async () => {
    const { importer, homeDirectory, clone, resolveAuthorizedRepository, authorizeRepository } = await setup();
    const destination = path.join(homeDirectory, 'OpenChamberProjects', 'github', 'repo-77', 'checkout');
    expect(await importer.importRepository(12, 77)).toEqual({ path: destination });
    expect(clone).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl: endpoint, destinationPath: destination, installationId: 12, repositoryId: 77 }));
    expect(JSON.stringify(clone.mock.calls)).not.toContain('fixture-secret');
    expect(resolveAuthorizedRepository.mock.calls).toEqual([[12, 77], [12, 77]]);
    expect(authorizeRepository.mock.calls).toEqual([[12, 77]]);
    expect(await fs.readFile(path.join(destination, '.git/config'), 'utf8')).not.toContain('fixture-secret');
  });

  it('refuses a repository renamed between selection and transfer', async () => {
    const authorizeRepository = vi.fn(async () => ({ repository: { ...repository, name: 'renamed', fullName: 'octocat/renamed' }, accessToken: 'fresh-secret' }));
    const cloneRepository = vi.fn(async (request) => { await request.authorize(); return { state: 'succeeded' }; });
    const { importer } = await setup({ authorizeRepository, cloneRepository });
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409 });
  });

  it.each(['renamed', 'revoked'])('keeps a completed checkout unregistered if repository authorization is %s during transfer', async (change) => {
    const resolveAuthorizedRepository = vi.fn(async () => repository).mockResolvedValueOnce(repository);
    if (change === 'renamed') resolveAuthorizedRepository.mockResolvedValueOnce({ ...repository, name: 'new-name', fullName: 'octocat/new-name' });
    else resolveAuthorizedRepository.mockRejectedValueOnce(Object.assign(new Error('Access revoked'), { status: 403, code: 'GITHUB_APP_REPOSITORY_UNAVAILABLE' }));
    const { importer, clone, homeDirectory } = await setup({ resolveAuthorizedRepository });
    const directory = path.join(homeDirectory, 'OpenChamberProjects', 'github', 'repo-77');
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409, code: 'GITHUB_APP_AUTHORIZATION_CHANGED' });
    expect(await fs.readFile(path.join(directory, 'checkout', '.git/config'), 'utf8')).toContain(endpoint);
    await expect(fs.stat(path.join(directory, '.openchamber-github-import.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409 });
    expect(clone).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['GITHUB_APP_AUTHORIZATION_CHANGED', 409], ['GITHUB_APP_RATE_LIMITED', 429],
    ['GITHUB_APP_REAUTH_REQUIRED', 401], ['GITHUB_APP_STORAGE_UNAVAILABLE', 503],
  ])('preserves %s from the fresh transfer authorization after a generic transport failure', async (code, status) => {
    const authorizeRepository = vi.fn(async () => { throw Object.assign(new Error('private provider detail'), { code, status }); });
    const cloneRepository = vi.fn(async (request) => {
      await expect(request.authorize()).rejects.toThrow();
      return { state: 'failed', error: { code: 'AUTHENTICATION_REQUIRED' } };
    });
    const { importer } = await setup({ authorizeRepository, cloneRepository });
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status, code });
    await expect(importer.importRepository(12, 77)).rejects.not.toThrow('private provider detail');
  });

  it('rejects a denied repository without invoking Git or creating an import folder', async () => {
    const resolveAuthorizedRepository = vi.fn(async () => { throw Object.assign(new Error('Not authorized'), { status: 403, code: 'GITHUB_APP_REPOSITORY_UNAVAILABLE' }); });
    const { importer, clone, homeDirectory } = await setup({ resolveAuthorizedRepository });
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 403 });
    expect(clone).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(homeDirectory, 'OpenChamberProjects'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps existing unrelated directories intact and refuses symlink destinations', async () => {
    const { importer, clone, homeDirectory } = await setup();
    const parent = path.join(homeDirectory, 'OpenChamberProjects', 'github', 'repo-77');
    await fs.mkdir(parent, { recursive: true });
    await fs.mkdir(path.join(parent, 'checkout'));
    await fs.writeFile(path.join(parent, 'checkout', 'user-file'), 'keep');
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409 });
    expect(await fs.readFile(path.join(parent, 'checkout', 'user-file'), 'utf8')).toBe('keep');
    await fs.rm(path.join(parent, 'checkout'), { recursive: true });
    await fs.symlink(homeDirectory, path.join(parent, 'checkout'), 'junction');
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409 });
    expect(clone).not.toHaveBeenCalled();
  });

  it('replays a completed import only after re-authorizing the same repository', async () => {
    const { importer, clone, authorizeRepository, resolveAuthorizedRepository } = await setup();
    const first = await importer.importRepository(12, 77);
    expect(await importer.importRepository(12, 77)).toEqual(first);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(authorizeRepository).toHaveBeenCalledTimes(1);
    expect(resolveAuthorizedRepository).toHaveBeenCalledTimes(3);
    resolveAuthorizedRepository.mockRejectedValueOnce(Object.assign(new Error('Revoked'), { status: 403 }));
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 403 });
  });

  it('does not adopt a manually created directory with a matching origin', async () => {
    const { importer, clone, homeDirectory } = await setup();
    const checkout = path.join(homeDirectory, 'OpenChamberProjects', 'github', 'repo-77', 'checkout');
    await fs.mkdir(path.join(checkout, '.git'), { recursive: true });
    await fs.writeFile(path.join(checkout, '.git', 'config'), `[remote "origin"]\n\turl = ${endpoint}\n`);
    await expect(importer.importRepository(12, 77)).rejects.toMatchObject({ status: 409 });
    expect(clone).not.toHaveBeenCalled();
  });

  it('keeps checkout setup warnings on replay without cloning again', async () => {
    const { importer, clone } = await setup({ partial: true });
    const first = await importer.importRepository(12, 77);
    expect(first.setupRequired).toBe(true);
    expect(await importer.importRepository(12, 77)).toEqual(first);
    expect(clone).toHaveBeenCalledTimes(1);
  });
});
