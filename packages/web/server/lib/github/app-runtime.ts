import path from 'node:path';
import { createGitHubAppCredentialStore } from './app-credentials.js';
import { createGitHubAppSetup } from './app-setup.js';
import { createGithubAppBrowserOwner, registerGithubAppRoutes } from './app-routes.js';
import { createGithubAppCatalog, registerGithubAppCatalogRoutes } from './app-catalog.js';
import { createGithubAppImporter } from './app-import.js';
import { registerGithubAppImportRoutes } from './app-import-routes.js';
import { GitHubAppError } from './app-api.js';
import { createGithubAppAgentPolicy } from './app-agent-policy.js';
import { registerGithubAppAgentPolicyRoutes } from './app-agent-policy-routes.js';
import { createGithubAppAgentGit } from './app-agent-git.js';
import { createGithubAppAgentGitAudit } from './app-agent-git-audit.js';
import { createGithubAppAgentResources } from './app-agent-resources.js';
import { GITHUB_AGENT_COMMIT_SCHEMA, type GithubAgentExecutor } from '../agent-tool/github-tool.js';
import { z } from 'zod';
import type { createUiAuth } from '../ui-auth/ui-auth.js';
import type { createNetworkOperations } from '../git/network-operations.js';
import type { Application } from '../shared/http-contracts.js';

export const registerGithubAppRuntime = (app: Application, {
  dataDir, homeDirectory, gitBinary, uiAuthController, isRuntimeAvailable, getNetworkOperations, resolveProjectDirectory, isAgentRuntimeAvailable = () => false, isAgentControlEnabled = async () => false,
}: {
  dataDir: string; homeDirectory: string; gitBinary: string;
  uiAuthController: ReturnType<typeof createUiAuth>;
  isRuntimeAvailable: () => boolean;
  getNetworkOperations: () => ReturnType<typeof createNetworkOperations> | null;
  resolveProjectDirectory?: ((directory: string) => Promise<string | null>) | undefined;
  isAgentRuntimeAvailable?: () => boolean;
  isAgentControlEnabled?: () => Promise<boolean>;
}) => {
  const setup = createGitHubAppSetup({
    store: createGitHubAppCredentialStore({ dataDir }),
    authorizationLockPath: path.join(dataDir, 'github-app-authorization.lock'),
  });
  const browserOwner = createGithubAppBrowserOwner({ uiAuthController, configuredOrigin: process.env.OPENCHAMBER_GITHUB_APP_ORIGIN, isRuntimeAvailable });
  registerGithubAppRoutes(app, { setup, ...browserOwner });
  const catalog = createGithubAppCatalog(setup);
  registerGithubAppCatalogRoutes(app, catalog, browserOwner.requireOwner);
  registerGithubAppImportRoutes(app, createGithubAppImporter({
    homeDirectory, gitBinary,
    resolveAuthorizedRepository: catalog.resolveAuthorizedRepository,
    authorizeRepository: catalog.authorizeRepository,
    cloneRepository: (request) => {
      const operations = getNetworkOperations();
      if (!operations || !isRuntimeAvailable()) throw new GitHubAppError('GITHUB_APP_UNAVAILABLE', 503, 'GitHub App import is unavailable on this server.');
      return operations.cloneGithubAppRepository(request);
    },
  }), browserOwner.requireOwner);
  const policy = createGithubAppAgentPolicy({ dataDir, homeDirectory, gitBinary,
    getAgentGrantIdentity: async () => {
      if (!isAgentRuntimeAvailable() || !await isAgentControlEnabled()) throw new GitHubAppError('GITHUB_APP_AGENT_UNAVAILABLE', 503, 'Managed GitHub development requires a local managed OpenCode server.');
      return setup.getAgentGrantIdentity();
    },
    resolveAuthorizedRepository: catalog.resolveAuthorizedRepository,
    resolveProjectDirectory: resolveProjectDirectory ?? (async () => null),
  });
  registerGithubAppAgentPolicyRoutes(app, policy, browserOwner.requireOwner);
  const common = { authorizeSession: policy.authorizeSession, revalidateSession: policy.revalidateSession, catalog, gitBinary };
  const git = createGithubAppAgentGit({ ...common, audit: createGithubAppAgentGitAudit({ dataDir }) });
  const resources = createGithubAppAgentResources({ ...common, ledgerDirectory: path.join(dataDir, 'github-app-agent-mutations') });
  const executeAgentAction: GithubAgentExecutor = async (action, input, context) => {
    if (!isAgentRuntimeAvailable() || !await isAgentControlEnabled()) throw new GitHubAppError('GITHUB_APP_AGENT_UNAVAILABLE', 503, 'Managed GitHub development is unavailable.');
    const result = action === 'github.branch.prepare' ? await git.prepare(context) : action === 'github.push' ? await git.push(context)
      : action === 'github.commit' ? await git.commit({ ...context, ...GITHUB_AGENT_COMMIT_SCHEMA.parse(input) }) : await resources.execute(action, input, context);
    return z.json().parse(result);
  };
  return { executeAgentAction };
};
