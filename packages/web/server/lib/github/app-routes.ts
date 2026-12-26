import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requestAccountOf } from '../client-auth/client-connections.js';
import { isSecureOrLocalConnection, isLoopbackHostHeader } from '../security/client-address.js';
import { getCurrentRequestOrigin } from '../ui-auth/ui-passkeys.js';
import type { createUiAuth } from '../ui-auth/ui-auth.js';
import type { Application, Request, RequestHandler, Response } from '../shared/http-contracts.js';
import { githubAppModeSchema } from './app-permissions.js';
import { GitHubAppError } from './app-api.js';
import { githubAppFlowTtlSeconds, type createGitHubAppSetup, type GitHubAppPrincipal } from './app-setup.js';

type Setup = ReturnType<typeof createGitHubAppSetup>;
type AuthPrincipal = (req: Request, res: Response) => Promise<GitHubAppPrincipal | null>;
type ReadOrigin = (req: Request) => string | null;
const prefix = '/api/source-control/github/app';
const callbackRoot = '/auth/github-app';
const callbackCookie = 'oc_github_app_callback';
const setupCookie = 'oc_github_app_setup';
const callbackQuery = z.object({ state: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().max(256).optional(), error: z.string().max(128).optional() });
const oauthBody = z.object({ mode: githubAppModeSchema.default('read') }).strict();
const organizationBody = oauthBody.extend({ organization: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/).optional() });
const cookieSchema = z.union([z.string().transform((value) => [value]), z.array(z.string())]).catch([]);
const readCookie = (req: Request, name: string) => {
  const values = z.string().catch('').parse(req.headers.cookie).split(';').map((value) => value.trim()).filter((value) => value.startsWith(`${name}=`));
  return values.length === 1 ? values[0]?.slice(name.length + 1) ?? '' : '';
};
const appendCookie = (res: Response, origin: string, value: string, maxAge: number, kind: 'callback'|'setup') => {
  const name = kind === 'callback' ? callbackCookie : setupCookie;
  const path = kind === 'callback' ? callbackRoot : prefix;
  const cookie = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', kind === 'callback' ? 'SameSite=Lax' : 'SameSite=Strict',
    `Max-Age=${maxAge}`, ...(origin.startsWith('https:') ? ['Secure'] : [])].join('; ');
  res.setHeader('Set-Cookie', [...cookieSchema.parse(res.getHeader('Set-Cookie')), cookie]);
};
const noStore = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
};
const normalizedOrigin = (raw: string) => {
  const value = URL.parse(raw);
  if (!value || value.username || value.password || value.pathname !== '/' || value.search || value.hash) return null;
  if (value.protocol !== 'https:' && !(value.protocol === 'http:' && isLoopbackHostHeader(value.host))) return null;
  return value.origin;
};
const errorResponse = (res: Response, error: Error | null) => {
  if (error instanceof GitHubAppError) return res.status(error.status).json({ code: error.code, error: error.message });
  return res.status(503).json({ code: 'GITHUB_APP_UNAVAILABLE', error: 'GitHub App setup is unavailable. Retry later.' });
};
const denyOwner = (res: Response) => res.status(403).json({ code: 'GITHUB_APP_OWNER_REQUIRED', error: 'Open this server in a signed-in browser to manage GitHub Apps.' });

export const createGithubAppBrowserOwner = ({ uiAuthController, configuredOrigin, isRuntimeAvailable = () => true }: {
  uiAuthController: Pick<ReturnType<typeof createUiAuth>, 'enabled' | 'resolveAuthContext'>;
  configuredOrigin?: string | undefined;
  isRuntimeAvailable?: () => boolean;
}) => {
  const readOrigin: ReadOrigin = (req) => {
    const origin = normalizedOrigin(getCurrentRequestOrigin(req));
    if (!origin) return null;
    const loopback = isLoopbackHostHeader(new URL(origin).host);
    if (configuredOrigin !== undefined ? normalizedOrigin(configuredOrigin) !== origin : !loopback) return null;
    return isSecureOrLocalConnection(req) ? origin : null;
  };
  const authPrincipal: AuthPrincipal = async (req, res) => {
    if (!isRuntimeAvailable() || !uiAuthController.enabled || req.headers.authorization !== undefined || req.headers['sec-fetch-site'] === 'cross-site') return null;
    const origin = readOrigin(req);
    if (!origin || (req.headers.origin !== undefined && req.headers.origin !== origin)
      || (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== origin)) return null;
    const context = await uiAuthController.resolveAuthContext(req, res, { allowClientAuth: false, allowUrlToken: false });
    if (context?.type !== 'session' || !context.token || requestAccountOf(req)) return null;
    return { origin, sessionId: createHash('sha256').update(context.token).digest('base64url') };
  };
  const requireOwner: RequestHandler = async (req, res, next) => {
    try {
      if (!await authPrincipal(req, res)) return denyOwner(res);
      next();
    } catch (error) {
      return errorResponse(res, error instanceof Error ? error : null);
    }
  };
  return { authPrincipal, readOrigin, requireOwner };
};

