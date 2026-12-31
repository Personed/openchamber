import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { PiEventHub } from './events.js';
import { PiModelsAndAuthRuntime } from './models-and-auth.js';
import { buildCustomProvider } from './config-parity.js';
import { createSubQProviderConfig, SUBQ_BASE_URL, SUBQ_PROVIDER_ID } from './subq-provider.js';
import { isRecord } from '../shared/object-guards.js';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.SUBQ_API_KEY;
});

describe('SubQ provider', () => {
  test('config points at the SubQ API with Savant models and a restricted effort map', () => {
    const config = createSubQProviderConfig();
    expect(config.baseUrl).toBe(SUBQ_BASE_URL);
    expect(config.api).toBe('openai-completions');
    const ids = (config.models ?? []).map((model) => model.id);
    expect(ids).toEqual(['subq-savant-1.5', 'subq-savant-1.4', 'subq-savant-latest']);
    for (const model of config.models ?? []) {
      expect('thinkingLevelMap' in model ? model.thinkingLevelMap : undefined).toEqual({
        off: null,
        minimal: 'low',
        low: 'low',
        medium: 'high',
        high: 'high',
        xhigh: 'max',
        max: 'max',
      });
    }
  });

  test('is listed for key entry and its models enable once a key is saved', async () => {
    const workDir = makeTempDir('oc-subq-work-');
    const agentDir = makeTempDir('oc-subq-agent-');
    const runtime = await PiModelsAndAuthRuntime.create({
      agentDir,
      defaultDirectory: workDir,
      events: new PiEventHub(),
    });
    try {
      const provider = runtime.modelRuntime.getProviders()
        .find((entry) => entry.id === SUBQ_PROVIDER_ID);
      expect(provider?.name).toBe('SubQ');
      if (!provider) throw new Error('SubQ provider not registered');

      const integration = await runtime.toWireIntegration(provider);
      const methods = Array.isArray(integration.methods) ? integration.methods : [];
      expect(methods.some((method) => isRecord(method) && method.type === 'key')).toBe(true);

      const models = runtime.modelRuntime.getModels()
        .filter((model) => model.provider === SUBQ_PROVIDER_ID);
      expect(models.map((model) => model.id)).toContain('subq-savant-1.5');
      for (const model of models) {
        if (model.type !== undefined && model.type !== 'chat') continue;
        expect(getSupportedThinkingLevels(model)).not.toContain('off');
      }

      const before = await runtime.getConfiguredProviderSet();
      expect(before.has(SUBQ_PROVIDER_ID)).toBe(false);

      await runtime.setProviderApiKey(SUBQ_PROVIDER_ID, 'sk-test-subq', workDir);
      const after = await runtime.getConfiguredProviderSet();
      expect(after.has(SUBQ_PROVIDER_ID)).toBe(true);
      const available = await runtime.modelRuntime.getAvailable();
      expect(available.some((model) => model.provider === SUBQ_PROVIDER_ID)).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  test('a user subq entry without models keeps the built-in Savant models', async () => {
    const workDir = makeTempDir('oc-subq-config-work-');
    const agentDir = makeTempDir('oc-subq-config-agent-');
    fs.writeFileSync(path.join(workDir, 'opencode.json'), JSON.stringify({
      providers: {
        subq: {
          name: 'SubQ',
          package: '@ai-sdk/openai-compatible',
          settings: { baseURL: SUBQ_BASE_URL },
        },
      },
    }));
    const runtime = await PiModelsAndAuthRuntime.create({
      agentDir,
      defaultDirectory: workDir,
      events: new PiEventHub(),
    });
    try {
      const ids = runtime.modelRuntime.getModels()
        .filter((model) => model.provider === SUBQ_PROVIDER_ID)
        .map((model) => model.id);
      expect(ids).toContain('subq-savant-1.5');
    } finally {
      await runtime.dispose();
    }
  });

  test('custom provider config forwards thinkingLevelMap and compat', () => {
    const built = buildCustomProvider('subq', {
      name: 'SubQ',
      package: '@ai-sdk/openai-compatible',
      settings: { baseURL: SUBQ_BASE_URL },
      models: {
        'subq-savant-1.5': {
          name: 'SubQ Savant 1.5',
          thinkingLevelMap: { off: null, medium: 'high', max: 'max' },
          compat: { maxTokensField: 'max_tokens' },
        },
      },
    });
    const model = built?.input.models?.[0];
    expect(model && 'thinkingLevelMap' in model ? model.thinkingLevelMap : undefined)
      .toEqual({ off: null, medium: 'high', max: 'max' });
    expect(model && 'compat' in model ? model.compat : undefined)
      .toEqual({ maxTokensField: 'max_tokens' });
  });
});
