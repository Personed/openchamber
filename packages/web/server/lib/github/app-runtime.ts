import path from 'node:path';
import { createGitHubAppCredentialStore } from './app-credentials.js';
import { createGitHubAppSetup } from './app-setup.js';
import { createGithubAppBrowserOwner, registerGithubAppRoutes } from './app-routes.js';
import { createGithubAppCatalog, registerGithubAppCatalogRoutes } from './app-catalog.js';
import { createGithubAppImporter } from './app-import.js';
import { registerGithubAppImportRoutes } from './app-import-routes.js';
import { GitHubAppError } from './app-api.js';
import type { createUiAuth } from '../ui-auth/ui-auth.js';
import type { createNetworkOperations } from '../git/network-operations.js';
import type { Application } from '../shared/http-contracts.js';

export const registerGithubAppRuntime = (app: Application, {
  dataDir, homeDirectory, gitBinary, uiAuthController, isRuntimeAvailable, getNetworkOperations,
}: {
  dataDir: string; homeDirectory: string; gitBinary: string;
  uiAuthController: ReturnType<typeof createUiAuth>;
  isRuntimeAvailable: () => boolean;
  getNetworkOperations: () => ReturnType<typeof createNetworkOperations> | null;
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
};
