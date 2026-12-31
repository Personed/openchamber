import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import {
  OPENCODE_CONFIG_DIR,
  getFolderConfigPaths,
  readConfigLayer,
  readConfigLayers,
} from '../opencode/config-files.js';
import { readPluginList } from '../opencode/config-v2.js';
import { isGitSpec, isPathSpec, parseNpmSpec, parsePathSpec } from '../opencode/plugin-spec.js';
import { isPluginDenialOverridden, pluginPolicyResource } from '../opencode/plugin-switches.js';
import { toJsonObject } from './contracts.js';

const execFileAsync = promisify(execFile);

export interface DiscoveredPlugin {
  key: string;
  source: JsonObject;
  entryPath: string | null;
  options: JsonObject;
  optionsBaseDir: string;
  packageName?: string | undefined;
  version?: string | undefined;
  error?: string | undefined;
}

export interface PluginDiscoveryOptions {
  configDir?: string | undefined;
  cacheDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

const PLUGIN_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);

export const pluginCacheDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), '.cache'), 'opencode');

const realOrResolved = (candidate: string): string => {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
};

export const resolvePluginEntryPath = (candidate: string): string | null => {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return null;
  }
  if (stat.isFile()) return PLUGIN_EXTENSIONS.has(path.extname(candidate)) ? candidate : null;
  if (!stat.isDirectory()) return null;
  for (const name of ['index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.mts', 'index.cts']) {
    const entry = path.join(candidate, name);
    if (fs.existsSync(entry)) return entry;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
    if (!isRecord(parsed)) return null;
    const exportsField = parsed.exports;
    const dotExport = isRecord(exportsField) ? exportsField['.'] : exportsField;
    const exported = asNonEmptyString(dotExport)
      ?? (isRecord(dotExport)
        ? asNonEmptyString(dotExport.import) ?? asNonEmptyString(dotExport.default) ?? asNonEmptyString(dotExport.require)
        : null);
    const main = exported ?? asNonEmptyString(parsed.module) ?? asNonEmptyString(parsed.main);
    if (main) {
      const entry = path.resolve(candidate, main);
      if (fs.existsSync(entry)) return entry;
    }
    if (isRecord(exportsField)) {
      for (const key of ['./server', './plugin']) {
        const target = exportsField[key];
        const file = asNonEmptyString(target)
          ?? (isRecord(target) ? asNonEmptyString(target.import) ?? asNonEmptyString(target.default) : null);
        if (file && fs.existsSync(path.resolve(candidate, file))) return path.resolve(candidate, file);
      }
    }
  } catch {
    return null;
  }
  return null;
};

const packageVersion = (packageDir: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    return isRecord(parsed) ? asNonEmptyString(parsed.version) ?? undefined : undefined;
  } catch {
    return undefined;
  }
};

const searchDirectories = (directory: string): string[] => {
  const start = path.resolve(directory);
  const home = path.resolve(os.homedir());
  const chain: string[] = [];
  let current = start;
  for (;;) {
    chain.push(current);
    if (fs.existsSync(path.join(current, '.git')) || current === home) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    if (chain.length >= 8 && !start.startsWith(`${home}${path.sep}`)) break;
  }
  return chain.reverse();
};

interface PluginCollector {
  plugins: Map<string, DiscoveredPlugin>;
  add: (plugin: DiscoveredPlugin) => void;
  disable: (spec: string, sourceDir: string) => void;
}

const createCollector = (): PluginCollector => {
  const plugins = new Map<string, DiscoveredPlugin>();
  return {
    plugins,
    add: (plugin) => {
      plugins.set(plugin.key, plugin);
    },
    disable: (spec, sourceDir) => {
      const target = spec.slice(1);
      const parsed = parseNpmSpec(target);
      const packageName = 'malformed' in parsed ? target : parsed.name;
      const asPath = isPathSpec(target)
        ? realOrResolved(parsePathSpec(target, { homedir: os.homedir(), cwd: sourceDir }).absolutePath)
        : null;
      for (const [key, plugin] of plugins) {
        const matches = key === target
          || plugin.packageName === packageName
          || (asPath !== null && plugin.entryPath !== null && realOrResolved(plugin.entryPath) === asPath)
          || (asPath !== null && key === asPath)
          || path.basename(key) === target;
        if (matches) plugins.delete(key);
      }
    },
  };
};

