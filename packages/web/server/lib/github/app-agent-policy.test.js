import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGithubAppImporter } from './app-import.js';
import { createGithubAppAgentPolicy } from './app-agent-policy.js';
import { registerGithubAppAgentPolicyRoutes } from './app-agent-policy-routes.js';
import { registerCommonRequestMiddleware } from '../server-frame/common-request-middleware.js';

const homes = [];
const repository = { id: 77, owner: 'octocat', name: 'project', fullName: 'octocat/project', private: true, defaultBranch: 'main', archived: false, disabled: false };
const remoteUrl = 'https://github.com/octocat/project.git';
const grant = { appId: 99, userId: 33, grantEpoch: 'a'.repeat(43), mode: 'development' };
const attestations = { reviewedWorkflows: true, protectedRefs: true, noBypass: true, managedOnly: true };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();

const fixture = async () => {
  const rawHome = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-agent-policy-'));
  homes.push(rawHome);
  const homeDirectory = await fs.realpath(rawHome);
  const dataDir = path.join(homeDirectory, 'data');
  await fs.mkdir(dataDir);
  const resolveAuthorizedRepository = vi.fn(async () => repository);
  const getAgentGrantIdentity = vi.fn(async () => grant);
  const importer = createGithubAppImporter({
    homeDirectory, resolveAuthorizedRepository,
    authorizeRepository: async () => ({ repository, accessToken: 'synthetic-read-token' }),
    cloneRepository: async ({destinationPath, authorize}) => {
      await authorize();
      await fs.mkdir(destinationPath);
      git(destinationPath, 'init', '-b', 'main');
      git(destinationPath, 'remote', 'add', 'origin', remoteUrl);
      git(destinationPath, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
      return {state:'succeeded'};
    },
  });
  const { path: directory } = await importer.importRepository(12, 77);
  const worktree = path.join(homeDirectory, 'worktree');
  git(directory, 'worktree', 'add', '-b', 'temporary-work', worktree);
  const resolveProjectDirectory = vi.fn(async value => [directory, worktree].includes(value) ? directory : null);
  const options = { dataDir, homeDirectory, getAgentGrantIdentity, resolveAuthorizedRepository, resolveProjectDirectory };
  const policy = createGithubAppAgentPolicy(options);
  const input = { directory, installationId: 12, repositoryId: 77, expectedRevision: 0, expectedPrivate:true, expectedDefaultBranch:'main', attestations };
  const session = { directory: worktree, sessionId: 'ses_fixture' };
  return { policy, options, input, session, directory, homeDirectory, worktree, dataDir, resolveAuthorizedRepository, getAgentGrantIdentity, resolveProjectDirectory };
};

afterEach(async () => { await Promise.all(homes.splice(0).map(home => fs.rm(home, { recursive: true, force: true }))); });

describe('GitHub App managed autonomy policy', () => {
  it('defaults to disabled and requires the owner’s explicit development grant opt-in', async () => {
    const { policy, input, session, getAgentGrantIdentity } = await fixture();
    expect(await policy.list()).toEqual([]);
    expect(await policy.get(input.directory)).toBeNull();
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({ code:'GITHUB_APP_AUTONOMY_DISABLED' });
    getAgentGrantIdentity.mockResolvedValue({...grant, mode:'read'});
    await expect(policy.enable(input)).rejects.toMatchObject({code:'GITHUB_APP_AUTONOMY_DEVELOPMENT_REQUIRED'});
    getAgentGrantIdentity.mockResolvedValue(grant);
    await expect(policy.enable({...input, attestations:{...attestations, noBypass:false}})).rejects.toMatchObject({status:400});
    expect(await policy.list()).toEqual([]);
  });

  it('refuses an invalid grant identity before creating a policy', async () => {
    const { policy, input, getAgentGrantIdentity } = await fixture();
    getAgentGrantIdentity.mockResolvedValue({...grant, grantEpoch:'not-a-grant-epoch'});
    await expect(policy.enable(input)).rejects.toMatchObject({status:503});
    expect(await policy.list()).toEqual([]);
  });

  it('refuses a partially set up import before creating a policy', async () => {
    const { policy, input, directory } = await fixture();
    const marker = path.join(path.dirname(directory),'.openchamber-github-import.json');
    const record = JSON.parse(await fs.readFile(marker,'utf8'));
    await fs.writeFile(marker,JSON.stringify({...record,setupRequired:true}));
    await expect(policy.enable(input)).rejects.toMatchObject({status:409});
    expect(await policy.list()).toEqual([]);
  });

  it('persists a metadata-only revision and returns a deterministic dedicated branch for the correct worktree', async () => {
    const { policy, options, input, session, directory, worktree, dataDir } = await fixture();
    const approved = await policy.enable(input);
    expect(approved).toMatchObject({ directory, installationId:12, repositoryId:77, remoteUrl, defaultBranch:'main', private:true, enabled:true, revision:1, attestations });
    expect(approved).not.toHaveProperty('grantEpoch');
    const restarted = createGithubAppAgentPolicy(options);
    expect(await restarted.get(directory)).toEqual(approved);
    const snapshot = await restarted.authorizeSession(session);
    expect(snapshot).toEqual({
      ...grant, mode:undefined,
      installationId:12, repositoryId:77, remoteUrl, defaultBranch:'main', private:true,
      branch:'openchamber/agent-'+createHash('sha256').update(session.sessionId).digest('hex').slice(0,24),
      sessionId:session.sessionId, revision:1, directory:worktree, projectDirectory:directory, commonDirectory:path.join(directory,'.git')
    });
    expect(await restarted.revalidateSession(snapshot)).toEqual(snapshot);
    const records = await fs.readdir(dataDir);
    expect(records).toEqual(['github-app-agent-policy.json']);
    expect(await fs.readFile(path.join(dataDir, records[0]), 'utf8')).not.toMatch(/synthetic-read-token|accessToken|privateKey|clientSecret/);
    if (process.platform !== 'win32') expect((await fs.stat(path.join(dataDir, records[0]))).mode & 0o077).toBe(0);
  });

  it('refuses visibility drift on an already approved repository', async () => {
    const {policy,input,session,resolveAuthorizedRepository} = await fixture();
    await policy.enable(input);
    resolveAuthorizedRepository.mockResolvedValue({...repository,private:false});
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:409});
  });

  it('requires fresh approval when visibility changes between selection and enable or after approval', async () => {
    const {policy, input, session, resolveAuthorizedRepository} = await fixture();
    resolveAuthorizedRepository.mockResolvedValue({...repository, private:false});
    await expect(policy.enable(input)).rejects.toMatchObject({status:409});
    expect(await policy.list()).toEqual([]);
    const publicPolicy = await policy.enable({...input,expectedPrivate:false});
    expect(publicPolicy.private).toBe(false);
    expect((await policy.authorizeSession(session)).private).toBe(false);
    resolveAuthorizedRepository.mockResolvedValue(repository);
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:409});
    const renewed = await policy.enable({...input,expectedRevision:1});
    expect(renewed.private).toBe(true);
  });

  it('refuses approval for a default branch that changed since the browser selected it', async () => {
    const {policy,input,resolveAuthorizedRepository} = await fixture();
    resolveAuthorizedRepository.mockResolvedValue({...repository, defaultBranch:'develop'});
    await expect(policy.enable(input)).rejects.toMatchObject({status:409});
    expect(await policy.list()).toEqual([]);
    expect(await policy.enable({...input,expectedDefaultBranch:'develop'})).toMatchObject({defaultBranch:'develop'});
  });

  it('rejects stale revisions and authorizations after revocation and reapproval', async () => {
    const { policy, options, input, session, directory } = await fixture();
    await policy.enable(input);
    const snapshot = await policy.authorizeSession(session);
    const concurrent = createGithubAppAgentPolicy(options);
    await expect(concurrent.enable(input)).rejects.toMatchObject({status:409});
    expect(await concurrent.revoke({directory, expectedRevision:1})).toMatchObject({enabled:false, revision:2});
    await expect(policy.revalidateSession(snapshot)).rejects.toMatchObject({status:403});
    await policy.enable({...input, expectedRevision:2});
    await expect(policy.revalidateSession(snapshot)).rejects.toMatchObject({status:409});
    expect((await concurrent.get(directory)).revision).toBe(3);
  });

  it.each(['grant','repo','default','archived','disabled','branch-name','visibility'])('fails closed when the current %s differs from the approved policy', async failure => {
    const {policy,input,session,getAgentGrantIdentity,resolveAuthorizedRepository} = await fixture();
    await policy.enable(input);
    const snapshot = await policy.authorizeSession(session);
    if (failure === 'grant') getAgentGrantIdentity.mockResolvedValue({...grant, grantEpoch:'b'.repeat(43)});
    if (failure === 'repo') resolveAuthorizedRepository.mockResolvedValue({...repository, name:'renamed',fullName:'octocat/renamed'});
    if (failure === 'default') resolveAuthorizedRepository.mockResolvedValue({...repository, defaultBranch:'develop'});
    if (failure === 'archived') resolveAuthorizedRepository.mockResolvedValue({...repository, archived:true});
    if (failure === 'disabled') resolveAuthorizedRepository.mockResolvedValue({...repository, disabled:true});
    if (failure === 'visibility') resolveAuthorizedRepository.mockResolvedValue({...repository, private:false});
    if (failure === 'branch-name') resolveAuthorizedRepository.mockResolvedValue({...repository, defaultBranch:snapshot.branch});
    await expect(policy.revalidateSession(snapshot)).rejects.toMatchObject({status:409});
  });

  it('refuses a changed origin, forged project mapping, and an unregistered directory', async () => {
    const {policy,input,session,directory,homeDirectory,resolveProjectDirectory} = await fixture();
    await policy.enable(input);
    git(directory,'remote','set-url','origin','https://github.com/octocat/other.git');
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:409});
    git(directory,'remote','set-url','origin',remoteUrl);
    const unrelated = path.join(homeDirectory,'unrelated');
    await fs.mkdir(unrelated);
    git(unrelated,'init','-b','main');
    git(unrelated,'remote','add','origin',remoteUrl);
    await expect(policy.authorizeSession({...session,directory:unrelated})).rejects.toMatchObject({status:403});
    resolveProjectDirectory.mockResolvedValue(directory);
    await expect(policy.authorizeSession({...session,directory:unrelated})).rejects.toMatchObject({status:409});
  });

  it('revokes immediately even while a repository permission check is pending', async () => {
    const {policy,options,input,session,directory,resolveAuthorizedRepository} = await fixture();
    await policy.enable(input);
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    let entered;
    const reached = new Promise(resolve => { entered = resolve; });
    resolveAuthorizedRepository.mockImplementationOnce(async () => {
      entered();
      await waiting;
      return repository;
    });
    const run = policy.authorizeSession(session);
    await reached;
    const restarted = createGithubAppAgentPolicy(options);
    await restarted.revoke({directory,expectedRevision:1});
    release();
    await expect(run).rejects.toMatchObject({status:403});
  });

  it('refuses a different effective push URL even though the imported fetch URL is unchanged', async () => {
    const {policy,input,session,directory} = await fixture();
    await policy.enable(input);
    git(directory,'remote','set-url','--push','origin','https://github.com/octocat/other.git');
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:409});
  });

  it('requires the certified checkout and detects replacement of its common Git directory', async () => {
    const {policy,input,session,directory} = await fixture();
    const marker = path.join(path.dirname(directory),'.openchamber-github-import.json');
    const content = await fs.readFile(marker);
    await fs.rm(marker);
    await expect(policy.enable(input)).rejects.toMatchObject({status:409});
    await fs.writeFile(marker,content,{mode:0o600});
    await policy.enable(input);
    const common = path.join(directory,'.git');
    await fs.rename(common, common+'-old');
    await fs.cp(common+'-old',common,{recursive:true});
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:409});
  });

  it('rejects a corrupted durable policy instead of silently resetting authority', async () => {
    const { policy, input, session, dataDir } = await fixture();
    await policy.enable(input);
    await fs.writeFile(path.join(dataDir,'github-app-agent-policy.json'),'{invalid');
    await expect(policy.authorizeSession(session)).rejects.toMatchObject({status:503});
    await expect(policy.enable(input)).rejects.toMatchObject({status:503});
    expect(await fs.readFile(path.join(dataDir,'github-app-agent-policy.json'),'utf8')).toBe('{invalid');
  });

  it('requires owner auth and strict schema on GET and mutations', async () => {
    const {policy,input,directory} = await fixture();
    const app = express();
    registerCommonRequestMiddleware(app,{express});
    registerGithubAppAgentPolicyRoutes(app,policy,(req,res,next)=>req.headers['x-owner'] === 'synthetic-owner' ? next():res.status(403).end());
    const endpoint='/api/source-control/github/app/autonomy';
    await request(app).get(endpoint).expect(403);
    await request(app).post(endpoint+'/enable').send(input).expect(403);
    await request(app).post(endpoint+'/enable').set('x-owner','synthetic-owner').send({...input, appId:4}).expect(400);
    await request(app).get(endpoint).set('x-owner','synthetic-owner').expect(200,{policies:[]});
    const enabled = await request(app).post(endpoint+'/enable').set('x-owner','synthetic-owner').send(input).expect(200);
    expect(enabled.headers['cache-control']).toBe('no-store');
    expect(enabled.body.policy).toMatchObject({enabled:true,revision:1});
    await request(app).get(endpoint).set('x-owner','synthetic-owner').query({directory}).expect(200,{policy:enabled.body.policy});
    const revoked=await request(app).post(endpoint+'/revoke').set('x-owner','synthetic-owner').send({directory,expectedRevision:1}).expect(200);
    expect(revoked.body.policy).toMatchObject({enabled:false,revision:2});
  });
});
