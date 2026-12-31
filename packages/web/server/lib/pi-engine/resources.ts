import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isRecord, isString } from '../shared/object-guards.js';
import { AGENT_DIR, COMMAND_DIR, SKILL_DIR, readConfigLayers } from '../opencode/config-files.js';
import { parseModelSelection } from '../opencode/config-v2.js';
import {
  buildLocationInfo,
  PI_CODING_AGENT_VERSION,
  PI_COMPAT_OPENCODE_VERSION,
  resolveDirectoryFromRequest,
  toJsonObject,
} from './contracts.js';
import type { PiEventHub } from './events.js';
import { PiFileWatchRuntime } from './file-watch.js';
import { collectMarkdownFiles, stripFrontmatterBlock } from './markdown-resources.js';
import { collectMcpServerConfigs, probeMcpServer, type McpServerConfig } from './mcp-probe.js';
import { splitGitPatch } from './snapshots.js';
import type { PiModelsAndAuthRuntime } from './models-and-auth.js';
import type { PiSessionRuntime } from './session-runtime.js';
import type { ShellJobsRuntime } from './shell-jobs.js';

const execFileAsync = promisify(execFile);

export interface PiResourcesDependencies {
  agentDir: string;
  defaultDirectory: string;
  events: PiEventHub;
  models: PiModelsAndAuthRuntime;
  sessions: PiSessionRuntime;
  shellJobs: ShellJobsRuntime;
  getServerUrl: () => string;
  extraSkillDirs?: ReadonlyArray<string> | undefined;
}

export class PiResourcesHandler {
  private readonly deps: PiResourcesDependencies;
  private readonly mcpStatus = new Map<string, { status: 'connected' | 'disabled' | 'failed' | 'needs_auth'; error?: string | undefined }>();
  private mcpStatusEpoch = 0;
  private readonly mcpStatusWrites = new Map<string, number>();
  private readonly projectOverrides = new Map<string, JsonObject>();
  private readonly fileWatch: PiFileWatchRuntime;

