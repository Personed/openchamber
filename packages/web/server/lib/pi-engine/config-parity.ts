import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import { discoverProviderModels } from '../opencode/model-discovery.js';
import { parseConsoleBudget } from '../quota/providers/opencode-zen.js';
import { toJsonObject } from './contracts.js';
import { normalizeCustomProviderApi } from './model-helpers.js';

const execFileAsync = promisify(execFile);

export const mergedConfigFor = (directory: string): JsonObject => {
  let merged: JsonObject = {};
  try {
    merged = toJsonObject(readConfigLayers(directory).mergedConfig);
  } catch {
    merged = {};
  }
  const envRaw = process.env.OPENCODE_CONFIG_CONTENT?.trim();
  if (envRaw) {
    try {
      const parsed: unknown = JSON.parse(envRaw);
      if (isRecord(parsed)) merged = { ...merged, ...toJsonObject(parsed) };
    } catch {
      void 0;
    }
  }
  return merged;
};

const expandHome = (value: string): string => (
  value === '~' ? os.homedir() : (value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value)
);

export interface ReferenceInfo {
  name: string;
  path: string;
  description?: string;
  hidden?: boolean;
  source: JsonObject;
}

export const listReferences = (directory: string, agentDir: string): ReferenceInfo[] => {
  const config = mergedConfigFor(directory);
  const section = isRecord(config.references)
    ? config.references
    : (isRecord(config.reference) ? config.reference : null);
  if (!section) return [];
  const out: ReferenceInfo[] = [];
  for (const [name, raw] of Object.entries(section)) {
    if (isString(raw) && raw.trim()) {
      const resolved = path.resolve(directory, expandHome(raw.trim()));
      out.push({ name, path: resolved, source: { type: 'local', path: resolved } });
      continue;
    }
    if (!isRecord(raw)) continue;
    const description = asNonEmptyString(raw.description) ?? undefined;
    const hidden = isBoolean(raw.hidden) ? raw.hidden : undefined;
    const repository = asNonEmptyString(raw.repository);
    if (repository) {
      const source: JsonObject = { type: 'git', repository };
      const branch = asNonEmptyString(raw.branch);
      if (branch) source.branch = branch;
      if (description) source.description = description;
      if (hidden !== undefined) source.hidden = hidden;
      const info: ReferenceInfo = {
        name,
        path: path.join(agentDir, 'references', name),
        source,
      };
      if (description) info.description = description;
      if (hidden !== undefined) info.hidden = hidden;
      out.push(info);
      continue;
    }
    const localPath = asNonEmptyString(raw.path);
    if (localPath) {
      const resolved = path.resolve(directory, expandHome(localPath));
      const source: JsonObject = { type: 'local', path: resolved };
      if (description) source.description = description;
      if (hidden !== undefined) source.hidden = hidden;
      const info: ReferenceInfo = { name, path: resolved, source };
      if (description) info.description = description;
      if (hidden !== undefined) info.hidden = hidden;
      out.push(info);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

export const referencesSystemPrompt = (directory: string, agentDir: string): string | null => {
  const visible = listReferences(directory, agentDir).filter((ref) => !ref.hidden);
  if (visible.length === 0) return null;
  const lines = visible.map((ref) => (
    `- @${ref.name}: ${ref.path}${ref.description ? ` — ${ref.description}` : ''}`
  ));
  return [
    'Configured references (read-only context directories the user can mention as @name):',
    ...lines,
  ].join('\n');
};

export const sessionSystemInstructions = (
  instructions: Map<string, string> | undefined,
  directory: string,
  agentDir: string,
): string | null => {
  const values = instructions ? Array.from(instructions.values()).map((v) => v.trim()).filter(Boolean) : [];
  const references = referencesSystemPrompt(directory, agentDir);
  if (references) values.push(references);
  return values.length > 0 ? values.join('\n\n') : null;
};

export const materializeGitReferences = async (directory: string, agentDir: string): Promise<void> => {
  for (const ref of listReferences(directory, agentDir)) {
    if (ref.source.type !== 'git' || fs.existsSync(path.join(ref.path, '.git'))) continue;
    const repository = asNonEmptyString(ref.source.repository);
    if (!repository) continue;
    const branch = asNonEmptyString(ref.source.branch);
    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push('--', repository, ref.path);
    try {
      fs.mkdirSync(path.dirname(ref.path), { recursive: true });
      await execFileAsync('git', args, { timeout: 120_000 });
    } catch (error) {
      console.warn(`[pi-engine] Failed to clone reference ${ref.name}:`, error instanceof Error ? error.message : String(error));
    }
  }
};

const stringList = <Value>(value: Value): string[] => (
  Array.isArray(value) ? value.filter((entry): entry is string => isString(entry) && entry.length > 0) : []
);

export const disabledProviderIDs = (config: JsonObject): Set<string> => {
  const disabled = new Set(stringList(config.disabled_providers));
  for (const sectionKey of ['provider', 'providers'] as const) {
    const section = config[sectionKey];
    if (!isRecord(section)) continue;
    for (const [id, raw] of Object.entries(section)) {
      if (isRecord(raw) && raw.disabled === true) disabled.add(id);
    }
  }
  return disabled;
};

export const enabledProviderIDs = (config: JsonObject): Set<string> => (
  new Set(stringList(config.enabled_providers))
);

export const isProviderEnabled = (config: JsonObject, providerID: string): boolean => {
  if (disabledProviderIDs(config).has(providerID)) return false;
  const enabled = enabledProviderIDs(config);
  return enabled.size === 0 || enabled.has(providerID);
};

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export const parseConfigModelRef = <Raw>(raw: Raw): ModelRef | null => {
  if (isString(raw)) {
    const slash = raw.indexOf('/');
    if (slash <= 0 || slash >= raw.length - 1) return null;
    return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) };
  }
  if (isRecord(raw)) {
    const providerID = asNonEmptyString(raw.providerID);
    const id = asNonEmptyString(raw.id ?? raw.model ?? raw.modelID);
    if (!providerID || !id) return null;
    const variant = asNonEmptyString(raw.variant);
    return variant ? { providerID, id, variant } : { providerID, id };
  }
  return null;
};

export const smallModelRef = (config: JsonObject): ModelRef | null => {
  const direct = parseConfigModelRef(config.small_model ?? config.smallModel);
  if (direct) return direct;
  const agents = isRecord(config.agents) ? config.agents : (isRecord(config.agent) ? config.agent : null);
  const title = agents && isRecord(agents.title) ? agents.title : null;
  return title ? parseConfigModelRef(title.model) : null;
};

export type ShareMode = 'manual' | 'auto' | 'disabled';

export const shareMode = (config: JsonObject): ShareMode => (
  config.share === 'auto' || config.share === 'disabled' ? config.share : 'manual'
);

export const autoShareEnabled = (directory: string): boolean => shareMode(mergedConfigFor(directory)) === 'auto';

export interface FormatterEntry {
  name: string;
  command: string[];
  environment: Record<string, string>;
  extensions: string[];
}

export const resolveFormatters = (config: JsonObject): FormatterEntry[] => {
  if (config.formatter === false) return [];
  if (!isRecord(config.formatter)) return [];
  const out: FormatterEntry[] = [];
  for (const [name, raw] of Object.entries(config.formatter)) {
    if (!isRecord(raw) || raw.disabled === true) continue;
    const command = stringList(raw.command);
    if (command.length === 0) continue;
    const environment: Record<string, string> = {};
    if (isRecord(raw.environment)) {
      for (const [key, value] of Object.entries(raw.environment)) {
        if (isString(value)) environment[key] = value;
      }
    }
    out.push({
      name,
      command,
      environment,
      extensions: stringList(raw.extensions).map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)),
    });
  }
  return out;
};

