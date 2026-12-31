import os from 'node:os';
import path from 'node:path';
import {
  ModelRuntime,
  readStoredCredential,
} from '@earendil-works/pi-coding-agent';
import {
  getSupportedThinkingLevels,
  type AnyModel,
  type Api,
  type AuthInteraction,
  type Context,
  type ImageContent,
  type Model,
  type ModelsSimpleStreamOptions,
  type Provider,
  type TextContent,
} from '@earendil-works/pi-ai';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import { nextEngineId, toJsonObject } from './contracts.js';
import type { PiEventHub } from './events.js';
import { handleModelsAndAuthHttpRequest } from './models-routes.js';
import { CredentialLabels, pruneStaleConfigProviders } from './credential-labels.js';
import { extractAssistantText, isChatModel, parseJsonObjectSafe, THINKING_VARIANTS, toModelThinkingLevel } from './model-helpers.js';
import {
  buildCustomProvider,
  disabledProviderIDs,
  enabledProviderIDs,
  fetchConsoleUsageLimits,
  mergedConfigFor,
  smallModelRef,
  type CustomProviderMeta,
  type ModelRef,
} from './config-parity.js';
import {
  OPENCODE_FREE_API_KEY,
  createOpenCodeFreeTierProvider,
  hasExplicitOpenCodeAuth,
  isFreeOpenCodeModel,
} from './opencode-provider.js';
import { createSubQProviderConfig, SUBQ_PROVIDER_ID } from './subq-provider.js';

export interface PiModelsAndAuthOptions {
  agentDir?: string | undefined;
  defaultDirectory: string;
  events: PiEventHub;
}

export interface OAuthAttemptState {
  attemptID: string;
  integrationID: string;
  methodID: string;
  status: 'pending' | 'awaiting_input' | 'completed' | 'failed' | 'cancelled';
  url?: string;
  instructions?: string;
  codePrompt?: string;
  error?: string;
  controller: AbortController;
  resolveInput?: (value: string) => void;
  rejectInput?: (error: Error) => void;
  promise: Promise<void>;
}

export type ConfigProviderMeta = CustomProviderMeta;

export class PiModelsAndAuthRuntime {
  readonly agentDir: string;
  readonly authPath: string;
  readonly modelsPath: string;
  readonly modelsStorePath: string;
  readonly defaultDirectory: string;
  readonly modelRuntime: ModelRuntime;
  private readonly events: PiEventHub;
  private readonly runtimeApiKeys = new Map<string, string>();
  private readonly oauthAttempts = new Map<string, OAuthAttemptState>();
  private readonly configProviderMeta = new Map<string, CustomProviderMeta>();
  private disabledProviders = new Set<string>();
  private enabledProviders = new Set<string>();
  private configuredSmallModel: ModelRef | null = null;
  private usageLimitsCache: { at: number; data: JsonObject | null } | null = null;
  private readonly credentialLabels: CredentialLabels;
  private readonly configProviderIdsByDirectory = new Map<string, Set<string>>();
  private configuredDefaultModel: { providerID: string; id: string } | null = null;

  private constructor(
    agentDir: string,
    defaultDirectory: string,
    events: PiEventHub,
    modelRuntime: ModelRuntime,
  ) {
    this.agentDir = agentDir;
    this.authPath = path.join(agentDir, 'auth.json');
    this.modelsPath = path.join(agentDir, 'models.json');
    this.modelsStorePath = path.join(agentDir, 'models-cache.json');
    this.defaultDirectory = defaultDirectory;
    this.events = events;
    this.modelRuntime = modelRuntime;
    this.credentialLabels = new CredentialLabels(agentDir);
  }

  credentialLabel(providerID: string, fallback: string): string {
    return this.credentialLabels.label(providerID, fallback);
  }

  async setCredentialLabel(providerID: string, label: string, directory: string): Promise<boolean> {
    const known = (await this.listWireCredentials()).some((c) => c.integrationID === providerID)
      || this.runtimeApiKeys.has(providerID);
    if (!known) return false;
    this.credentialLabels.set(providerID, label);
    this.events.emit('credential.updated', { integrationID: providerID, credentialID: `cred_${providerID}` }, { directory });
    this.events.emit('integration.updated', {}, { directory });
    return true;
  }