  constructor(deps: PiResourcesDependencies) {
    this.deps = deps;
    this.fileWatch = new PiFileWatchRuntime(deps.events);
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
        native: true,
        request: defaultRequest,
        permissions: [],
      });
    }

    for (const dir of [AGENT_DIR, path.join(directory, '.opencode', 'agents')]) {
      for (const file of collectMarkdownFiles(dir)) {
        const meta = stripFrontmatterBlock(file.content);
        const parsedModel = meta.model ? parseModelSelection(meta.model) : null;
        const existing = agentsByName.get(file.name);
        const entry: JsonObject = {
          id: file.name,
          name: existing && isString(existing.name) ? existing.name : file.name,
          mode: meta.mode === 'subagent' || meta.mode === 'all' ? meta.mode : 'primary',
          hidden: Boolean(meta.hidden),
          request: defaultRequest,
          permissions: [],
        };
        if (existing?.native === true) entry.native = true;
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
        if (meta.disabled) {
          agentsByName.delete(file.name);
          continue;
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
          if (raw.disable === true || raw.disabled === true) {
            agentsByName.delete(id);
            continue;
          }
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
      skillPaths: [
        SKILL_DIR,
        path.join(os.homedir(), '.agents', 'skills'),
        path.join(directory, '.opencode', 'skills'),
        path.join(directory, '.agents', 'skills'),
        ...(this.deps.extraSkillDirs ?? []),
      ],
      includeDefaults: true,
    });
    const skills: JsonObject[] = loaded.skills.map((skill) => {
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
    if (!skills.some((s) => s.id === 'opencode' || s.name === 'OpenCode')) {
      skills.push({
        id: 'opencode',
        name: 'OpenCode',
        description: 'OpenCode built-in documentation and workflow guide',
        autoinvoke: false,
        path: '<built-in>',
        source: 'opencode',
        content: '',
      });
    }
    return skills;
  }

  private listCommands(directory: string): JsonObject[] {
    const byName = new Map<string, JsonObject>();
    byName.set('init', {
      name: 'init',
      description: 'guided AGENTS.md setup',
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

  private mcpStatusKey(directory: string, name: string): string {
    return `${directory}\0${name}`;
  }

  private writeMcpStatus(
    key: string,
    value: { status: 'connected' | 'disabled' | 'failed' | 'needs_auth'; error?: string | undefined },
  ): void {
    this.mcpStatusWrites.set(key, (this.mcpStatusWrites.get(key) ?? 0) + 1);
    this.mcpStatus.set(key, value);
  }

  private clearMcpStatus(): void {
    this.mcpStatusEpoch += 1;
    this.mcpStatus.clear();
  }

  // A probe spawns a process (or fetches) and can finish after a disconnect
  // or a config reload landed underneath it. Store its result only when
  // nothing wrote that server's status in between; the newer write wins, so
  // a slow status read cannot resurrect a disconnected server.
  private async probeAndStoreMcpStatus(
    key: string,
    cfg: McpServerConfig,
    directory: string,
  ): Promise<{ status: 'connected' | 'disabled' | 'failed' | 'needs_auth'; error?: string | undefined }> {
    const epoch = this.mcpStatusEpoch;
    const writes = this.mcpStatusWrites.get(key) ?? 0;
    const probed = await probeMcpServer(cfg, directory);
    if (epoch === this.mcpStatusEpoch && writes === (this.mcpStatusWrites.get(key) ?? 0)) {
      this.writeMcpStatus(key, probed);
      return probed;
    }
    return this.mcpStatus.get(key) ?? probed;
  }

  private async listMcpServers(directory: string): Promise<JsonObject[]> {
    const configs = collectMcpServerConfigs(directory);
    const out: JsonObject[] = [];
    for (const cfg of configs) {
      const key = this.mcpStatusKey(directory, cfg.name);
      if (cfg.disabled || cfg.policyDenied) {
        this.writeMcpStatus(key, { status: 'disabled' });
        out.push({ name: cfg.name, status: { status: 'disabled' } });
        continue;
      }
      const existing = this.mcpStatus.get(key);
      if (existing && existing.status === 'disabled') {
        out.push({ name: cfg.name, status: { status: 'disabled' } });
        continue;
      }
      const probed = await this.probeAndStoreMcpStatus(key, cfg, directory);
      const statusObj: JsonObject = { status: probed.status };
      if (probed.error) statusObj.error = probed.error;
      out.push({ name: cfg.name, status: statusObj });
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
      this.clearMcpStatus();
      await this.deps.models.syncConfigProviders(directory);
      this.deps.events.emit('config.updated', {}, { directory });
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/pty') {
      res.json({ location, data: [] });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/reference') {
      res.json({ location, data: [] });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/debug/heap-dump') {
      const { writeHeapSnapshot } = await import('node:v8');
      const snapshotPath = writeHeapSnapshot();
      const memory = process.memoryUsage();
      res.json({
        path: snapshotPath,
        pid: process.pid,
        memory: {
          rss: memory.rss,
          heapTotal: memory.heapTotal,
          heapUsed: memory.heapUsed,
          external: memory.external,
          arrayBuffers: memory.arrayBuffers,
        },
      });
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
      this.clearMcpStatus();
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
      res.json({ location, data: await this.listMcpServers(directory) });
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
      if (action === 'connect' || (!action && req.method === 'PUT')) {
        const cfg = collectMcpServerConfigs(directory).find((item) => item.name === serverName);
        if (!cfg) {
          res.status(404).json({ error: `MCP server ${serverName} not found` });
          return true;
        }
        if (cfg.policyDenied) {
          res.status(403).json({ error: 'Blocked by policy' });
          return true;
        }
        if (cfg.disabled) {
          res.status(400).json({ error: 'MCP server is disabled' });
          return true;
        }
        const probed = await this.probeAndStoreMcpStatus(this.mcpStatusKey(directory, serverName), cfg, directory);
        this.deps.events.emit('mcp.status.changed', { server: serverName }, { directory });
        if (probed.status === 'failed') {
          res.status(502).json({ error: probed.error ?? 'Failed to connect to MCP server' });
          return true;
        }
        res.status(204).end();
        return true;
      }
      if (action === 'disconnect' || req.method === 'DELETE') {
        const cfg = collectMcpServerConfigs(directory).find((item) => item.name === serverName);
        if (!cfg) {
          res.status(404).json({ error: `MCP server ${serverName} not found` });
          return true;
        }
        this.writeMcpStatus(this.mcpStatusKey(directory, serverName), { status: 'disabled' });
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
      const rel = asNonEmptyString(body.path) ?? asNonEmptyString(req.query?.path);
      if (!rel) {
        res.status(400).json({ error: 'path is required' });
        return true;
      }
      const target = this.resolveSafePath(directory, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (Buffer.isBuffer(req.body)) {
        fs.writeFileSync(target, req.body);
      } else {
        const content = isString(body.content) ? body.content : '';
        fs.writeFileSync(target, content, 'utf8');
      }
      this.deps.events.emit('filesystem.changed', { file: target }, { directory });
      res.json({ location, data: { path: target } });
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
      const [raw, numstat] = await Promise.all([
        this.runGit(directory, ['status', '--porcelain']),
        this.runGit(directory, ['diff', 'HEAD', '-M', '--numstat']),
      ]);
      const counts = new Map<string, { additions: number; deletions: number }>();
      for (const line of (numstat ?? '').split('\n')) {
        const [addStr, delStr, rawFile] = line.split('\t');
        if (!rawFile) continue;
        const file = rawFile.includes(' => ')
          ? rawFile.replace(/\{[^{}]* => ([^{}]*)\}/, '$1').split(' => ').pop() ?? rawFile
          : rawFile;
        counts.set(file, {
          additions: Number.parseInt(addStr ?? '0', 10) || 0,
          deletions: Number.parseInt(delStr ?? '0', 10) || 0,
        });
      }
      const files: JsonObject[] = [];
      for (const line of (raw ?? '').split('\n')) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2);
        const file = line.slice(3).trim().split(' -> ').pop() ?? '';
        if (!file) continue;
        const status = code.includes('D') ? 'deleted' : (code.includes('A') || code.includes('?') ? 'added' : 'modified');
        let additions = counts.get(file)?.additions ?? 0;
        const deletions = counts.get(file)?.deletions ?? 0;
        if (code.includes('?')) {
          try {
            const content = fs.readFileSync(path.resolve(directory, file), 'utf8');
            additions = content.length === 0 ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
          } catch {
            additions = 0;
          }
        }
        files.push({ file, additions, deletions, status });
      }
      res.json({ location, data: files });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/vcs/diff') {
      const mode = asNonEmptyString(req.query?.mode) ?? 'working';
      const base = asNonEmptyString(req.query?.base) ?? undefined;
      const contextRaw = req.query?.context;
      const context = isString(contextRaw) ? Number.parseInt(contextRaw, 10) : undefined;
      const contextArgs = context !== undefined && Number.isFinite(context) && context >= 0
        ? [`--unified=${Math.floor(context)}`]
        : [];
      const range = mode === 'committed'
        ? ['HEAD~1', 'HEAD']
        : mode === 'branch' && base
          ? [`${base}...HEAD`]
          : ['HEAD'];
      const [raw, nameStatus, fullPatch] = await Promise.all([
        this.runGit(directory, ['diff', '-M', '--numstat', ...range]),
        this.runGit(directory, ['diff', '-M', '--name-status', ...range]),
        this.runGit(directory, ['diff', '-M', ...contextArgs, ...range]),
      ]);
      const patchByFile = splitGitPatch(fullPatch ?? '');
      const statusByFile = new Map<string, string>();
      for (const line of (nameStatus ?? '').split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const file = parts.length > 2 ? parts[2] : parts[1];
        if (!file) continue;
        statusByFile.set(file, parts[0]?.startsWith('A') ? 'added' : parts[0]?.startsWith('D') ? 'deleted' : 'modified');
      }
      const diffs: JsonObject[] = [];
      for (const line of (raw ?? '').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [addStr, delStr, rawFile] = trimmed.split('\t');
        if (!rawFile) continue;
        const file = rawFile.includes(' => ')
          ? rawFile.replace(/\{[^{}]* => ([^{}]*)\}/, '$1').split(' => ').pop() ?? rawFile
          : rawFile;
        diffs.push({
          file,
          patch: patchByFile.get(file) ?? '',
          additions: Number.parseInt(addStr ?? '0', 10) || 0,
          deletions: Number.parseInt(delStr ?? '0', 10) || 0,
          status: statusByFile.get(file) ?? 'modified',
        });
      }
      if (mode === 'working' && req.query?.untracked) {
        const untrackedRaw = (await this.runGit(directory, ['ls-files', '--others', '--exclude-standard'])) ?? '';
        for (const file of untrackedRaw.split('\n').map((l) => l.trim()).filter(Boolean)) {
          const patch = await execFileAsync('git', ['diff', '--no-index', ...contextArgs, '--', '/dev/null', file], { cwd: directory, maxBuffer: 64 * 1024 * 1024 })
            .then(({ stdout }) => stdout)
            .catch((error: { stdout?: string }) => error.stdout ?? '');
          diffs.push({
            file,
            patch,
            additions: patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
            deletions: 0,
            status: 'added',
          });
        }
      }
      res.json({ location, data: diffs });
      return true;
    }

    if (this.fileWatch.handleRequest(req, res, pathname, directory)) {
      return true;
    }

    if (this.deps.shellJobs.handleRequest(req, res, pathname, directory, location)) {
      return true;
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

    return false;
  }

  dispose(): void {
    this.fileWatch.dispose();
    this.deps.shellJobs.dispose();
  }
}