export const runFormattersForFile = async (directory: string, filePath: string): Promise<string[]> => {
  const config = mergedConfigFor(directory);
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(directory, filePath);
  const ext = path.extname(absolute).toLowerCase();
  const ran: string[] = [];
  for (const formatter of resolveFormatters(config)) {
    if (formatter.extensions.length > 0 && !formatter.extensions.includes(ext)) continue;
    const args = formatter.command.slice(1).map((arg) => arg.replaceAll('$FILE', absolute));
    if (!formatter.command.some((arg) => arg.includes('$FILE'))) args.push(absolute);
    try {
      await execFileAsync(formatter.command[0] ?? '', args, {
        cwd: directory,
        timeout: 30_000,
        env: { ...process.env, ...formatter.environment },
      });
      ran.push(formatter.name);
    } catch (error) {
      console.warn(`[pi-engine] Formatter ${formatter.name} failed for ${absolute}:`, error instanceof Error ? error.message : String(error));
    }
  }
  return ran;
};

export interface CustomProviderMeta {
  package?: string;
  settings?: JsonObject;
  headers?: JsonObject;
  variantsByModel: Map<string, string[]>;
  releaseByModel: Map<string, number>;
  familyByModel: Map<string, string>;
  disabledModels: Set<string>;
}

const resolveEnvReference = (value: string): string => {
  const match = value.match(/^\{env:([^}]+)\}$/);
  return match ? (process.env[match[1] ?? ''] ?? '') : value;
};

type StringRecord = Record<string, string>;

const stringRecord = <Value>(value: Value): StringRecord => {
  const out = new Map<string, string>();
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (isString(entry)) out.set(key, resolveEnvReference(entry));
    }
  }
  return Object.fromEntries(out);
};

interface ModelCost { input: number; output: number; cacheRead: number; cacheWrite: number }

