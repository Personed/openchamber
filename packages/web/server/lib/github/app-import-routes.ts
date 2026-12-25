import { z } from 'zod';
import type { Application, RequestHandler } from '../shared/http-contracts.js';
import { githubAppImportFailure, type createGithubAppImporter } from './app-import.js';

const requestSchema = z.strictObject({ installationId: z.number().int().positive(), repositoryId: z.number().int().positive() });

export const registerGithubAppImportRoutes = (app: Application, importer: ReturnType<typeof createGithubAppImporter>, requireOwner: RequestHandler) => {
  app.post('/api/source-control/github/app/repositories/import', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, requireOwner, async (req, res) => {
    const input = requestSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ code: 'GITHUB_APP_INVALID_REQUEST', error: 'Invalid GitHub App import request' });
    try {
      return res.json(await importer.importRepository(input.data.installationId, input.data.repositoryId));
    } catch (cause) {
      const failure = githubAppImportFailure(cause);
      return res.status(failure.status).json({ code: failure.code, error: failure.message });
    }
  });
};
