import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { toJsonObject } from './contracts.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export type WebFetchFormat = 'markdown' | 'text' | 'html';

const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 200_000;

const webfetchParameters = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'HTTP or HTTPS URL to fetch' },
    format: {
      type: 'string',
      enum: ['markdown', 'text', 'html'],
      description: 'Return format for HTML pages (default: markdown)',
    },
    timeout: { type: 'number', description: 'Timeout in seconds (default: 30, max: 120)' },
  },
  required: ['url'],
};

const NAMED_ENTITIES = new Map<string, string>(Object.entries({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}));

const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES.get(entity.toLowerCase()) ?? match;
  });

const stripTags = (value: string): string => value.replace(/<[^>]*>/g, '');

const resolveUrl = (href: string, baseUrl: string): string => {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
};

const attrValue = (attrs: string, name: string): string | null => {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value ? decodeEntities(value) : null;
};

export const convertHtml = (html: string, baseUrl: string, format: 'markdown' | 'text'): string => {
  const markdown = format === 'markdown';
  const preBlocks: string[] = [];
  let out = html.replace(/<!--[\s\S]*?-->/g, '');

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(out);
  const title = titleMatch ? decodeEntities(stripTags(titleMatch[1] ?? '')).trim() : '';

  out = out
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '');

  out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
    const code = decodeEntities(stripTags(inner)).replace(/\n$/, '');
    const token = `\u0000PRE${preBlocks.length}\u0000`;
    preBlocks.push(markdown ? `\`\`\`\n${code}\n\`\`\`` : code);
    return `\n\n${token}\n\n`;
  });

  out = out.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level: string, inner: string) => {
    const text = decodeEntities(stripTags(inner)).trim();
    if (!text) return '\n\n';
    return markdown ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : `\n\n${text}\n\n`;
  });

  out = out.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attrs: string, inner: string) => {
    const text = decodeEntities(stripTags(inner)).trim();
    const href = attrValue(attrs, 'href');
    if (!markdown || !href || href.startsWith('#') || href.startsWith('javascript:')) return text;
    const resolved = resolveUrl(href, baseUrl);
    return text && text !== resolved ? `[${text}](${resolved})` : resolved;
  });

  out = out.replace(/<img\b([^>]*)\/?>/gi, (_match, attrs: string) => {
    if (!markdown) return '';
    const src = attrValue(attrs, 'src');
    if (!src) return '';
    return `![${attrValue(attrs, 'alt') ?? ''}](${resolveUrl(src, baseUrl)})`;
  });

  if (markdown) {
    out = out
      .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
      .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_match, inner: string) => `\`${decodeEntities(stripTags(inner))}\``)
      .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');
  } else {
    out = out.replace(/<hr\b[^>]*\/?>/gi, '\n\n');
  }

  out = out
    .replace(/<li\b[^>]*>/gi, markdown ? '\n- ' : '\n• ')
    .replace(/<\/li>/gi, '')
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|footer|main|nav|aside|table|ul|ol|blockquote|figure|figcaption|tr)>/gi, '\n\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  out = decodeEntities(out)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (let i = 0; i < preBlocks.length; i += 1) {
    out = out.replace(`\u0000PRE${i}\u0000`, preBlocks[i] ?? '');
  }

  if (title && !out.toLowerCase().startsWith(title.toLowerCase())) {
    out = markdown ? `# ${title}\n\n${out}` : `${title}\n\n${out}`;
  }
  return out.trim();
};

const isHtmlResponse = (contentType: string, body: string): boolean => {
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) return true;
  const head = body.slice(0, 512).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
};

const isTextualContentType = (contentType: string): boolean => {
  if (!contentType) return true;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mime.startsWith('text/')
    || mime === 'application/json'
    || mime === 'application/xml'
    || mime === 'application/javascript'
    || mime === 'application/xhtml+xml'
    || mime.endsWith('+json')
    || mime.endsWith('+xml');
};

