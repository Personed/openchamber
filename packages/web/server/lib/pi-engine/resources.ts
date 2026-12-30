import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isRecord, isString } from '../shared/object-guards.js';
import { AGENT_DIR, COMMAND_DIR, SKILL_DIR, readConfigLayers } from '../opencode/config-files.js';
import { parseModelSelection } from '../opencode/config-v2.js';
import {
  buildLocationInfo,
  nextEngineId,
  PI_CODING_AGENT_VERSION,
  PI_COMPAT_OPENCODE_VERSION,
  resolveDirectoryFromRequest,
  toJsonObject,
} from './contracts.js';
import type { PiEventHub } from './events.js';
import type { PiModelsAndAuthRuntime } from './models-and-auth.js';
import type { PiSessionRuntime } from './session-runtime.js';

const execFileAsync = promisify(execFile);

interface ShellJob {
  id: string;
  status: 'running' | 'exited' | 'timeout' | 'killed';
  command: string;
  cwd: string;
  shell: string;
  file: string;
  pid?: number | undefined;
  exit?: number | undefined;
  signal?: string | undefined;
  output: string;
  time: {
    started: number;
    completed?: number | undefined;
  };
  child?: ChildProcess | undefined;
}

interface FrontmatterMeta {
  description?: string;
  model?: string;
  mode?: string;
  hidden?: boolean;
  body: string;
}

export interface PiResourcesDependencies {
  agentDir: string;
  defaultDirectory: string;
  events: PiEventHub;
  models: PiModelsAndAuthRuntime;
  sessions: PiSessionRuntime;
  getServerUrl: () => string;
}

const stripFrontmatterBlock = (raw: string): FrontmatterMeta => {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { body: raw };
  const meta: FrontmatterMeta = { body: match[2] ?? '' };
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'description') meta.description = val;
    if (key === 'model') meta.model = val;
    if (key === 'mode') meta.mode = val;
    if (key === 'hidden') meta.hidden = val === 'true';
  }
  return meta;
};

const collectMarkdownFiles = (dir: string): Array<{ name: string; filePath: string; content: string }> => {
  if (!fs.existsSync(dir)) return [];
  const items: Array<{ name: string; filePath: string; content: string }> = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const filePath = path.join(dir, entry.name);
      items.push({
        name: entry.name.slice(0, -3),
        filePath,
        content: fs.readFileSync(filePath, 'utf8'),
      });
    }
  } catch {
    return [];
  }
  return items;
};

export class PiResourcesHandler {
  private readonly deps: PiResourcesDependencies;
  private readonly shellJobs = new Map<string, ShellJob>();
  private readonly mcpStatus = new Map<string, 'connected' | 'disabled' | 'pending'>();
  private readonly projectOverrides = new Map<string, JsonObject>();

  constructor(deps: PiResourcesDependencies) {
    this.deps = deps;
  }

  private resolveSafePath(directory: string, rawPath: string): string {
    const decoded = rawPath.trim();
    if (path.isAbsolute(decoded)) return path.resolve(decoded);
    return path.resolve(directory, decoded);
  }