  async hasCredential(providerID: string): Promise<boolean> {
    return (await this.listWireCredentials()).some((c) => c.integrationID === providerID)
      || this.runtimeApiKeys.has(providerID);
  }

  static async create(options: PiModelsAndAuthOptions): Promise<PiModelsAndAuthRuntime> {
    const agentDir = options.agentDir
      ? path.resolve(options.agentDir)
      : path.join(os.homedir(), '.pi', 'agent');
    const authPath = path.join(agentDir, 'auth.json');
    const modelsPath = path.join(agentDir, 'models.json');
    const modelsStorePath = path.join(agentDir, 'models-cache.json');
    const modelRuntime = await ModelRuntime.create({
      authPath,
      modelsPath,
      modelsStorePath,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(createOpenCodeFreeTierProvider());
    modelRuntime.registerProvider(SUBQ_PROVIDER_ID, createSubQProviderConfig());
    const instance = new PiModelsAndAuthRuntime(
      agentDir,
      options.defaultDirectory,
      options.events,
      modelRuntime,
    );
    await instance.syncConfigProviders(options.defaultDirectory);
    await modelRuntime.refresh({ allowNetwork: false });
    void instance.refreshCatalog(options.defaultDirectory).catch(() => {});
    return instance;
  }

  async syncConfigProviders(directory?: string): Promise<void> {
    const targetDir = directory ?? this.defaultDirectory;
    const mergedProviders: Record<string, JsonObject> = {};
    this.configuredDefaultModel = null;
    this.configuredSmallModel = null;
    const mergedConfig = mergedConfigFor(targetDir);
    this.disabledProviders = disabledProviderIDs(mergedConfig);
    this.enabledProviders = enabledProviderIDs(mergedConfig);
    this.configuredSmallModel = smallModelRef(mergedConfig);

    const collectProviders = (configObj: JsonObject): void => {
      const modelStr = asNonEmptyString(configObj.model);
      if (modelStr) {
        const slash = modelStr.indexOf('/');
        if (slash > 0 && slash < modelStr.length - 1) {
          this.configuredDefaultModel = {
            providerID: modelStr.slice(0, slash),
            id: modelStr.slice(slash + 1),
          };
        }
      }
      for (const sectionKey of ['provider', 'providers'] as const) {
        const section = configObj[sectionKey];
        if (!isRecord(section)) continue;
        for (const [providerId, rawConfig] of Object.entries(section)) {
          if (!isRecord(rawConfig)) continue;
          const existing = mergedProviders[providerId];
          mergedProviders[providerId] = existing
            ? toJsonObject({ ...existing, ...rawConfig })
            : toJsonObject(rawConfig);
        }
      }
    };

    try {
      const layers = readConfigLayers(targetDir);
      if (isRecord(layers.mergedConfig)) {
        collectProviders(toJsonObject(layers.mergedConfig));
      }
    } catch {
      void 0;
    }

    const envConfigContent = process.env.OPENCODE_CONFIG_CONTENT?.trim();
    if (envConfigContent) {
      try {
        const parsedEnv = JSON.parse(envConfigContent);
        if (isRecord(parsedEnv)) {
          collectProviders(toJsonObject(parsedEnv));
        }
      } catch {
        void 0;
      }
    }

    pruneStaleConfigProviders({
      idsByDirectory: this.configProviderIdsByDirectory,
      directory: targetDir,
      currentIDs: Object.keys(mergedProviders),
      unregister: (providerID) => {
        if (providerID === SUBQ_PROVIDER_ID) {
          this.modelRuntime.registerProvider(SUBQ_PROVIDER_ID, createSubQProviderConfig());
          return;
        }
        this.modelRuntime.unregisterProvider(providerID);
      },
      forget: (providerID) => this.configProviderMeta.delete(providerID),
    });

    for (const [providerId, rawConfig] of Object.entries(mergedProviders)) {
      if (providerId === 'opencode') {
        const opts = isRecord(rawConfig.options)
          ? rawConfig.options
          : (isRecord(rawConfig.settings) ? rawConfig.settings : null);
        const apiKey = asNonEmptyString(opts?.apiKey ?? rawConfig.apiKey);
        if (apiKey && apiKey !== OPENCODE_FREE_API_KEY) {
          await this.modelRuntime.setRuntimeApiKey('opencode', apiKey);
          this.runtimeApiKeys.set('opencode', apiKey);
        }
        continue;
      }
      if (!this.isProviderEnabled(providerId)) {
        this.modelRuntime.unregisterProvider(providerId);
        this.configProviderMeta.delete(providerId);
        continue;
      }
      const built = buildCustomProvider(providerId, rawConfig);
      if (!built) continue;
      if (providerId === SUBQ_PROVIDER_ID && !built.input.models?.length) {
        const builtin = createSubQProviderConfig();
        if (builtin.models) built.input.models = builtin.models;
        if (!built.input.baseUrl && builtin.baseUrl) built.input.baseUrl = builtin.baseUrl;
      }
      try {
        this.modelRuntime.registerProvider(providerId, built.input);
        this.configProviderMeta.set(providerId, built.meta);
      } catch (error) {
        console.warn(`[pi-engine] Failed to register custom provider ${providerId}:`, error);
      }
    }
  }

  isProviderEnabled(providerID: string): boolean {
    if (this.disabledProviders.has(providerID)) return false;
    return this.enabledProviders.size === 0 || this.enabledProviders.has(providerID);
  }

  async refreshCatalog(
    directory: string,
    options: { force?: boolean; providers?: string[] } = {},
  ): Promise<{ providers: number; models: number; errors: Record<string, string> }> {
    const offline = process.env.PI_OFFLINE === '1' || process.env.OPENCHAMBER_OFFLINE === '1';
    const refreshOptions: Parameters<typeof this.modelRuntime.refresh>[0] = {
      allowNetwork: !offline,
      force: options.force ?? false,
    };
    if (options.providers) refreshOptions.providers = options.providers;
    const result = await this.modelRuntime.refresh(refreshOptions);
    const errors: Record<string, string> = {};
    for (const [providerID, error] of result.errors) {
      errors[providerID] = error instanceof Error ? error.message : String(error);
    }
    this.emitCatalogUpdated(directory);
    return {
      providers: this.modelRuntime.getProviders().length,
      models: this.modelRuntime.getAllModels().length,
      errors,
    };
  }

  async usageLimits(): Promise<JsonObject | null> {
    if (this.usageLimitsCache && Date.now() - this.usageLimitsCache.at < 60_000) {
      return this.usageLimitsCache.data;
    }
    const stored = readStoredCredential('opencode', this.authPath);
    const credential = this.runtimeApiKeys.get('opencode')
      ?? (stored?.type === 'api_key' ? stored.key : undefined)
      ?? (stored?.type === 'oauth' ? stored.access : undefined)
      ?? process.env.OPENCODE_API_KEY?.trim();
    const data = credential && credential !== OPENCODE_FREE_API_KEY
      ? await fetchConsoleUsageLimits(credential)
      : null;
    this.usageLimitsCache = { at: Date.now(), data };
    return data;
  }

  async hasExplicitOpenCodeKey(): Promise<boolean> {
    const runtimeKey = this.runtimeApiKeys.get('opencode');
    if (runtimeKey && runtimeKey !== OPENCODE_FREE_API_KEY) return true;
    const stored = readStoredCredential('opencode', this.authPath);
    return hasExplicitOpenCodeAuth(stored);
  }

  async getConfiguredProviderSet(): Promise<Set<string>> {
    const configured = new Set<string>();
    const available = await this.modelRuntime.getAvailable();
    for (const model of available) {
      configured.add(model.provider);
    }
    for (const provider of this.modelRuntime.getProviders()) {
      if (this.modelRuntime.hasConfiguredAuth(provider.id) || this.runtimeApiKeys.has(provider.id)) {
        configured.add(provider.id);
      }
    }
    configured.add('opencode');
    for (const providerID of [...configured]) {
      if (!this.isProviderEnabled(providerID)) configured.delete(providerID);
    }
    return configured;
  }

  toWireProvider(provider: Provider, configured: Set<string>): JsonObject {
    const isConfigured = configured.has(provider.id);
    const meta = this.configProviderMeta.get(provider.id);
    const wire: JsonObject = {
      id: provider.id,
      canonical: provider.id,
      integrationID: provider.id,
      name: provider.name || provider.id,
      activation: isConfigured ? 'enabled' : 'auto',
      package: meta?.package ?? '@earendil-works/pi-ai',
    };
    if (meta?.settings) wire.settings = meta.settings;
    if (meta?.headers) wire.headers = meta.headers;
    return wire;
  }

  toWireModel(
    model: AnyModel,
    configured: Set<string>,
    explicitOpenCode: boolean,
  ): JsonObject {
    const wireType = model.type === 'image'
      ? 'image'
      : (model.type === 'classifier' ? 'decision' : 'chat');
    const variants: JsonObject[] = [];
    let defaultVariant: string | undefined;
    if (isChatModel(model)) {
      for (const level of getSupportedThinkingLevels(model)) {
        if (THINKING_VARIANTS.has(level)) {
          variants.push({ id: level });
        }
      }
      if (variants.length > 0) {
        const medium = variants.find((v) => v.id === 'medium');
        const firstId = medium?.id ?? variants[0]?.id;
        if (isString(firstId)) defaultVariant = firstId;
      }
    }

    const meta = this.configProviderMeta.get(model.provider);
    const configuredVariants = meta?.variantsByModel.get(model.id);
    if (configuredVariants) {
      variants.length = 0;
      for (const variantID of configuredVariants) variants.push({ id: variantID });
      defaultVariant = configuredVariants[0];
    }
    const enabled = this.isProviderEnabled(model.provider)
      && !(meta?.disabledModels.has(model.id) ?? false)
      && (model.provider === 'opencode'
        ? (explicitOpenCode || isFreeOpenCodeModel(model))
        : configured.has(model.provider));

    const limit: JsonObject = isChatModel(model)
      ? { context: model.contextWindow, output: model.maxTokens }
      : (model.type === 'classifier'
          ? { context: model.contextWindow, output: 1024 }
          : { context: 16_000, output: 4096 });

    const wireModel: JsonObject = {
      id: model.id,
      modelID: model.id,
      providerID: model.provider,
      canonical: model.provider,
      type: wireType,
      name: model.name || model.id,
      capabilities: {
        tools: isChatModel(model),
        input: [...model.input],
        output: model.type === 'image' ? [...model.output] : ['text'],
      },
      variants,
      time: { released: meta?.releaseByModel.get(model.id) ?? 0 },
      cost: [
        {
          input: model.cost.input,
          output: model.cost.output,
          cache: {
            read: model.cost.cacheRead,
            write: model.cost.cacheWrite,
          },
        },
      ],
      status: 'active',
      enabled,
      limit,
    };

    if (defaultVariant) {
      wireModel.experimental = { defaultVariant };
    }
    const family = meta?.familyByModel.get(model.id);
    if (family) wireModel.family = family;
    if (model.provider === 'opencode' && isFreeOpenCodeModel(model) && !explicitOpenCode) {
      wireModel.settings = { apiKey: OPENCODE_FREE_API_KEY };
    }
    return wireModel;
  }

  async toWireIntegration(provider: Provider): Promise<JsonObject> {
    const methods: JsonObject[] = [];
    if (provider.auth.apiKey) {
      methods.push({
        id: 'api',
        type: 'key',
        label: provider.auth.apiKey.name || 'API Key',
      });
    }
    if (provider.auth.oauth) {
      methods.push({
        id: 'oauth',
        type: 'oauth',
        label: provider.auth.oauth.loginLabel || provider.auth.oauth.name || 'OAuth',
      });
    }
    if (methods.length === 0) {
      methods.push({
        id: 'api',
        type: 'key',
        label: 'API Key',
      });
    }

    const connections: JsonObject[] = [];
    const stored = readStoredCredential(provider.id, this.authPath);
    if (stored) {
      connections.push({
        type: 'credential',
        id: `cred_${provider.id}`,
        label: this.credentialLabel(provider.id, stored.type === 'oauth'
          ? (provider.auth.oauth?.signedInLabel ?? 'OAuth')
          : 'API Key'),
        method: stored.type === 'oauth' ? 'oauth' : 'key',
      });
    } else if (this.runtimeApiKeys.has(provider.id)) {
      connections.push({
        type: 'credential',
        id: `cred_${provider.id}`,
        label: this.credentialLabel(provider.id, 'API Key'),
        method: 'key',
      });
    } else {
      const authStatus = this.modelRuntime.getProviderAuthStatus(provider.id);
      if (authStatus.configured && authStatus.label) {
        connections.push({
          type: 'env',
          name: authStatus.label,
        });
      }
    }

    return {
      id: provider.id,
      name: provider.name || provider.id,
      methods,
      connections,
    };
  }

  async listWireCredentials(): Promise<JsonObject[]> {
    const items = await this.modelRuntime.listCredentials();
    const out: JsonObject[] = [];
    for (const item of items) {
      const stored = readStoredCredential(item.providerId, this.authPath);
      if (item.type === 'oauth') {
        out.push({
          id: `cred_${item.providerId}`,
          integrationID: item.providerId,
          label: this.credentialLabel(item.providerId, 'OAuth'),
          active: true,
          value: {
            type: 'oauth',
            methodID: 'oauth',
            refresh: '',
            access: '',
            expires: stored && stored.type === 'oauth' ? stored.expires : 0,
          },
        });
      } else {
        out.push({
          id: `cred_${item.providerId}`,
          integrationID: item.providerId,
          label: this.credentialLabel(item.providerId, 'API Key'),
          active: true,
          value: {
            type: 'key',
            key: '***',
          },
        });
      }
    }
    return out;
  }

  resolvePiModel(providerID: string, modelID: string): Model<Api> | null {
    const direct = this.modelRuntime.getModel(providerID, modelID);
    if (direct) return direct;
    return this.modelRuntime.getModels().find(
      (model) => model.id === modelID && (!providerID || model.provider === providerID),
    ) ?? null;
  }

  async pickDefaultModel(
    hasExplicitOpenCode: boolean,
    configuredProviders: Set<string>,
  ): Promise<AnyModel | null> {
    const all = this.modelRuntime.getModels().filter((model) => this.isProviderEnabled(model.provider));
    if (this.configuredDefaultModel) {
      const configured = all.find(
        (model) =>
          model.provider === this.configuredDefaultModel?.providerID
          && model.id === this.configuredDefaultModel?.id,
      );
      if (configured) return configured;
    }

    const preferredOpenCode = all.find(
      (model) => model.provider === 'opencode' && model.id === 'big-pickle',
    );
    if (preferredOpenCode) return preferredOpenCode;

    const configuredNonOpenCode = all.find(
      (model) => model.provider !== 'opencode' && configuredProviders.has(model.provider),
    );
    if (configuredNonOpenCode) return configuredNonOpenCode;

    if (hasExplicitOpenCode) {
      const paidOrAnyOpenCode = all.find((model) => model.provider === 'opencode');
      if (paidOrAnyOpenCode) return paidOrAnyOpenCode;
    }

    const freeOpenCode = all.find(
      (model) => model.provider === 'opencode' && isFreeOpenCodeModel(model),
    );
    return freeOpenCode ?? all[0] ?? null;
  }

  async resolveDefaultPiModel(): Promise<Model<Api> | null> {
    const configured = await this.getConfiguredProviderSet();
    const explicitOpenCode = await this.hasExplicitOpenCodeKey();
    const candidate = await this.pickDefaultModel(explicitOpenCode, configured);
    if (candidate && isChatModel(candidate)) return candidate;
    return this.modelRuntime.getModels()[0] ?? null;
  }

  async generateText(input: {
    prompt: string;
    system?: string;
    maxTokens?: number;
    model?: { providerID: string; id: string; variant?: string } | null;
  }): Promise<{ text: string }> {
    const piModel = input.model
      ? this.resolvePiModel(input.model.providerID, input.model.id)
      : ((this.configuredSmallModel
          ? this.resolvePiModel(this.configuredSmallModel.providerID, this.configuredSmallModel.id)
          : null) ?? await this.resolveDefaultPiModel());
    if (!piModel) {
      throw Object.assign(new Error('No model available for text generation'), { statusCode: 404 });
    }
    const context: Context = {
      messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
    };
    if (input.system !== undefined) context.systemPrompt = input.system;
    const streamOpts: ModelsSimpleStreamOptions = {};
    const thinking = toModelThinkingLevel(input.model?.variant);
    if (thinking !== undefined) streamOpts.reasoning = thinking;
    if (input.maxTokens !== undefined) streamOpts.maxTokens = input.maxTokens;
    const response = await this.modelRuntime.completeSimple(piModel, context, streamOpts);
    if (response.stopReason === 'error') {
      throw Object.assign(new Error(response.errorMessage || 'Text generation failed'), { statusCode: 502 });
    }
    return { text: extractAssistantText(response.content) };
  }

  async generateDecisions(input: {
    model: { providerID: string; id: string; variant?: string };
    input: ReadonlyArray<JsonObject>;
    questions: ReadonlyArray<JsonObject>;
  }): Promise<JsonObject> {
    const piModel = this.resolvePiModel(input.model.providerID, input.model.id);
    if (!piModel) {
      throw Object.assign(new Error('Requested decision model not found'), { statusCode: 404 });
    }

    const userContent: Array<TextContent | ImageContent> = [];
    for (const part of input.input) {
      if (part.type === 'text' && isString(part.text)) {
        userContent.push({ type: 'text', text: part.text });
      } else if (part.type === 'json' && part.value !== undefined) {
        userContent.push({ type: 'text', text: JSON.stringify(part.value) });
      } else if (part.type === 'file' && isString(part.data) && isString(part.mime)) {
        if (part.mime.startsWith('image/')) {
          userContent.push({ type: 'image', data: part.data, mimeType: part.mime });
        } else {
          userContent.push({ type: 'text', text: `[Attachment ${asNonEmptyString(part.name) ?? part.mime}]` });
        }
      }
    }

    const questionSpec = JSON.stringify(input.questions, null, 2);
    const systemPrompt = [
      'Answer each decision question strictly as JSON: {"answers": [...]} matching the OpenCode decision answer contract.',
      'For predicate: {"type":"predicate","name":"...","probability":0..1}.',
      'For choice: {"type":"choice","name":"...","choice":<value>,"probabilities":[{"value":<value>,"probability":0..1}],"confidence":0..1}.',
      'For score: {"type":"score","name":"...","score":<number>,"probabilities":[{"value":<number>,"label":"...","probability":0..1}],"confidence":0..1}.',
      `Questions:\n${questionSpec}`,
    ].join('\n');

    const streamOpts: ModelsSimpleStreamOptions = {};
    const thinking = toModelThinkingLevel(input.model.variant);
    if (thinking !== undefined) streamOpts.reasoning = thinking;

    const response = await this.modelRuntime.completeSimple(
      piModel,
      {
        systemPrompt,
        messages: [{ role: 'user', content: userContent, timestamp: Date.now() }],
      },
      streamOpts,
    );

    const rawText = extractAssistantText(response.content);
    const parsed = parseJsonObjectSafe(rawText);
    const answers = parsed && Array.isArray(parsed.answers)
      ? parsed.answers
      : input.questions.map((q) => ({
          type: 'error',
          name: isString(q.name) ? q.name : 'unknown',
          reason: 'parse_failed',
          message: rawText.slice(0, 200),
        }));

    return {
      answers,
      cost: response.usage.cost.total,
      tokens: {
        input: response.usage.input,
        output: response.usage.output,
      },
    };
  }

  private emitCatalogUpdated(directory: string): void {
    this.events.emit('provider.updated', {}, { directory });
    this.events.emit('model.updated', {}, { directory });
  }

  async setProviderApiKey(providerID: string, apiKey: string, directory: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw Object.assign(new Error('API key cannot be empty'), { statusCode: 400 });
    }
    const provider = this.modelRuntime.getProvider(providerID);
    if (provider?.auth.apiKey?.login) {
      await this.modelRuntime.login(providerID, 'api_key', {
        prompt: async () => trimmed,
        notify: () => {},
      });
    } else {
      await this.modelRuntime.setRuntimeApiKey(providerID, trimmed);
    }
    this.runtimeApiKeys.set(providerID, trimmed);
    await this.modelRuntime.refresh({ allowNetwork: false, providers: [providerID] });
    this.events.emit(
      'credential.updated',
      { integrationID: providerID, credentialID: `cred_${providerID}` },
      { directory },
    );
    this.events.emit('integration.updated', {}, { directory });
    this.emitCatalogUpdated(directory);
  }

  async removeProviderCredential(providerID: string, directory: string): Promise<void> {
    await this.modelRuntime.logout(providerID);
    await this.modelRuntime.removeRuntimeApiKey(providerID).catch(() => {});
    this.runtimeApiKeys.delete(providerID);
    await this.modelRuntime.refresh({ allowNetwork: false, providers: [providerID] });
    this.events.emit(
      'credential.switched',
      { integrationID: providerID, credentialID: null },
      { directory },
    );
    this.events.emit('integration.updated', {}, { directory });
    this.emitCatalogUpdated(directory);
  }

  startOAuthAttempt(integrationID: string, methodID: string, directory: string): OAuthAttemptState {
    const attemptID = nextEngineId('oauth');
    const controller = new AbortController();
    const state: OAuthAttemptState = {
      attemptID,
      integrationID,
      methodID,
      status: 'pending',
      controller,
      promise: Promise.resolve(),
    };

    const interaction: AuthInteraction = {
      signal: controller.signal,
      notify: (event) => {
        if (event.type === 'auth_url') {
          state.url = event.url;
          if (event.instructions) state.instructions = event.instructions;
        } else if (event.type === 'device_code') {
          state.url = event.verificationUriComplete ?? event.verificationUri;
          state.instructions = `Enter code ${event.userCode} at ${event.verificationUri}`;
        } else if (event.type === 'info' || event.type === 'progress') {
          state.instructions = event.message;
        }
      },
      prompt: (prompt) => {
        state.status = 'awaiting_input';
        state.codePrompt = prompt.message;
        return new Promise<string>((resolve, reject) => {
          state.resolveInput = resolve;
          state.rejectInput = reject;
        });
      },
    };

    state.promise = this.modelRuntime
      .login(integrationID, 'oauth', interaction, { agentName: 'OpenChamber' })
      .then(async () => {
        state.status = 'completed';
        await this.modelRuntime.refresh({ allowNetwork: false, providers: [integrationID] });
        this.events.emit(
          'credential.updated',
          { integrationID, credentialID: `cred_${integrationID}` },
          { directory },
        );
        this.events.emit('integration.updated', {}, { directory });
        this.emitCatalogUpdated(directory);
      })
      .catch((error: Error) => {
        if (state.status !== 'cancelled') {
          state.status = 'failed';
          state.error = error.message;
        }
      });

    this.oauthAttempts.set(attemptID, state);
    return state;
  }

  getOAuthAttempt(attemptID: string): OAuthAttemptState | undefined {
    return this.oauthAttempts.get(attemptID);
  }

  cancelOAuthAttempt(attemptID: string): void {
    const attempt = this.oauthAttempts.get(attemptID);
    if (!attempt) return;
    attempt.status = 'cancelled';
    attempt.controller.abort();
    attempt.rejectInput?.(new Error('OAuth cancelled'));
  }

  handleRequest(req: Request, res: Response, pathname: string): Promise<boolean> {
    return handleModelsAndAuthHttpRequest(this, req, res, pathname);
  }

  async dispose(): Promise<void> {
    for (const attempt of this.oauthAttempts.values()) {
      attempt.controller.abort();
    }
    this.oauthAttempts.clear();
    await this.modelRuntime.dispose();
  }
}
