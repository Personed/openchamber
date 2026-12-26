import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { registerCommonRequestMiddleware } from '../server-frame/common-request-middleware.js';
import { registerGithubAppImportRoutes } from './app-import-routes.js';

const endpoint = '/api/source-control/github/app/repositories/import';
const fixture = ({ requireOwner = (_req, _res, next) => next(), importRepository = vi.fn(async () => ({ path: '/fixture/repo-77/checkout' })) } = {}) => {
  const app = express();
  registerCommonRequestMiddleware(app, { express });
  registerGithubAppImportRoutes(app, { importRepository }, requireOwner);
  return { app, importRepository };
};

describe('GitHub App repository import route', () => {
  it('accepts only the selected installation and repository IDs through the production JSON middleware', async () => {
    const { app, importRepository } = fixture();
    const response = await request(app).post(endpoint).send({ installationId: 12, repositoryId: 77 }).expect(200);
    expect(response.body).toEqual({ path: '/fixture/repo-77/checkout' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(importRepository).toHaveBeenCalledExactlyOnceWith(12, 77);
    await request(app).post(endpoint).send({ installationId: 12, repositoryId: 77, destinationPath: '/etc' }).expect(400);
    expect(importRepository).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-owner before any import authorization or clone', async () => {
    const { app, importRepository } = fixture({ requireOwner: (_req, res) => res.status(403).end() });
    const denied = await request(app).post(endpoint).send({ installationId: 12, repositoryId: 77 }).expect(403);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect(importRepository).not.toHaveBeenCalled();
  });

  it('maps external authorization errors without returning provider details', async () => {
    const { app } = fixture({ importRepository: async () => { throw Object.assign(new Error('upstream header fixture-secret'), { code: 'GITHUB_APP_REPOSITORY_UNAVAILABLE' }); } });
    const response = await request(app).post(endpoint).send({ installationId: 12, repositoryId: 77 }).expect(403);
    expect(response.body.code).toBe('GITHUB_APP_REPOSITORY_UNAVAILABLE');
    expect(response.text).not.toContain('fixture-secret');
  });
});
