import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { COMMAND_DIR, SKILL_DIR, readConfigLayers } from '../opencode/config-files.js';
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
import { collectMcpServerConfigs } from './mcp-probe.js';
import { agentToWire, listResolvedAgents } from './agents.js';
import { fetchMcpResourceCatalog, McpConnectionState } from './mcp-runtime.js';
import { handlePluginAndWebSearchRequest } from './plugin-websearch-routes.js';
import { splitGitPatch } from './snapshots.js';
import type { PiModelsAndAuthRuntime } from './models-and-auth.js';
import type { PiSessionRuntime } from './session-runtime.js';
import type { ShellJobsRuntime } from './shell-jobs.js';
import { listReferences } from './config-parity.js';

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
  mcpState?: McpConnectionState | undefined;
}

export class PiResourcesHandler {
  private readonly deps: PiResourcesDependencies;
  private readonly mcpState: McpConnectionState;
  private readonly projectOverrides = new Map<string, JsonObject>();
  private readonly fileWatch: PiFileWatchRuntime;

  constructor(deps: PiResourcesDependencies) {
    this.deps = deps;
    this.mcpState = deps.mcpState ?? new McpConnectionState();
    this.fileWatch = new PiFileWatchRuntime(deps.events);
  }

  private resolveSafePath(directory: string, rawPath: string): string {
    const decoded = rawPath.trim();
    if (path.isAbsolute(decoded)) return path.resolve(decoded);
    return path.resolve(directory, decoded);
  }

  private listAgents(directory: string): JsonObject[] {
    return listResolvedAgents(directory).map(agentToWire);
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

  private async listMcpServers(directory: string): Promise<JsonObject[]> {
    const configs = collectMcpServerConfigs(directory);
    const out: JsonObject[] = [];
    for (const cfg of configs) {
      if (cfg.disabled || cfg.policyDenied) {
        this.mcpState.write(directory, cfg.name, { status: 'disabled' });
        out.push({ name: cfg.name, status: { status: 'disabled' } });
        continue;
      }
      const existing = this.mcpState.get(directory, cfg.name);
      if (existing && existing.status === 'disabled') {
        out.push({ name: cfg.name, status: { status: 'disabled' } });
        continue;
      }
      const probed = await this.mcpState.probeAndStore(directory, cfg);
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
      this.mcpState.clear();
      await this.deps.models.syncConfigProviders(directory);
      this.deps.events.emit('config.updated', {}, { directory });
      this.deps.events.emit('reference.updated', {}, { directory });
      void this.deps.models.refreshCatalog(directory).catch(() => {});
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/pty') {
      res.json({ location, data: [] });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/reference') {
      res.json({ location, data: listReferences(directory, this.deps.agentDir) });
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

    if (req.method === 'GET' && pathname === '/api/config') {
      res.json(this.listConfigEntries(directory));
      return true;
    }

    if (req.method === 'PATCH' && pathname === '/api/experimental/config') {
      this.mcpState.clear();
      await this.deps.models.syncConfigProviders(directory);
      this.deps.events.emit('config.updated', {}, { directory });
      this.deps.events.emit('reference.updated', {}, { directory });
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
      res.json({ location, data: await fetchMcpResourceCatalog(directory, this.mcpState) });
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
        const probed = await this.mcpState.probeAndStore(directory, cfg);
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
        this.mcpState.write(directory, serverName, { status: 'disabled' });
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

    if (await handlePluginAndWebSearchRequest(req, res, pathname, directory, location, {
      authPath: this.deps.models.authPath,
      events: this.deps.events,
    })) {
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/experimental/usage/limits') {
      res.json({ location, data: await this.deps.models.usageLimits() });
      return true;
    }

    return false;
  }

  dispose(): void {
    this.fileWatch.dispose();
    this.deps.shellJobs.dispose();
  }
}
