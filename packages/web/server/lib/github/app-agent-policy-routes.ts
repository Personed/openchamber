import { z } from 'zod';
import type { Application, RequestHandler } from '../shared/http-contracts.js';
import { createGithubAppAgentPolicy, githubAppAgentEnableSchema, githubAppAgentRevokeSchema, githubAppAgentPolicyFailure } from './app-agent-policy.js';

const prefix = '/api/source-control/github/app/autonomy';
const noStore: RequestHandler = (_req,res,next) => { res.set('Cache-Control','no-store'); next(); };
const querySchema = z.strictObject({ directory:z.string().optional() });

export const registerGithubAppAgentPolicyRoutes = (app: Application, policy: ReturnType<typeof createGithubAppAgentPolicy>, requireOwner: RequestHandler) => {
  app.get(prefix,noStore,requireOwner,async (req,res) => {
    const input = querySchema.safeParse(req.query);
    if (!input.success) return res.status(400).json({ code:'GITHUB_APP_AUTONOMY_INVALID_REQUEST', error:'Invalid GitHub App managed autonomy request.' });
    try { return res.json(input.data.directory === undefined ? { policies:await policy.list() } : { policy:await policy.get(input.data.directory) }); }
    catch (cause) { const failure=githubAppAgentPolicyFailure(cause); return res.status(failure.status).json({ code:failure.code,error:failure.message }); }
  });
  app.post(prefix+'/enable',noStore,requireOwner,async (req,res) => {
    const input = githubAppAgentEnableSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ code:'GITHUB_APP_AUTONOMY_INVALID_REQUEST', error:'Invalid GitHub App managed autonomy request.' });
    try { return res.json({ policy:await policy.enable(input.data) }); }
    catch (cause) { const failure=githubAppAgentPolicyFailure(cause); return res.status(failure.status).json({ code:failure.code,error:failure.message }); }
  });
  app.post(prefix+'/revoke',noStore,requireOwner,async (req,res) => {
    const input = githubAppAgentRevokeSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ code:'GITHUB_APP_AUTONOMY_INVALID_REQUEST', error:'Invalid GitHub App managed autonomy request.' });
    try { return res.json({ policy:await policy.revoke(input.data) }); }
    catch (cause) { const failure=githubAppAgentPolicyFailure(cause); return res.status(failure.status).json({ code:failure.code,error:failure.message }); }
  });
};