const addDirectoryPlugins = (
  collector: PluginCollector,
  pluginDir: string,
): void => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(pluginDir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const candidate = path.join(pluginDir, name);
    const entryPath = resolvePluginEntryPath(candidate);
    if (!entryPath) continue;
    const key = realOrResolved(entryPath);
    collector.add({
      key,
      source: { type: 'local', path: candidate },
      entryPath,
      options: {},
      optionsBaseDir: pluginDir,
    });
  }
};

const npmInstallRoots = (
  directory: string,
  configDir: string,
  cacheDir: string,
): string[] => [
  cacheDir,
  configDir,
  path.join(configDir, 'plugins'),
  ...searchDirectories(directory).reverse(),
];

interface ResolvedNpmPlugin {
  entryPath: string | null;
  packageName: string;
  version?: string | undefined;
  error?: string | undefined;
}

const resolveNpmPlugin = (
  spec: string,
  directory: string,
  configDir: string,
  cacheDir: string,
): ResolvedNpmPlugin => {
  const parsed = parseNpmSpec(spec);
  if ('malformed' in parsed) {
    return { entryPath: null, packageName: spec, error: `Malformed plugin package spec: ${spec}` };
  }
  for (const root of npmInstallRoots(directory, configDir, cacheDir)) {
    const packageDir = path.join(root, 'node_modules', ...parsed.name.split('/'));
    if (!fs.existsSync(packageDir)) continue;
    const entryPath = resolvePluginEntryPath(packageDir);
    if (!entryPath) {
      return {
        entryPath: null,
        packageName: parsed.name,
        version: packageVersion(packageDir),
        error: `Plugin package ${parsed.name} has no loadable entrypoint`,
      };
    }
    return { entryPath, packageName: parsed.name, version: packageVersion(packageDir) };
  }
  return {
    entryPath: null,
    packageName: parsed.name,
    error: `Plugin package ${parsed.name} is not installed; update it to install it into the plugin cache`,
  };
};

interface ConfigSource {
  config: JsonObject;
  filePath: string;
  scope: 'user' | 'project' | 'custom';
}

const configSources = (directory: string): ConfigSource[] => {
  const layers = readConfigLayers(directory);
  const sources: ConfigSource[] = [
    { config: toJsonObject(layers.userConfig), filePath: layers.paths.userPath, scope: 'user' },
  ];
  if (layers.paths.userOverridePath) {
    sources.push({ config: toJsonObject(layers.userOverrideConfig), filePath: layers.paths.userOverridePath, scope: 'user' });
  }
  const seen = new Set(sources.map((source) => realOrResolved(source.filePath)));
  for (const filePath of getFolderConfigPaths(directory)) {
    if (seen.has(realOrResolved(filePath))) continue;
    seen.add(realOrResolved(filePath));
    sources.push({ config: toJsonObject(readConfigLayer(filePath).config), filePath, scope: 'project' });
  }
  if (layers.paths.projectPath && !seen.has(realOrResolved(layers.paths.projectPath))) {
    sources.push({ config: toJsonObject(layers.projectConfig), filePath: layers.paths.projectPath, scope: 'project' });
  }
  if (layers.paths.customPath && !seen.has(realOrResolved(layers.paths.customPath))) {
    sources.push({ config: toJsonObject(layers.customConfig), filePath: layers.paths.customPath, scope: 'custom' });
  }
  const envContent = process.env.OPENCODE_CONFIG_CONTENT?.trim();
  if (envContent) {
    try {
      const parsed: unknown = JSON.parse(envContent);
      if (isRecord(parsed)) sources.push({ config: toJsonObject(parsed), filePath: directory, scope: 'project' });
    } catch {
      void 0;
    }
  }
  return sources;
};

const deniedPluginResources = (sources: ConfigSource[]): Set<string> => {
  const denied = new Set<string>();
  const configs = sources.map((source) => source.config);
  for (const source of sources) {
    const policies = Array.isArray(source.config.policies) ? source.config.policies : [];
    for (const statement of policies) {
      if (!isRecord(statement) || statement.effect !== 'deny' || !isString(statement.resource)) continue;
      const resource = statement.action === 'plugin.use'
        ? `plugin:${statement.resource}`
        : (statement.action === 'integration.use' && statement.resource.startsWith('plugin:')
          ? statement.resource
          : null);
      if (resource && !isPluginDenialOverridden(resource, configs)) denied.add(resource);
    }
  }
  return denied;
};

