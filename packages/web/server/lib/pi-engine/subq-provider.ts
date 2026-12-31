import type { ProviderConfig } from '@earendil-works/pi-coding-agent';

export const SUBQ_PROVIDER_ID = 'subq';
export const SUBQ_BASE_URL = 'https://api.subq.ai/v1';

const SUBQ_THINKING_LEVEL_MAP = {
  off: null,
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'max',
  max: 'max',
} as const;

const subqModel = (id: string, name: string) => ({
  id,
  name,
  api: 'openai-completions' as const,
  reasoning: true,
  thinkingLevelMap: { ...SUBQ_THINKING_LEVEL_MAP },
  input: ['text' as const, 'image' as const],
  contextWindow: 4_194_304,
  maxTokens: 128_000,
  cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
});

export const createSubQProviderConfig = (): ProviderConfig => ({
  name: 'SubQ',
  baseUrl: SUBQ_BASE_URL,
  api: 'openai-completions',
  apiKey: '$SUBQ_API_KEY',
  models: [
    subqModel('subq-savant-1.5', 'SubQ Savant 1.5'),
    subqModel('subq-savant-1.4', 'SubQ Savant 1.4'),
    subqModel('subq-savant-latest', 'SubQ Savant Latest'),
  ],
});