export const registerGithubAppRoutes = (app: Application, { setup, authPrincipal, readOrigin = (req) => normalizedOrigin(getCurrentRequestOrigin(req)) }: {
  setup: Setup; authPrincipal: AuthPrincipal; readOrigin?: ReadOrigin;
}) => {
  const owner = (handler: (req: Request, res: Response, principal: GitHubAppPrincipal) => Promise<Response>): RequestHandler =>
    async (req, res) => {
      noStore(res);
      try {
        const principal = await authPrincipal(req, res);
        if (!principal) return denyOwner(res);
        return await handler(req, res, principal);
      } catch (error) {
        return errorResponse(res, error instanceof Error ? error : null);
      }
    };

  app.get(`${prefix}/status`, async (req, res) => {
    noStore(res);
    try {
      return res.json(await setup.status(await authPrincipal(req, res), readCookie(req, setupCookie)));
    } catch (error) {
      return errorResponse(res, error instanceof Error ? error : null);
    }
  });
  app.post(`${prefix}/manifest/start`, owner(async (req, res, principal) => {
    const body = organizationBody.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ code: 'GITHUB_APP_INVALID_REQUEST', error: 'Invalid GitHub App setup request.' });
    const { cookie, ...form } = await setup.startManifest(principal, body.data.organization, body.data.mode);
    appendCookie(res, principal.origin, cookie, githubAppFlowTtlSeconds, 'callback');
    appendCookie(res, principal.origin, cookie, githubAppFlowTtlSeconds, 'setup');
    return res.json(form);
  }));
  app.post(`${prefix}/oauth/start`, owner(async (req, res, principal) => {
    const body = oauthBody.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ code: 'GITHUB_APP_INVALID_REQUEST', error: 'Invalid GitHub App authorization mode.' });
    const { cookie, ...redirect } = await setup.startOAuth(principal, body.data.mode);
    appendCookie(res, principal.origin, cookie, githubAppFlowTtlSeconds, 'callback');
    appendCookie(res, principal.origin, cookie, githubAppFlowTtlSeconds, 'setup');
    return res.json(redirect);
  }));
  app.post(`${prefix}/complete`, owner(async (req, res, principal) => {
    const result = await setup.complete(principal, readCookie(req, setupCookie));
    appendCookie(res, principal.origin, '', 0, 'setup');
    return res.json(result);
  }));
  app.post(`${prefix}/disconnect`, owner(async (_req, res, principal) => res.json(await setup.disconnect(principal))));
  for (const kind of ['manifest', 'oauth'] as const) {
    app.get(`${callbackRoot}/${kind}`, (req, res) => {
      noStore(res);
      if (req.method !== 'GET') return res.status(405).send();
      try {
        const origin = readOrigin(req);
        const query = callbackQuery.safeParse(req.query);
        if (!origin || !query.success) return res.status(400).type('text/plain').send('Invalid GitHub App callback.');
        setup.stageCallback(kind, { state: query.data.state, code: query.data.code ?? null, cookie: readCookie(req, callbackCookie),
          origin, denied: query.data.error === 'access_denied' });
        appendCookie(res, origin, '', 0, 'callback');
        res.redirect(303, `${callbackRoot}/done`);
      } catch {
        return res.status(400).type('text/plain').send('GitHub App setup expired or belongs to another browser. Start again from Settings.');
      }
    });
  }
  app.get(`${callbackRoot}/done`, (_req, res) => {
    noStore(res);
    return res.type('text/plain').send('Return to OpenChamber Settings to finish GitHub App setup. You can close this page.');
  });
};
