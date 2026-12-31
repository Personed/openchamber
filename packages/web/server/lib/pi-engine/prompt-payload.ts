import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { AGENT_DIR, SKILL_DIR } from '../opencode/config-files.js';
import { toJsonObject } from './contracts.js';
import { listReferences, mergedConfigFor } from './config-parity.js';
import { collectMarkdownFiles, stripFrontmatterBlock } from './markdown-resources.js';

export interface PromptPayloadResult {
  promptText: string;
  images: ImageContent[];
  userPayload: JsonObject;
}

export interface PromptPayloadOptions {
  directory?: string | undefined;
  agentDir?: string | undefined;
  extraSkillDirs?: ReadonlyArray<string> | undefined;
}

const MAX_INLINE_TEXT = 200_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-sh',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'text/csv',
]);

const TEXT_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.csv', '.tsv',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sh', '.bash', '.zsh',
  '.html', '.htm', '.css', '.scss', '.xml', '.svg', '.sql', '.env', '.ini',
  '.cfg', '.conf', '.log', '.diff', '.patch',
]);

const isTextLike = (mime: string, name: string | null): boolean => (
  mime.startsWith('text/')
  || TEXT_MIMES.has(mime)
  || mime.endsWith('+json')
  || mime.endsWith('+xml')
  || (name ? TEXT_EXTENSIONS.has(path.extname(name).toLowerCase()) : false)
);