const readBodyCapped = async (
  response: Response,
  contentType: string,
): Promise<{ text: string; truncated: boolean }> => {
  const charset = /charset=([^;\s]+)/i.exec(contentType)?.[1]?.replace(/["']/g, '');
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  if (!response.body) {
    const text = await response.text();
    return { text, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: string[] = [];
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > MAX_RESPONSE_BYTES) {
      const allowed = value.byteLength - (received - MAX_RESPONSE_BYTES);
      if (allowed > 0) chunks.push(decoder.decode(value.subarray(0, allowed), { stream: true }));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return { text: chunks.join(''), truncated };
};

export interface WebFetchResult {
  output: string;
  details: {
    url: string;
    status: number;
    contentType: string;
    format: WebFetchFormat;
    truncated: boolean;
  };
}

export const runWebFetch = async (
  params: JsonObject,
  options: { signal?: AbortSignal | undefined; fetchImpl?: typeof fetch | undefined } = {},
): Promise<WebFetchResult> => {
  const rawUrl = asNonEmptyString(params.url);
  if (!rawUrl) throw new Error('webfetch requires a url');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`webfetch received an invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`webfetch only supports http and https URLs: ${rawUrl}`);
  }

  const rawFormat = isString(params.format) ? params.format : 'markdown';
  if (rawFormat !== 'markdown' && rawFormat !== 'text' && rawFormat !== 'html') {
    throw new Error(`webfetch format must be markdown, text, or html: ${rawFormat}`);
  }
  const format: WebFetchFormat = rawFormat;

  const rawTimeout = isNumber(params.timeout) && Number.isFinite(params.timeout)
    ? params.timeout
    : DEFAULT_TIMEOUT_SECONDS;
  const timeoutSeconds = Math.min(Math.max(rawTimeout, 1), MAX_TIMEOUT_SECONDS);

  const fetchImpl = options.fetchImpl ?? fetch;
  const accept = format === 'markdown'
    ? 'text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5'
    : format === 'html'
      ? 'text/html, application/xhtml+xml;q=0.9, */*;q=0.5'
      : 'text/plain, text/html;q=0.9, */*;q=0.5';

  const doFetch = (userAgent: string): Promise<Response> => {
    const timeoutSignal = AbortSignal.timeout(timeoutSeconds * 1000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    return fetchImpl(url.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal,
      headers: { Accept: accept, 'User-Agent': userAgent },
    });
  };

  let response = await doFetch('openchamber-webfetch/1.0');
  if (response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    response = await doFetch(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    );
  }

  const finalUrl = response.url || url.toString();
  const contentType = response.headers.get('content-type') ?? '';

  if (!response.ok) {
    const { text } = await readBodyCapped(response, contentType).catch(() => ({ text: '', truncated: false }));
    const snippet = decodeEntities(stripTags(text)).replace(/\s+/g, ' ').trim().slice(0, 500);
    throw new Error(
      `webfetch failed: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} for ${finalUrl}${snippet ? `: ${snippet}` : ''}`,
    );
  }

  if (!isTextualContentType(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`webfetch does not support content type ${contentType} for ${finalUrl}`);
  }

  const { text: body, truncated: bodyTruncated } = await readBodyCapped(response, contentType);
  let output = format !== 'html' && isHtmlResponse(contentType, body)
    ? convertHtml(body, finalUrl, format)
    : body;

  let truncated = bodyTruncated;
  if (output.length > MAX_OUTPUT_CHARS) {
    output = output.slice(0, MAX_OUTPUT_CHARS);
    truncated = true;
  }
  if (truncated) {
    output = `${output}\n\n[webfetch output truncated]`;
  }

  return {
    output,
    details: { url: finalUrl, status: response.status, contentType, format, truncated },
  };
};

export const createWebFetchToolDefinition = (fetchImpl?: typeof fetch): CustomToolEntry => ({
  name: 'webfetch',
  label: 'Fetch URL',
  description:
    'Fetch a URL and return its content as markdown (default), plain text, or raw HTML. Use for reading web pages and documentation.',
  /* SAFETY: Type.Object produces a TypeBox schema compatible with CustomToolEntry parameters. */
  parameters: webfetchParameters as never,
  execute: async (_toolCallId, params, signal) => {
    const result = await runWebFetch(isRecord(params) ? toJsonObject(params) : {}, { signal, fetchImpl });
    return {
      content: [{ type: 'text', text: result.output }],
      details: result.details,
    };
  },
});
