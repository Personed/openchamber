import { readStoredCredential } from '@earendil-works/pi-coding-agent';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import { toJsonObject } from './contracts.js';
import { resolvePluginOptions } from './plugin-discovery.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export interface WebSearchResult {
  url: string;
  title?: string | undefined;
  content?: string | undefined;
  time: { published?: number | undefined };
}

export interface WebSearchOutcome {
  providerID: string;
  results: WebSearchResult[];
}

interface WebSearchProviderSpec {
  id: string;
  name: string;
  envNames: string[];
  search: (query: string, apiKey: string, fetchImpl: typeof fetch, signal?: AbortSignal | undefined) => Promise<WebSearchResult[]>;
}

const MAX_RESULTS = 8;
const SEARCH_TIMEOUT_MS = 30_000;

const publishedMs = (value: JsonValue | undefined): number | undefined => {
  if (isNumber(value) && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (isString(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const toResult = (
  url: JsonValue | undefined,
  title: JsonValue | undefined,
  content: JsonValue | undefined,
  published: JsonValue | undefined,
): WebSearchResult | null => {
  const href = asNonEmptyString(url);
  if (!href || !/^https?:\/\//.test(href)) return null;
  const result: WebSearchResult = { url: href, time: {} };
  const cleanTitle = asNonEmptyString(title);
  if (cleanTitle) result.title = cleanTitle.replace(/\s+/g, ' ').trim();
  const cleanContent = asNonEmptyString(content);
  if (cleanContent) result.content = cleanContent.trim().slice(0, 2000);
  const publishedAt = publishedMs(published);
  if (publishedAt !== undefined) result.time.published = publishedAt;
  return result;
};

const collect = (items: JsonValue | undefined, map: (item: JsonObject) => WebSearchResult | null): WebSearchResult[] =>
  (Array.isArray(items) ? items : [])
    .flatMap((item) => (isRecord(item) ? [map(toJsonObject(item))] : []))
    .filter((result): result is WebSearchResult => result !== null)
    .slice(0, MAX_RESULTS);

const requestJson = async (
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, 'signal'> & { signal?: AbortSignal | undefined },
  providerID: string,
): Promise<JsonObject> => {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetchImpl(url, { ...init, signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`websearch provider ${providerID} failed: HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  return isRecord(body) ? toJsonObject(body) : {};
};

const PROVIDERS: WebSearchProviderSpec[] = [
  {
    id: 'exa',
    name: 'Exa',
    envNames: ['EXA_API_KEY'],
    search: async (query, apiKey, fetchImpl, signal) => {
      const body = await requestJson(fetchImpl, 'https://api.exa.ai/search', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ query, numResults: MAX_RESULTS, contents: { text: { maxCharacters: 2000 } } }),
      }, 'exa');
      return collect(body.results, (item) => toResult(item.url, item.title, item.text, item.publishedDate));
    },
  },
  {
    id: 'brave',
    name: 'Brave Search',
    envNames: ['BRAVE_API_KEY'],
    search: async (query, apiKey, fetchImpl, signal) => {
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}`;
      const body = await requestJson(fetchImpl, url, {
        method: 'GET',
        signal,
        headers: { accept: 'application/json', 'x-subscription-token': apiKey },
      }, 'brave');
      const web = isRecord(body.web) ? body.web : {};
      return collect(web.results, (item) => toResult(item.url, item.title, item.description, item.page_age ?? item.age));
    },
  },
  {
    id: 'tavily',
    name: 'Tavily',
    envNames: ['TAVILY_API_KEY'],
    search: async (query, apiKey, fetchImpl, signal) => {
      const body = await requestJson(fetchImpl, 'https://api.tavily.com/search', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, max_results: MAX_RESULTS }),
      }, 'tavily');
      return collect(body.results, (item) => toResult(item.url, item.title, item.content, item.published_date));
    },
  },
  {
    id: 'serper',
    name: 'Serper',
    envNames: ['SERPER_API_KEY'],
    search: async (query, apiKey, fetchImpl, signal) => {
      const body = await requestJson(fetchImpl, 'https://google.serper.dev/search', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ q: query, num: MAX_RESULTS }),
      }, 'serper');
      return collect(body.organic, (item) => toResult(item.link, item.title, item.snippet, item.date));
    },
  },
  {
    id: 'firecrawl',
    name: 'Firecrawl',
    envNames: ['FIRECRAWL_API_KEY'],
    search: async (query, apiKey, fetchImpl, signal) => {
      const body = await requestJson(fetchImpl, 'https://api.firecrawl.dev/v2/search', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, limit: MAX_RESULTS }),
      }, 'firecrawl');
      const data = isRecord(body.data) ? body.data : {};
      return collect(data.web ?? body.data, (item) => toResult(item.url, item.title, item.description ?? item.markdown, undefined));
    },
  },
];