const addConfigPlugins = (
  collector: PluginCollector,
  source: ConfigSource,
  directory: string,
  configDir: string,
  cacheDir: string,
): void => {
  const sourceDir = path.dirname(source.filePath);
  for (const item of readPluginList(source.config)) {
    const spec = item.entry.package;
    const options = item.entry.options ? toJsonObject(item.entry.options) : {};
    if (spec.startsWith('-') && spec.length > 1) {
      collector.disable(spec, sourceDir);
      continue;
    }
    if (spec === '*' || spec.endsWith('.*') || spec.startsWith('opencode.')) continue;
    if (isPathSpec(spec)) {
      const absolutePath = spec.startsWith('file://')
        ? (() => { try { return fileURLToPath(spec); } catch { return spec; } })()
        : parsePathSpec(spec, { homedir: os.homedir(), cwd: sourceDir }).absolutePath;
      const entryPath = resolvePluginEntryPath(absolutePath);
      collector.add({
        key: realOrResolved(entryPath ?? absolutePath),
        source: { type: 'local', path: absolutePath },
        entryPath,
        options,
        optionsBaseDir: sourceDir,
        error: entryPath ? undefined : `Plugin entrypoint not found: ${absolutePath}`,
      });
      continue;
    }
    if (isGitSpec(spec)) {
      collector.add({
        key: spec,
        source: { type: 'package', target: spec },
        entryPath: null,
        options,
        optionsBaseDir: sourceDir,
        error: `Git plugin specs are not installed by the Pi engine: ${spec}`,
      });
      continue;
    }
    const resolved = resolveNpmPlugin(spec, directory, configDir, cacheDir);
    const sourceWire: JsonObject = { type: 'package', target: resolved.packageName };
    if (resolved.version) sourceWire.version = resolved.version;
    collector.add({
      key: resolved.packageName,
      source: sourceWire,
      entryPath: resolved.entryPath,
      options,
      optionsBaseDir: sourceDir,
      packageName: resolved.packageName,
      version: resolved.version,
      error: resolved.error,
    });
  }
};

export const discoverPlugins = (
  directory: string,
  options: PluginDiscoveryOptions = {},
): DiscoveredPlugin[] => {
  const configDir = options.configDir ?? OPENCODE_CONFIG_DIR;
  const cacheDir = options.cacheDir ?? pluginCacheDir(options.env);
  const collector = createCollector();

  for (const folder of ['plugins', 'plugin']) {
    addDirectoryPlugins(collector, path.join(configDir, folder));
  }
  const sources = configSources(directory);
  for (const source of sources.filter((candidate) => candidate.scope === 'user')) {
    addConfigPlugins(collector, source, directory, configDir, cacheDir);
  }
  for (const root of searchDirectories(directory)) {
    for (const folder of ['plugins', 'plugin']) {
      addDirectoryPlugins(collector, path.join(root, '.opencode', folder));
    }
  }
  for (const source of sources.filter((candidate) => candidate.scope !== 'user')) {
    addConfigPlugins(collector, source, directory, configDir, cacheDir);
  }

  const denied = deniedPluginResources(sources);
  return [...collector.plugins.values()].filter((plugin) => {
    const resource = pluginPolicyResource(
      plugin.packageName ?? plugin.key,
      plugin.optionsBaseDir,
    );
    return !resource || !denied.has(resource);
  });
};

export const discoverOpenCodePluginEntries = (directory: string): string[] =>
  discoverPlugins(directory).flatMap((plugin) => (plugin.entryPath ? [plugin.entryPath] : []));

const toWirePluginInfo = (plugin: DiscoveredPlugin, outdated = false): JsonObject => {
  const source: JsonObject = { ...plugin.source };
  if (outdated && source.type === 'package') source.outdated = true;
  return {
    source,
    features: { server: true },
    state: plugin.entryPath
      ? { status: 'active' }
      : { status: 'failed', error: plugin.error ?? 'Plugin entrypoint not found' },
  };
};