const modelCost = <Raw>(raw: Raw): ModelCost => {
  const first = Array.isArray(raw) ? raw.find(isRecord) : (isRecord(raw) ? raw : null);
  if (!first) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const cache = isRecord(first.cache) ? first.cache : {};
  return {
    input: isNumber(first.input) ? first.input : 0,
    output: isNumber(first.output) ? first.output : 0,
    cacheRead: isNumber(cache.read) ? cache.read : 0,
    cacheWrite: isNumber(cache.write) ? cache.write : 0,
  };
};

type CustomModelConfig = NonNullable<ProviderConfig['models']>[number];

const buildCustomModel = (
  modelKey: string,
  rawModel: JsonObject,
  api: NonNullable<ProviderConfig['api']>,
  meta: CustomProviderMeta,
): CustomModelConfig | null => {
  const modelId = asNonEmptyString(rawModel.modelID) ?? modelKey;
  if (rawModel.disabled === true) {
    meta.disabledModels.add(modelId);
    return null;
  }
  const limit = isRecord(rawModel.limit) ? rawModel.limit : {};
  const modalities = isRecord(rawModel.modalities) ? rawModel.modalities : {};
  const capabilities = isRecord(rawModel.capabilities) ? rawModel.capabilities : {};
  const inputList = Array.isArray(modalities.input) ? modalities.input : capabilities.input;
  const input = Array.isArray(inputList) && inputList.includes('image')
    ? ['text' as const, 'image' as const]
    : ['text' as const];
  const reasoningRaw = rawModel.reasoning;
  const reasoning = isBoolean(reasoningRaw)
    ? reasoningRaw
    : (isRecord(capabilities.reasoning) ? capabilities.reasoning.supported !== false : true);
  if (Array.isArray(rawModel.variants)) {
    const variantIDs = rawModel.variants
      .map((variant) => (isRecord(variant) ? asNonEmptyString(variant.id) : asNonEmptyString(variant)))
      .filter((id): id is string => Boolean(id));
    if (variantIDs.length > 0) meta.variantsByModel.set(modelId, variantIDs);
  }
  const releaseDate = asNonEmptyString(rawModel.releaseDate ?? rawModel.release_date);
  if (releaseDate) {
    const released = Date.parse(releaseDate);
    if (Number.isFinite(released)) meta.releaseByModel.set(modelId, released);
  }
  const family = asNonEmptyString(rawModel.family);
  if (family) meta.familyByModel.set(modelId, family);
  const model: Extract<CustomModelConfig, { reasoning: boolean }> = {
    id: modelId,
    name: asNonEmptyString(rawModel.name) ?? modelId,
    api,
    reasoning,
    input,
    contextWindow: isNumber(limit.context) ? limit.context : 128_000,
    maxTokens: isNumber(limit.output) ? limit.output : 16_384,
    cost: modelCost(rawModel.cost),
  };
  const headers = stringRecord(rawModel.headers);
  if (Object.keys(headers).length > 0) model.headers = headers;
  if (isRecord(rawModel.thinkingLevelMap)) {
    const map: Record<string, string | null> = {};
    for (const [level, value] of Object.entries(rawModel.thinkingLevelMap)) {
      if (value === null || isString(value)) map[level] = value;
    }
    if (Object.keys(map).length > 0) {
      /* SAFETY: entries are filtered to string|null above; level keys come from user config. */
      model.thinkingLevelMap = map as Extract<CustomModelConfig, { reasoning: boolean }>['thinkingLevelMap'];
    }
  }
  if (isRecord(rawModel.compat)) {
    /* SAFETY: compat is a plain options record forwarded to the Pi runtime. */
    model.compat = rawModel.compat as Extract<CustomModelConfig, { reasoning: boolean }>['compat'];
  }
  return model;
};