export interface WebSearchOptions {
  directory: string;
  authPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const configWebSearchSelection = (directory: string): false | string | null => {
  try {
    const merged = readConfigLayers(directory).mergedConfig;
    const value = isRecord(merged) ? merged.websearch : undefined;
    if (value === false) return false;
    if (isRecord(value)) return asNonEmptyString(value.provider);
    return asNonEmptyString(value);
  } catch {
    return null;
  }
};

const configProviderApiKey = (directory: string, providerID: string, env: NodeJS.ProcessEnv): string | null => {
  try {
    const merged = readConfigLayers(directory).mergedConfig;
    if (!isRecord(merged)) return null;
    for (const sectionKey of ['providers', 'provider'] as const) {
      const section = merged[sectionKey];
      if (!isRecord(section) || !isRecord(section[providerID])) continue;
      const entry = section[providerID];
      const settings = isRecord(entry.settings) ? entry.settings : (isRecord(entry.options) ? entry.options : {});
      const raw = asNonEmptyString(settings.apiKey ?? entry.apiKey);
      if (!raw) continue;
      const resolved = resolvePluginOptions({ apiKey: raw }, directory, env).apiKey;
      if (isString(resolved) && resolved) return resolved;
    }
  } catch {
    return null;
  }
  return null;
};

const apiKeyFor = (spec: WebSearchProviderSpec, options: WebSearchOptions): string | null => {
  const env = options.env ?? process.env;
  for (const name of spec.envNames) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  if (options.authPath) {
    try {
      const stored = readStoredCredential(spec.id, options.authPath);
      if (stored && stored.type === 'api_key' && isString(stored.key) && stored.key) return stored.key;
    } catch {
      void 0;
    }
  }
  return configProviderApiKey(options.directory, spec.id, env);
};

export const listWebSearchProviders = (options: WebSearchOptions): Array<{ id: string; name: string }> => {
  if (configWebSearchSelection(options.directory) === false) return [];
  return PROVIDERS
    .filter((spec) => apiKeyFor(spec, options) !== null)
    .map((spec) => ({ id: spec.id, name: spec.name }));
};

export const runWebSearch = async (
  query: string,
  options: WebSearchOptions & { providerID?: string | undefined; signal?: AbortSignal | undefined },
): Promise<WebSearchOutcome> => {
  const cleanQuery = query.trim();
  if (!cleanQuery) throw new Error('websearch requires a query');
  const selection = configWebSearchSelection(options.directory);
  if (selection === false) throw new Error('websearch is disabled in the OpenCode config');
  const available = PROVIDERS
    .map((spec) => ({ spec, apiKey: apiKeyFor(spec, options) }))
    .filter((entry): entry is { spec: WebSearchProviderSpec; apiKey: string } => entry.apiKey !== null);
  if (available.length === 0) {
    throw new Error(
      'websearch has no provider key configured; set one of '
      + `${PROVIDERS.flatMap((spec) => spec.envNames).join(', ')} or connect a search provider`,
    );
  }
  const wanted = options.providerID ?? (selection && selection !== 'random' ? selection : undefined);
  const chosen = wanted
    ? available.find((entry) => entry.spec.id === wanted)
    : (selection === 'random'
      ? available[Math.floor(Math.random() * available.length)]
      : available[0]);
  if (!chosen) {
    throw new Error(`websearch provider ${wanted} is not available; configured: ${available.map((entry) => entry.spec.id).join(', ')}`);
  }
  const results = await chosen.spec.search(cleanQuery, chosen.apiKey, options.fetchImpl ?? fetch, options.signal);
  return { providerID: chosen.spec.id, results };
};

export const formatWebSearchResults = (outcome: WebSearchOutcome, query: string): string => {
  if (outcome.results.length === 0) return `No search results found. Please try a different query: ${query}`;
  return outcome.results.map((result) => {
    const lines = [`## [${result.title ?? result.url}](${result.url})`];
    if (result.time.published !== undefined) {
      lines.push(`Published: ${new Date(result.time.published).toISOString().slice(0, 10)}`);
    }
    if (result.content) lines.push(result.content);
    return lines.join('\n');
  }).join('\n\n');
};

const websearchParameters = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Search query' },
    providerID: { type: 'string', description: 'Optional search provider id (exa, brave, tavily, serper, firecrawl)' },
  },
  required: ['query'],
};

export const createWebSearchToolDefinition = (options: WebSearchOptions): CustomToolEntry => ({
  name: 'websearch',
  label: 'Web Search',
  description: 'Search the web and return titled results with snippets and URLs. Use for current information, then webfetch a result to read it.',
  /* SAFETY: plain JSON schema, as Pi tool parameters require. */
  parameters: websearchParameters as never,
  execute: async (_toolCallId, params, signal) => {
    const input = isRecord(params) ? toJsonObject(params) : {};
    const query = asNonEmptyString(input.query) ?? '';
    const outcome = await runWebSearch(query, {
      ...options,
      providerID: asNonEmptyString(input.providerID) ?? undefined,
      signal,
    });
    return {
      content: [{ type: 'text', text: formatWebSearchResults(outcome, query) }],
      details: { provider: outcome.providerID, results: outcome.results.length },
    };
  },
});