export const listPluginInventory = (
  directory: string,
  options: PluginDiscoveryOptions = {},
): JsonObject[] => [
  { source: { type: 'builtin' }, features: {}, state: { status: 'active' } },
  ...discoverPlugins(directory, options).map((plugin) => toWirePluginInfo(plugin)),
];

const compareVersions = (a: string, b: string): number => {
  const parts = (value: string) => value.split(/[-+]/)[0]?.split('.').map((part) => Number.parseInt(part, 10) || 0) ?? [];
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

export const checkPluginUpdates = async (
  directory: string,
  options: PluginDiscoveryOptions & { fetchImpl?: typeof fetch | undefined; target?: string | undefined } = {},
): Promise<JsonObject[]> => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const plugins = discoverPlugins(directory, options);
  const outdated = new Set<string>();
  await Promise.all(plugins.map(async (plugin) => {
    if (!plugin.packageName || !plugin.version) return;
    if (options.target && options.target !== plugin.packageName) return;
    try {
      const response = await fetchImpl(
        `https://registry.npmjs.org/${encodeURIComponent(plugin.packageName)}/latest`,
        { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } },
      );
      if (!response.ok) return;
      const body: unknown = await response.json();
      const latest = isRecord(body) ? asNonEmptyString(body.version) : null;
      if (latest && compareVersions(latest, plugin.version) > 0) outdated.add(plugin.key);
    } catch {
      void 0;
    }
  }));
  return [
    { source: { type: 'builtin' }, features: {}, state: { status: 'active' } },
    ...plugins.map((plugin) => toWirePluginInfo(plugin, outdated.has(plugin.key))),
  ];
};

export type PluginInstallRunner = (args: string[], cwd: string) => Promise<void>;

const defaultInstallRunner: PluginInstallRunner = async (args, cwd) => {
  await execFileAsync('npm', args, { cwd, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
};

export const updatePluginPackages = async (
  targets: string[],
  options: PluginDiscoveryOptions & { runner?: PluginInstallRunner | undefined } = {},
): Promise<void> => {
  const cacheDir = options.cacheDir ?? pluginCacheDir(options.env);
  const runner = options.runner ?? defaultInstallRunner;
  const specs: string[] = [];
  for (const target of targets) {
    const parsed = parseNpmSpec(target);
    if ('malformed' in parsed || isPathSpec(target) || isGitSpec(target)) {
      throw new Error(`Failed to update plugin packages: ${target}: not an npm package`);
    }
    specs.push(parsed.version ? target : `${parsed.name}@latest`);
  }
  if (specs.length === 0) return;
  fs.mkdirSync(cacheDir, { recursive: true });
  const manifestPath = path.join(cacheDir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(manifestPath, `${JSON.stringify({ name: 'opencode-plugin-cache', private: true }, null, 2)}\n`);
  }
  try {
    await runner(['install', '--prefix', cacheDir, '--no-audit', '--no-fund', ...specs], cacheDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to update plugin packages: ${targets.join(', ')}: ${message}`);
  }
};

const SECRET_REFERENCE = /^\{(env|file):([^}]+)\}$/;

export const resolvePluginOptions = (
  options: JsonObject,
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): JsonObject => {
  const resolveValue = (value: JsonValue): JsonValue => {
    if (isString(value)) {
      const match = SECRET_REFERENCE.exec(value.trim());
      if (!match) return value;
      const [, kind, name] = match;
      if (kind === 'env') {
        const resolved = name ? env[name] : undefined;
        if (resolved === undefined) throw new Error(`Plugin option references missing environment variable ${name}`);
        return resolved;
      }
      const filePath = path.isAbsolute(name ?? '') ? (name ?? '') : path.resolve(baseDir, name ?? '');
      try {
        return fs.readFileSync(filePath, 'utf8').trim();
      } catch {
        throw new Error(`Plugin option references unreadable file ${name}`);
      }
    }
    if (Array.isArray(value)) return value.map(resolveValue);
    if (isRecord(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveValue(entry ?? null)]));
    }
    return value;
  };
  const resolved = resolveValue(options);
  return isRecord(resolved) ? resolved : {};
};