export const buildCustomProvider = (
  providerId: string,
  rawConfig: JsonObject,
): { input: ProviderConfig; meta: CustomProviderMeta } | null => {
  const opts = isRecord(rawConfig.options)
    ? rawConfig.options
    : (isRecord(rawConfig.settings) ? rawConfig.settings : {});
  const baseUrl = asNonEmptyString(opts.baseURL ?? opts.baseUrl ?? rawConfig.api ?? rawConfig.baseUrl);
  let apiKey = asNonEmptyString(opts.apiKey ?? rawConfig.apiKey);
  if (apiKey) apiKey = resolveEnvReference(apiKey) || null;
  if (!apiKey) {
    for (const envName of stringList(rawConfig.env)) {
      const value = process.env[envName]?.trim();
      if (value) {
        apiKey = value;
        break;
      }
    }
  }
  const npmPkg = asNonEmptyString(rawConfig.npm ?? rawConfig.package) ?? undefined;
  const api = normalizeCustomProviderApi(npmPkg);
  const meta: CustomProviderMeta = {
    variantsByModel: new Map(),
    releaseByModel: new Map(),
    familyByModel: new Map(),
    disabledModels: new Set(),
  };
  if (npmPkg) meta.package = npmPkg;
  if (Object.keys(opts).length > 0) meta.settings = toJsonObject(opts);

  const customModels: CustomModelConfig[] = [];
  if (isRecord(rawConfig.models)) {
    for (const [modelKey, rawModel] of Object.entries(rawConfig.models)) {
      if (!isRecord(rawModel)) continue;
      const built = buildCustomModel(modelKey, rawModel, api, meta);
      if (built) customModels.push(built);
    }
  }

  const discovery = isRecord(rawConfig.discovery) ? rawConfig.discovery : null;
  if (!baseUrl && customModels.length === 0) return null;

  const headers = { ...stringRecord(rawConfig.headers), ...stringRecord(opts.headers) };
  if (Object.keys(headers).length > 0) meta.headers = toJsonObject(headers);

  const input: ProviderConfig = {
    name: asNonEmptyString(rawConfig.name) ?? providerId,
    api,
  };
  if (baseUrl) input.baseUrl = baseUrl;
  if (apiKey) input.apiKey = apiKey;
  if (customModels.length > 0) input.models = customModels;
  if (Object.keys(headers).length > 0) input.headers = headers;

  if (discovery && baseUrl) {
    const discoveryPath = asNonEmptyString(discovery.path) ?? undefined;
    input.refreshModels = async (context) => {
      if (!context.allowNetwork) return customModels;
      interface DiscoveryRequest {
        baseURL: string;
        metadataProviderID: string;
        enrich: boolean;
        modelsPath?: string;
        apiKey?: string;
        headers?: StringRecord;
      }
      const discoveryRequest: DiscoveryRequest = {
        baseURL: baseUrl,
        metadataProviderID: providerId,
        enrich: false,
      };
      if (discoveryPath) discoveryRequest.modelsPath = discoveryPath;
      if (apiKey) discoveryRequest.apiKey = apiKey;
      if (Object.keys(headers).length > 0) discoveryRequest.headers = headers;
      const result = await discoverProviderModels(discoveryRequest);
      const configuredIDs = new Set(customModels.map((model) => model.id));
      const discovered: CustomModelConfig[] = result.models
        .filter((model) => !configuredIDs.has(model.id) && !meta.disabledModels.has(model.id))
        .map((model) => ({
          id: model.id,
          name: model.name || model.id,
          api,
          reasoning: true,
          input: model.capabilities?.input?.includes('image')
            ? ['text' as const, 'image' as const]
            : ['text' as const],
          contextWindow: model.limit?.context ?? 128_000,
          maxTokens: model.limit?.output ?? 16_384,
          cost: {
            input: model.cost?.input ?? 0,
            output: model.cost?.output ?? 0,
            cacheRead: model.cost?.cache?.read ?? 0,
            cacheWrite: model.cost?.cache?.write ?? 0,
          },
        }));
      return [...customModels, ...discovered];
    };
  }

  return { input, meta };
};

export const fetchConsoleUsageLimits = async (credential: string): Promise<JsonObject | null> => {
  try {
    const response = await fetch('https://opencode.ai/console/api/budgets/service-accounts/status', {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential}`,
        'x-opencode-session': 'openchamber-pi-usage',
        'User-Agent': 'OpenChamber Pi engine',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const budgets = parseConsoleBudget(await response.json().catch(() => null))
      .filter((budget) => budget.limit !== null)
      .map((budget) => ({
        id: budget.serviceAccountId,
        limit: budget.limit ?? 0,
        spent: budget.spent,
        scope: 'combined',
        per: 'set',
        coverage: 'all',
        models: [],
        vendors: [],
        picked: false,
        shared: false,
        resetsAt: budget.resetAt ?? 0,
      }));
    if (budgets.length === 0) return null;
    return {
      workspace: { id: budgets[0]?.id ?? 'opencode-console', usageURL: 'https://opencode.ai/console' },
      budgets,
    };
  } catch {
    return null;
  }
};

export const formatterTargetFiles = (toolName: string, input: JsonObject): string[] => {
  if (toolName === 'edit' || toolName === 'write') {
    const file = asNonEmptyString(input.path) ?? asNonEmptyString(input.filePath);
    return file ? [file] : [];
  }
  if (toolName === 'patch') {
    const patchText = asNonEmptyString(input.patchText) ?? asNonEmptyString(input.patch) ?? '';
    const files: string[] = [];
    for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) {
      const file = match[1]?.trim();
      if (file) files.push(file);
    }
    for (const match of patchText.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
      const file = match[1]?.trim();
      if (file && file !== '/dev/null' && !files.includes(file)) files.push(file);
    }
    return files;
  }
  return [];
};