  private listAgents(directory: string): JsonObject[] {
    const agentsByName = new Map<string, JsonObject>();
    const defaultRequest: JsonObject = { settings: {}, headers: {} };

    const defaults: Array<{
      id: string;
      name: string;
      description: string;
      mode: 'primary' | 'subagent' | 'all';
      hidden: boolean;
    }> = [
      { id: 'build', name: 'Build', description: 'Default coding agent with full workspace tools', mode: 'primary', hidden: false },
      { id: 'plan', name: 'Plan', description: 'Read-only planning and analysis agent', mode: 'primary', hidden: false },
      { id: 'general', name: 'General', description: 'General-purpose subagent', mode: 'subagent', hidden: false },
      { id: 'explore', name: 'Explore', description: 'Fast codebase exploration subagent', mode: 'subagent', hidden: false },
      { id: 'title', name: 'Title', description: 'Generates concise session titles', mode: 'subagent', hidden: true },
      { id: 'compaction', name: 'Compaction', description: 'Summarizes conversation history', mode: 'subagent', hidden: true },
    ];

    for (const d of defaults) {
      agentsByName.set(d.id, {
        id: d.id,
        name: d.name,
        description: d.description,
        mode: d.mode,
        hidden: d.hidden,
        request: defaultRequest,
        permissions: [],
      });
    }

    for (const dir of [AGENT_DIR, path.join(directory, '.opencode', 'agents')]) {
      for (const file of collectMarkdownFiles(dir)) {
        const meta = stripFrontmatterBlock(file.content);
        const parsedModel = meta.model ? parseModelSelection(meta.model) : null;
        const entry: JsonObject = {
          id: file.name,
          name: file.name,
          mode: meta.mode === 'subagent' || meta.mode === 'all' ? meta.mode : 'primary',
          hidden: Boolean(meta.hidden),
          request: defaultRequest,
          permissions: [],
        };
        if (meta.description) entry.description = meta.description;
        if (meta.body.trim()) entry.system = meta.body.trim();
        if (parsedModel) {
          const modelObj: JsonObject = {
            providerID: parsedModel.providerID,
            id: parsedModel.modelID,
          };
          if (parsedModel.variant) modelObj.variant = parsedModel.variant;
          entry.model = modelObj;
        }
        agentsByName.set(file.name, entry);
      }
    }

    try {
      const layers = readConfigLayers(directory);
      const merged = layers.mergedConfig;
      const section = isRecord(merged.agents) ? merged.agents : (isRecord(merged.agent) ? merged.agent : null);
      if (section) {
        for (const [id, raw] of Object.entries(section)) {
          if (!isRecord(raw)) continue;
          const prev = agentsByName.get(id) ?? {
            id,
            name: id,
            mode: 'primary',
            hidden: false,
            request: defaultRequest,
            permissions: [],
          };
          const parsedModel = parseModelSelection(raw.model);
          if (parsedModel) {
            const modelObj: JsonObject = {
              providerID: parsedModel.providerID,
              id: parsedModel.modelID,
            };
            if (parsedModel.variant) modelObj.variant = parsedModel.variant;
            prev.model = modelObj;
          }
          if (isString(raw.description)) prev.description = raw.description;
          if (isString(raw.prompt)) prev.system = raw.prompt;
          if (isBoolean(raw.hidden)) prev.hidden = raw.hidden;
          agentsByName.set(id, prev);
        }
      }
    } catch {
      return Array.from(agentsByName.values());
    }

    return Array.from(agentsByName.values());
  }

  private listSkills(directory: string): JsonObject[] {
    const loaded = loadSkills({
      cwd: directory,
      agentDir: this.deps.agentDir,
      skillPaths: [SKILL_DIR, path.join(directory, '.opencode', 'skills')],
      includeDefaults: true,
    });
    return loaded.skills.map((skill) => {
      let content = '';
      try {
        content = fs.readFileSync(skill.filePath, 'utf8');
      } catch {
        content = '';
      }
      return {
        id: skill.name,
        name: skill.name,
        description: skill.description,
        autoinvoke: !skill.disableModelInvocation,
        path: skill.filePath,
        content,
      };
    });
  }

  private listCommands(directory: string): JsonObject[] {
    const byName = new Map<string, JsonObject>();
    byName.set('init', {
      name: 'init',
      description: 'Analyze the repository and create or update AGENTS.md',
    });
    for (const dir of [
      COMMAND_DIR,
      path.join(directory, '.opencode', 'commands'),
      path.join(this.deps.agentDir, 'prompts'),
      path.join(directory, '.pi', 'prompts'),
    ]) {
      for (const file of collectMarkdownFiles(dir)) {
        const meta = stripFrontmatterBlock(file.content);
        const cmd: JsonObject = { name: file.name };
        if (meta.description) cmd.description = meta.description;
        byName.set(file.name, cmd);
      }
    }
    return Array.from(byName.values());
  }

  private listConfigEntries(directory: string): JsonObject[] {
    const layers = readConfigLayers(directory);
    const out: JsonObject[] = [];
    const pushLayer = (layerPath: string | null | undefined, config: JsonObject) => {
      if (!layerPath || Object.keys(config).length === 0) return;
      out.push({
        type: 'document',
        path: layerPath,
        info: toJsonObject(config),
      });
    };
    pushLayer(layers.paths.userPath, layers.userConfig);
    pushLayer(layers.paths.userOverridePath, layers.userOverrideConfig);
    pushLayer(layers.paths.projectPath, layers.projectConfig);
    pushLayer(layers.paths.customPath, layers.customConfig);
    const envRaw = process.env.OPENCODE_CONFIG_CONTENT?.trim();
    if (envRaw) {
      try {
        const parsed = JSON.parse(envRaw);
        if (isRecord(parsed) && Object.keys(parsed).length > 0) {
          out.push({
            type: 'document',
            path: 'env:OPENCODE_CONFIG_CONTENT',
            info: toJsonObject(parsed),
          });
        }
      } catch {
        void 0;
      }
    }
    if (out.length === 0) {
      out.push({ type: 'document', path: layers.paths.userPath, info: {} });
    }
    return out;
  }

