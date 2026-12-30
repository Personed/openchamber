import { opencodeProvider } from '@earendil-works/pi-ai/providers/opencode';
import type { AnyModel, Api, Credential, Model, Provider } from '@earendil-works/pi-ai';

export const OPENCODE_FREE_API_KEY = 'public';

export const isFreeOpenCodeModel = (model: Pick<AnyModel, 'provider' | 'cost'>): boolean =>
  model.provider === 'opencode' && model.cost.input === 0 && model.cost.output === 0;

export const hasExplicitOpenCodeAuth = (
  credential: Credential | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  if (env.OPENCODE_API_KEY && env.OPENCODE_API_KEY.trim().length > 0) return true;
  if (!credential) return false;
  if (credential.type === 'oauth') return Boolean(credential.access);
  return Boolean(credential.key && credential.key.trim().length > 0 && credential.key !== OPENCODE_FREE_API_KEY);
};

export const createOpenCodeFreeTierProvider = (): Provider => {
  const base = opencodeProvider();
  const baseApiKey = base.auth.apiKey;

  const isFreeOnly = (models: readonly Model<Api>[], credential: Credential | undefined) => {
    if (hasExplicitOpenCodeAuth(credential)) return models;
    return models.filter((model) => model.cost.input === 0 && model.cost.output === 0);
  };

  const nextAuth = { ...base.auth };
  if (baseApiKey) {
    nextAuth.apiKey = {
      ...baseApiKey,
      resolve: async (params) => {
        const resolved = await baseApiKey.resolve(params);
        if (resolved) return resolved;
        const envKey = await params.ctx.env('OPENCODE_API_KEY');
        if (envKey && envKey.trim().length > 0) {
          return { auth: { apiKey: envKey.trim() }, source: 'OPENCODE_API_KEY' };
        }
        return { auth: { apiKey: OPENCODE_FREE_API_KEY }, source: 'opencode-free-tier' };
      },
    };
  }

  return {
    ...base,
    auth: nextAuth,
    filterModels: (models, credential) => isFreeOnly(models, credential),
    filterAllModels: (models, credential) => {
      if (hasExplicitOpenCodeAuth(credential)) return models;
      return models.filter((model) => model.type !== 'image' && model.type !== 'classifier' && model.cost.input === 0 && model.cost.output === 0);
    },
  };
};