const unescapePdfString = (value: string): string => value
  .replace(/\\([nrtbf()\\])/g, (_match, ch: string) => (
    { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[ch] ?? ch
  ))
  .replace(/\\([0-7]{1,3})/g, (_match, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

export const extractPdfText = (buffer: Buffer): string => {
  const chunks: string[] = [];
  const latin = buffer.toString('latin1');
  let cursor = 0;
  while (cursor < latin.length) {
    const streamStart = latin.indexOf('stream', cursor);
    if (streamStart === -1) break;
    let dataStart = streamStart + 'stream'.length;
    if (latin[dataStart] === '\r') dataStart += 1;
    if (latin[dataStart] === '\n') dataStart += 1;
    const streamEnd = latin.indexOf('endstream', dataStart);
    if (streamEnd === -1) break;
    cursor = streamEnd + 'endstream'.length;
    const raw = buffer.subarray(dataStart, streamEnd);
    let content: string;
    try {
      content = zlib.inflateSync(raw).toString('latin1');
    } catch {
      content = raw.toString('latin1');
    }
    if (!content.includes('Tj') && !content.includes('TJ')) continue;
    for (const match of content.matchAll(/\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")/g)) {
      const inner = match[0].slice(1, match[0].lastIndexOf(')'));
      chunks.push(unescapePdfString(inner));
    }
    for (const match of content.matchAll(/\[((?:\((?:\\.|[^()\\])*\)|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ/g)) {
      const parts: string[] = [];
      for (const piece of (match[1] ?? '').matchAll(/\((?:\\.|[^()\\])*\)/g)) {
        parts.push(unescapePdfString(piece[0].slice(1, -1)));
      }
      if (parts.length > 0) chunks.push(parts.join(''));
    }
    chunks.push('\n');
  }
  return chunks.join(' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
};

const saveAttachment = (
  options: PromptPayloadOptions,
  name: string | null,
  buffer: Buffer,
): string | null => {
  if (!options.agentDir || buffer.length > MAX_ATTACHMENT_BYTES) return null;
  try {
    const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
    const safeName = (name ?? 'attachment').replace(/[^\w.-]+/g, '_');
    const dir = path.join(options.agentDir, 'openchamber-attachments');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${hash}-${safeName}`);
    if (!fs.existsSync(target)) fs.writeFileSync(target, buffer);
    return target;
  } catch {
    return null;
  }
};

const taggedError = (tag: string, message: string, statusCode: number): Error => (
  Object.assign(new Error(message), { _tag: tag, statusCode })
);

export const resolveSkillChunk = (skillID: string, options: PromptPayloadOptions): string => {
  const directory = options.directory ?? process.cwd();
  const agentDir = options.agentDir ?? path.join(os.homedir(), '.pi', 'agent');
  const loaded = loadSkills({
    cwd: directory,
    agentDir,
    skillPaths: [
      SKILL_DIR,
      path.join(os.homedir(), '.agents', 'skills'),
      path.join(directory, '.opencode', 'skills'),
      path.join(directory, '.agents', 'skills'),
      ...(options.extraSkillDirs ?? []),
    ],
    includeDefaults: true,
  });
  const skill = loaded.skills.find((entry) => entry.name === skillID);
  if (!skill) {
    throw taggedError('InvalidRequestError', `Skill not found: ${skillID}`, 400);
  }
  let content = '';
  try {
    content = stripFrontmatterBlock(fs.readFileSync(skill.filePath, 'utf8')).body.trim();
  } catch {
    content = '';
  }
  return [
    `<skill_content name="${skill.name}">`,
    `Base directory for this skill: ${path.dirname(skill.filePath)}`,
    content,
    '</skill_content>',
  ].join('\n');
};

const KNOWN_AGENTS = new Set(['build', 'plan', 'general', 'explore', 'title', 'compaction']);

const resolveAgentChunk = (agentName: string, options: PromptPayloadOptions): string => {
  const directory = options.directory ?? process.cwd();
  const reference = listReferences(directory, options.agentDir ?? path.join(os.homedir(), '.pi', 'agent'))
    .find((ref) => ref.name === agentName);
  if (reference) {
    return `<reference name="${reference.name}" path="${reference.path}">${reference.description ?? ''}</reference>\nThe user mentioned the @${reference.name} reference; read from ${reference.path} when relevant.`;
  }
  let known = KNOWN_AGENTS.has(agentName);
  if (!known) {
    for (const dir of [AGENT_DIR, path.join(directory, '.opencode', 'agents')]) {
      if (collectMarkdownFiles(dir).some((file) => file.name === agentName)) {
        known = true;
        break;
      }
    }
  }
  if (!known) {
    const config = mergedConfigFor(directory);
    const agents = isRecord(config.agents) ? config.agents : (isRecord(config.agent) ? config.agent : null);
    known = Boolean(agents && isRecord(agents[agentName]));
  }
  if (!known) {
    throw taggedError('AgentNotFoundError', `Agent not found: ${agentName}`, 404);
  }
  return [
    `<agent_mention name="${agentName}">`,
    `The user explicitly mentioned @${agentName}. Delegate the relevant part of this request to the "${agentName}" subagent with the subagent tool (agent: "${agentName}") instead of doing that part yourself, then continue once its background report arrives.`,
    '</agent_mention>',
  ].join('\n');
};

export const buildPromptPayload = (
  body: JsonObject,
  options: PromptPayloadOptions = {},
): PromptPayloadResult => {
  const rawText = isString(body.text) ? body.text : '';
  const images: ImageContent[] = [];
  const contextChunks: string[] = [];
  const normalizedFiles: JsonObject[] = [];

  if (Array.isArray(body.files)) {
    for (const file of body.files) {
      if (!isRecord(file)) continue;
      let mime = asNonEmptyString(file.mime) ?? 'application/octet-stream';
      let data = asNonEmptyString(file.data);
      const name = asNonEmptyString(file.name) ?? asNonEmptyString(file.filename);
      const uri = asNonEmptyString(file.uri) ?? asNonEmptyString(file.url);
      let source: JsonObject = isRecord(file.source) ? toJsonObject(file.source) : { type: 'inline' };
      if (uri) {
        const dataMatch = uri.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/s);
        if (dataMatch) {
          if (dataMatch[1]) mime = dataMatch[1];
          data = dataMatch[2] ?? '';
          source = { type: 'inline' };
        } else if (!isRecord(file.source)) {
          source = { type: 'uri', uri };
        }
      }
      const normalizedFile: JsonObject = { mime, source };
      if (data !== null) normalizedFile.data = data;
      if (name) normalizedFile.name = name;
      normalizedFiles.push(normalizedFile);

      if (data && mime.startsWith('image/')) {
        images.push({ type: 'image', data, mimeType: mime });
        continue;
      }

      let buffer: Buffer | null = null;
      if (data) {
        try {
          buffer = Buffer.from(data, 'base64');
        } catch {
          buffer = null;
        }
      } else if (uri && (uri.startsWith('file://') || path.isAbsolute(uri))) {
        const filePath = uri.startsWith('file://') ? new URL(uri).pathname : uri;
        try {
          buffer = fs.readFileSync(decodeURIComponent(filePath));
          if (mime === 'application/octet-stream' && filePath.toLowerCase().endsWith('.pdf')) {
            mime = 'application/pdf';
          }
        } catch {
          buffer = null;
        }
      }

      if (!buffer) {
        contextChunks.push(
          `<file name="${name ?? 'file'}" mime="${mime}">\n[Attachment could not be read${uri ? `: ${uri}` : ''}]\n</file>`,
        );
        continue;
      }

      const savedPath = saveAttachment(options, name, buffer);
      const pathAttr = savedPath ? ` path="${savedPath}"` : '';
      if (mime === 'application/pdf' || (name?.toLowerCase().endsWith('.pdf') ?? false)) {
        const text = extractPdfText(buffer).slice(0, MAX_INLINE_TEXT);
        contextChunks.push(text
          ? `<file name="${name ?? 'file.pdf'}" mime="application/pdf"${pathAttr}>\n${text}\n</file>`
          : `<file name="${name ?? 'file.pdf'}" mime="application/pdf"${pathAttr}>\n[PDF attachment with no extractable text (${buffer.length} bytes)${savedPath ? `; saved at ${savedPath} for tool access` : ''}]\n</file>`);
      } else if (isTextLike(mime, name)) {
        const decoded = buffer.toString('utf8');
        const clipped = decoded.length > MAX_INLINE_TEXT
          ? `${decoded.slice(0, MAX_INLINE_TEXT)}\n[truncated]`
          : decoded;
        contextChunks.push(`<file name="${name ?? 'file'}" mime="${mime}"${pathAttr}>\n${clipped}\n</file>`);
      } else {
        contextChunks.push(
          `<file name="${name ?? 'file'}" mime="${mime}"${pathAttr}>\n[Binary attachment (${buffer.length} bytes)${savedPath ? ` saved at ${savedPath}; use tools to inspect it` : ''}]\n</file>`,
        );
      }
    }
  }

  if (Array.isArray(body.agents)) {
    for (const agent of body.agents) {
      const agentName = isRecord(agent) ? asNonEmptyString(agent.name) : asNonEmptyString(agent);
      if (agentName) contextChunks.push(resolveAgentChunk(agentName, options));
    }
  }

  if (Array.isArray(body.skills)) {
    for (const skill of body.skills) {
      const skillID = isRecord(skill)
        ? (asNonEmptyString(skill.id) ?? asNonEmptyString(skill.name))
        : asNonEmptyString(skill);
      if (skillID) contextChunks.push(resolveSkillChunk(skillID, options));
    }
  }

  const promptText = [rawText, ...contextChunks].filter((part) => part.length > 0).join('\n\n');
  const userPayload: JsonObject = { text: rawText };
  if (normalizedFiles.length > 0) userPayload.files = normalizedFiles;
  if (Array.isArray(body.agents) && body.agents.length > 0) userPayload.agents = body.agents;
  if (Array.isArray(body.skills) && body.skills.length > 0) userPayload.skills = body.skills;
  if (isRecord(body.metadata)) userPayload.metadata = toJsonObject(body.metadata);
  return { promptText, images, userPayload };
};