  private listMcpServers(directory: string): JsonObject[] {
    const layers = readConfigLayers(directory);
    const mcpObj = isRecord(layers.mergedConfig.mcp) ? layers.mergedConfig.mcp : {};
    const out: JsonObject[] = [];
    for (const [name, raw] of Object.entries(mcpObj)) {
      if (!isRecord(raw)) continue;
      const enabled = raw.enabled !== false;
      const override = this.mcpStatus.get(name);
      const status = override ?? (enabled ? 'connected' : 'disabled');
      out.push({
        name,
        status: { status },
      });
    }
    return out;
  }

  private async runGit(directory: string, args: string[]): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: directory });
      return stdout;
    } catch {
      return null;
    }
  }

  async handleRequest(req: Request, res: Response, pathname: string): Promise<boolean> {
    const directory = resolveDirectoryFromRequest(req, this.deps.defaultDirectory);
    const locationInfo = buildLocationInfo(directory);
    const location = { directory: locationInfo.directory };

    if (req.method === 'GET' && pathname === '/api/info') {
      res.json({
        version: PI_COMPAT_OPENCODE_VERSION,
        piVersion: PI_CODING_AGENT_VERSION,
        engine: 'pi',
        pid: process.pid,
        urls: [this.deps.getServerUrl()],
        paths: { tmp: os.tmpdir() },
        capabilities: { persistentPty: false },
      });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/version') {
      res.json({ version: PI_CODING_AGENT_VERSION, engine: 'pi' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/location') {
      res.json(locationInfo);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/location/reload') {
      await this.deps.models.syncConfigProviders(directory);
      this.deps.events.emit('config.updated', {}, { directory });
      res.status(204).end();
      return true;
    }

    if (pathname === '/api/debug/location') {
      if (req.method === 'GET') {
        res.json([locationInfo]);
        return true;
      }
      if (req.method === 'DELETE') {
        res.status(204).end();
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/project') {
      const projects = this.deps.sessions.listProjects().map((proj) => {
        const override = isString(proj.id) ? this.projectOverrides.get(proj.id) : undefined;
        return override ? { ...proj, ...override } : proj;
      });
      res.json(projects);
      return true;
    }

    const projectMatch = pathname.match(/^\/api\/project\/([^/]+)$/);
    if (req.method === 'PATCH' && projectMatch) {
      const projectID = decodeURIComponent(projectMatch[1] ?? '');
      const body = isRecord(req.body) ? toJsonObject(req.body) : {};
      const next = { ...(this.projectOverrides.get(projectID) ?? {}), ...body, id: projectID };
      this.projectOverrides.set(projectID, next);
      this.deps.events.emit('project.updated', next, { directory });
      res.json(next);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/agent') {
      res.json({ location, data: this.listAgents(directory) });
      return true;
    }

    const agentMatch = pathname.match(/^\/api\/agent\/([^/]+)$/);
    if (req.method === 'GET' && agentMatch) {
      const agentID = decodeURIComponent(agentMatch[1] ?? '');
      const agent = this.listAgents(directory).find((a) => a.id === agentID);
      if (!agent) {
        res.status(404).json({ error: `Agent ${agentID} not found` });
        return true;
      }
      res.json({ location, data: agent });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/skill') {
      res.json({ location, data: this.listSkills(directory) });
      return true;
    }

    const skillFileMatch = pathname.match(/^\/api\/experimental\/skill\/([^/]+)\/file\/(.+)$/);
    if (req.method === 'GET' && skillFileMatch) {
      const skillID = decodeURIComponent(skillFileMatch[1] ?? '');
      const relPath = decodeURIComponent(skillFileMatch[2] ?? '');
      const skill = this.listSkills(directory).find((s) => s.id === skillID);
      if (!skill || !isString(skill.path)) {
        res.status(404).json({ error: 'Skill not found' });
        return true;
      }
      const skillRoot = path.dirname(skill.path);
      const target = path.resolve(skillRoot, relPath);
      if (!target.startsWith(skillRoot) || !fs.existsSync(target)) {
        res.status(404).json({ error: 'Skill file not found' });
        return true;
      }
      res.sendFile(target);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/command') {
      res.json({ location, data: this.listCommands(directory) });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/plugin') {
      res.json({
        location,
        data: [{ source: { type: 'builtin' }, state: { status: 'active' } }],
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/plugin/check') {
      res.json({
        location,
        data: [{ source: { type: 'builtin' }, state: { status: 'active' } }],
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/plugin/update') {
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      res.json(this.listConfigEntries(directory));
      return true;
    }

    if (req.method === 'PATCH' && pathname === '/api/experimental/config') {
      await this.deps.models.syncConfigProviders(directory);
      this.deps.events.emit('config.updated', {}, { directory });
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/config/shell') {
      const shellPath = process.env.SHELL || '/bin/bash';
      res.json([{ path: shellPath, name: path.basename(shellPath), acceptable: true }]);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/mcp') {
      res.json({ location, data: this.listMcpServers(directory) });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/mcp/resource') {
      res.json({ location, data: { resources: [], templates: [] } });
      return true;
    }

    const mcpMatch = pathname.match(/^\/api\/experimental\/mcp\/([^/]+?)(?:\/(connect|disconnect))?$/);
    if (mcpMatch) {
      const serverName = decodeURIComponent(mcpMatch[1] ?? '');
      const action = mcpMatch[2];
      if (action === 'connect') {
        this.mcpStatus.set(serverName, 'connected');
      } else if (action === 'disconnect' || req.method === 'DELETE') {
        this.mcpStatus.set(serverName, 'disabled');
      } else if (req.method === 'PUT') {
        this.mcpStatus.set(serverName, 'connected');
      }
      this.deps.events.emit('mcp.status.changed', { server: serverName }, { directory });
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/fs/list') {
      const rel = asNonEmptyString(req.query?.path) ?? '.';
      const target = this.resolveSafePath(directory, rel);
      if (!fs.existsSync(target)) {
        res.json({ location, data: [] });
        return true;
      }
      const entries = fs.readdirSync(target, { withFileTypes: true }).map((entry) => ({
        path: path.relative(directory, path.join(target, entry.name)) || entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
      }));
      res.json({ location, data: entries });
      return true;
    }

    const fsReadMatch = pathname.match(/^\/api\/fs\/read\/(.*)$/);
    if (req.method === 'GET' && fsReadMatch) {
      const rel = decodeURIComponent(fsReadMatch[1] ?? '');
      const target = this.resolveSafePath(directory, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.status(404).json({ error: 'File not found' });
        return true;
      }
      res.send(fs.readFileSync(target));
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/fs/find') {
      const queryText = (asNonEmptyString(req.query?.query ?? req.query?.pattern) ?? '').toLowerCase();
      const base = asNonEmptyString(req.query?.path)
        ? this.resolveSafePath(directory, asNonEmptyString(req.query?.path) ?? '.')
        : directory;
      const results: JsonObject[] = [];
      const walk = (dir: string, depth: number) => {
        if (depth > 4 || results.length >= 200 || !fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const full = path.join(dir, entry.name);
          const rel = path.relative(directory, full);
          if (!queryText || rel.toLowerCase().includes(queryText)) {
            results.push({ path: rel, type: entry.isDirectory() ? 'directory' : 'file' });
          }
          if (entry.isDirectory()) walk(full, depth + 1);
          if (results.length >= 200) break;
        }
      };
      walk(base, 0);
      res.json({ location, data: results });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/experimental/fs/write') {
      const body = isRecord(req.body) ? req.body : {};
      const rel = asNonEmptyString(body.path);
      const content = isString(body.content) ? body.content : '';
      if (!rel) {
        res.status(400).json({ error: 'path is required' });
        return true;
      }
      const target = this.resolveSafePath(directory, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      this.deps.events.emit('filesystem.changed', { file: target }, { directory });
      res.json({ location, data: { path: target } });
      return true;
    }

    if ((req.method === 'POST' || req.method === 'DELETE') && pathname === '/api/experimental/fs/watch') {
      res.status(204).end();
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/vcs/init') {
      await this.runGit(directory, ['init']);
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs') {
      const branch = (await this.runGit(directory, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
      if (!branch) {
        res.json({ location, data: { branch: '' } });
        return true;
      }
      res.json({ location, data: { provider: 'git', branch } });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs/base') {
      const branch = (await this.runGit(directory, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? 'main';
      res.json({ location, data: { branch } });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs/branch') {
      const raw = (await this.runGit(directory, ['branch', '--format=%(refname:short)'])) ?? '';
      const branches = raw.split('\n').map((b) => b.trim()).filter(Boolean);
      res.json({ location, data: branches });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs/status') {
      const raw = (await this.runGit(directory, ['status', '--porcelain'])) ?? '';
      const files: JsonObject[] = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2);
        const file = line.slice(3).trim();
        const status = code.includes('D') ? 'deleted' : (code.includes('A') || code.includes('?') ? 'added' : 'modified');
        files.push({ file, additions: 0, deletions: 0, status });
      }
      res.json({ location, data: files });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs/diff') {
      const raw = (await this.runGit(directory, ['diff', '--numstat'])) ?? '';
      const diffs: JsonObject[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [addStr, delStr, file] = trimmed.split('\t');
        if (!file) continue;
        const patch = (await this.runGit(directory, ['diff', '--', file])) ?? '';
        diffs.push({
          file,
          patch,
          additions: Number.parseInt(addStr ?? '0', 10) || 0,
          deletions: Number.parseInt(delStr ?? '0', 10) || 0,
          status: 'modified',
        });
      }
      res.json({ location, data: diffs });
      return true;
    }

    if (pathname === '/api/shell') {
      if (req.method === 'GET') {
        const items = Array.from(this.shellJobs.values()).map((j) => ({
          id: j.id,
          status: j.status,
          command: j.command,
          cwd: j.cwd,
          shell: j.shell,
          file: j.file,
          pid: j.pid,
          exit: j.exit,
          signal: j.signal,
          metadata: {},
          time: j.time,
        }));
        res.json({ location, data: items });
        return true;
      }
      if (req.method === 'POST') {
        const body = isRecord(req.body) ? req.body : {};
        const command = asNonEmptyString(body.command);
        if (!command) {
          res.status(400).json({ error: 'command is required' });
          return true;
        }
        const id = nextEngineId('sh');
        const shellBin = process.env.SHELL || '/bin/bash';
        const child = spawn(shellBin, ['-lc', command], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
        const job: ShellJob = {
          id,
          status: 'running',
          command,
          cwd: directory,
          shell: shellBin,
          file: '',
          pid: child.pid,
          output: '',
          time: { started: Date.now() },
          child,
        };
        child.stdout?.on('data', (chunk: Buffer) => {
          job.output += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          job.output += chunk.toString('utf8');
        });
        child.on('exit', (code, sig) => {
          if (job.status === 'running') {
            job.status = 'exited';
          }
          if (code !== null) job.exit = code;
          if (sig) job.signal = sig;
          job.time.completed = Date.now();
          this.deps.events.emit('shell.exited', { id, status: job.status, exit: job.exit }, { directory });
        });
        this.shellJobs.set(id, job);
        const info = {
          id: job.id,
          status: job.status,
          command: job.command,
          cwd: job.cwd,
          shell: job.shell,
          file: job.file,
          pid: job.pid,
          metadata: {},
          time: job.time,
        };
        this.deps.events.emit('shell.created', { info }, { directory });
        res.json({ location, data: info });
        return true;
      }
    }

    const shellOutputMatch = pathname.match(/^\/api\/shell\/([^/]+)\/output$/);
    if (req.method === 'GET' && shellOutputMatch) {
      const job = this.shellJobs.get(decodeURIComponent(shellOutputMatch[1] ?? ''));
      if (!job) {
        res.status(404).json({ error: 'Shell job not found' });
        return true;
      }
      res.json({
        location,
        data: {
          output: job.output,
          cursor: job.output.length,
          size: job.output.length,
          truncated: false,
        },
      });
      return true;
    }

    const shellIdMatch = pathname.match(/^\/api\/shell\/([^/]+)$/);
    if (shellIdMatch) {
      const id = decodeURIComponent(shellIdMatch[1] ?? '');
      const job = this.shellJobs.get(id);
      if (!job) {
        res.status(404).json({ error: 'Shell job not found' });
        return true;
      }
      if (req.method === 'GET') {
        res.json({
          location,
          data: {
            id: job.id,
            status: job.status,
            command: job.command,
            cwd: job.cwd,
            shell: job.shell,
            file: job.file,
            pid: job.pid,
            exit: job.exit,
            signal: job.signal,
            metadata: {},
            time: job.time,
          },
        });
        return true;
      }
      if (req.method === 'DELETE') {
        job.status = 'killed';
        job.child?.kill('SIGTERM');
        this.shellJobs.delete(id);
        this.deps.events.emit('shell.deleted', { id }, { directory });
        res.status(204).end();
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/websearch/provider') {
      res.json({ location, data: [] });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/websearch') {
      res.json({ location, data: [] });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/experimental/usage/limits') {
      res.json({ location, data: null });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/experimental/job') {
      res.json({ location, data: [] });
      return true;
    }

    const jobCancelMatch = pathname.match(/^\/api\/experimental\/job\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && jobCancelMatch) {
      res.status(204).end();
      return true;
    }

    return false;
  }

  dispose(): void {
    for (const job of this.shellJobs.values()) {
      job.child?.kill('SIGTERM');
    }
    this.shellJobs.clear();
  }
}
