import path from 'node:path';
import type { JsonObject } from '../shared/json-values.js';
import { isBoolean, isRecord, isString } from '../shared/object-guards.js';
import { AGENT_DIR, readConfigLayers } from '../opencode/config-files.js';
import { listAgentFiles } from '../opencode/agent-files.js';
import { parseMdFile } from '../opencode/markdown-files.js';
import {
  normalizePermissionAction,
  normalizePermissionRules,
  parseModelSelection,
  toAgentEntity,
} from '../opencode/config-v2.js';
import { toJsonObject, type PermissionRule, type SessionRecord, type SessionWireModelRef } from './contracts.js';
import { normalizeToolAction, wildcardMatch } from './permission-rules.js';

export type AgentTools = Map<string, boolean>;

export interface ResolvedAgent {
  id: string;
  name: string;
  description?: string | undefined;
  mode: 'primary' | 'subagent' | 'all';
  hidden: boolean;
  native: boolean;
  disabled: boolean;
  system?: string | undefined;
  instructions?: string | undefined;
  model?: SessionWireModelRef | undefined;
  color?: string | undefined;
  steps?: number | undefined;
  tools: AgentTools;
  permissions: PermissionRule[];
}

const deny = (action: string): PermissionRule => ({ action, resource: '*', effect: 'deny' });
const allow = (action: string): PermissionRule => ({ action, resource: '*', effect: 'allow' });

export const READ_ONLY_AGENT_PERMISSIONS: PermissionRule[] = [
  deny('edit'),
  deny('shell'),
  deny('subagent'),
  deny('execute'),
  deny('codemode'),
  deny('mcp__*'),
  allow('read'),
  allow('glob'),
  allow('grep'),
  allow('webfetch'),
  allow('question'),
  allow('list_mcp_resources'),
  allow('list_mcp_resource_templates'),
  allow('read_mcp_resource'),
];

const PLAN_INSTRUCTIONS = [
  'You are in Plan mode: a read-only planning agent.',
  'Explore the codebase and produce a plan. Do not edit files, run shell commands,',
  'delegate to subagents, or call MCP server tools; those tools are disabled for this agent.',
  'Ask clarifying questions with the question tool when the request is ambiguous.',
].join(' ');

const EXPLORE_INSTRUCTIONS = [
  'You are the Explore subagent: fast, read-only codebase exploration.',
  'Search and read to answer the question; do not edit files or run shell commands.',
].join(' ');

interface BuiltinAgent {
  id: string;
  name: string;
  description: string;
  mode: ResolvedAgent['mode'];
  hidden: boolean;
  instructions?: string;
  permissions: PermissionRule[];
}

const BUILTIN_AGENTS: BuiltinAgent[] = [
  { id: 'build', name: 'Build', description: 'Default coding agent with full workspace tools', mode: 'primary', hidden: false, permissions: [] },
  { id: 'plan', name: 'Plan', description: 'Read-only planning and analysis agent', mode: 'primary', hidden: false, instructions: PLAN_INSTRUCTIONS, permissions: READ_ONLY_AGENT_PERMISSIONS },
  { id: 'general', name: 'General', description: 'General-purpose subagent', mode: 'subagent', hidden: false, permissions: [] },
  { id: 'explore', name: 'Explore', description: 'Fast codebase exploration subagent', mode: 'subagent', hidden: false, instructions: EXPLORE_INSTRUCTIONS, permissions: READ_ONLY_AGENT_PERMISSIONS },
  { id: 'title', name: 'Title', description: 'Generates concise session titles', mode: 'subagent', hidden: true, permissions: [deny('*')] },
  { id: 'compaction', name: 'Compaction', description: 'Summarizes conversation history', mode: 'subagent', hidden: true, permissions: [deny('*')] },
];

const toolsMapOf = <Raw>(raw: Raw): AgentTools => {
  const out: AgentTools = new Map();
  if (!isRecord(raw)) return out;
  for (const [name, enabled] of Object.entries(raw)) {
    if (isBoolean(enabled)) out.set(normalizePermissionAction(name), enabled);
  }
  return out;
};

const instructionsOf = <Raw>(raw: Raw): string | undefined => {
  if (isString(raw) && raw.trim()) return raw;
  if (isRecord(raw) && isString(raw.selected) && raw.selected.trim()) return raw.selected;
  return undefined;
};

const applyAgentSource = (agent: ResolvedAgent, raw: JsonObject, body?: string): void => {
  const entity = toAgentEntity(raw, body);
  if (entity.disabled !== undefined) agent.disabled = entity.disabled;
  if (entity.description) agent.description = entity.description;
  if (entity.mode) agent.mode = entity.mode;
  if (entity.hidden !== undefined) agent.hidden = entity.hidden;
  if (entity.color) agent.color = entity.color;
  if (entity.steps !== undefined) agent.steps = entity.steps;
  if (entity.system?.trim()) {
    agent.system = entity.system;
    agent.instructions = undefined;
  }
  const instructions = instructionsOf(raw.instructions);
  if (instructions) agent.instructions = instructions;
  if (entity.model) {
    const parsed = parseModelSelection(entity.model);
    if (parsed) {
      agent.model = parsed.variant
        ? { providerID: parsed.providerID, id: parsed.modelID, variant: parsed.variant }
        : { providerID: parsed.providerID, id: parsed.modelID };
    }
  }
  const tools = toolsMapOf(raw.tools);
  for (const [name, enabled] of tools) {
    agent.tools.set(name, enabled);
    agent.permissions.push(enabled ? allow(name) : deny(name));
  }
  if (entity.permissions) agent.permissions.push(...entity.permissions);
  if (Array.isArray(raw.permission)) {
    agent.permissions.push(...normalizePermissionRules(raw.permission));
  }
};

export interface ResolveAgentsOptions {
  agentDirs?: ReadonlyArray<string> | undefined;
}

const defaultAgentDirs = (directory: string): string[] => [
  AGENT_DIR,
  path.join(directory, '.opencode', 'agents'),
  path.join(directory, '.opencode', 'agent'),
];

export const resolveAgents = (
  directory: string,
  options?: ResolveAgentsOptions,
): Map<string, ResolvedAgent> => {
  const agents = new Map<string, ResolvedAgent>();
  for (const builtin of BUILTIN_AGENTS) {
    const agent: ResolvedAgent = {
      id: builtin.id,
      name: builtin.name,
      description: builtin.description,
      mode: builtin.mode,
      hidden: builtin.hidden,
      native: true,
      disabled: false,
      tools: new Map(),
      permissions: builtin.permissions.map((rule) => ({ ...rule })),
    };
    if (builtin.instructions) agent.instructions = builtin.instructions;
    agents.set(builtin.id, agent);
  }

  const ensure = (id: string): ResolvedAgent => {
    const existing = agents.get(id);
    if (existing) return existing;
    const created: ResolvedAgent = {
      id,
      name: id,
      mode: 'primary',
      hidden: false,
      native: false,
      disabled: false,
      tools: new Map(),
      permissions: [],
    };
    agents.set(id, created);
    return created;
  };

  for (const dir of options?.agentDirs ?? defaultAgentDirs(directory)) {
    for (const file of listAgentFiles(dir)) {
      try {
        const { frontmatter, body } = parseMdFile(file.path);
        applyAgentSource(ensure(file.id), toJsonObject(frontmatter), body);
      } catch {
        continue;
      }
    }
  }

  try {
    const merged = readConfigLayers(directory).mergedConfig;
    const section = isRecord(merged.agents) ? merged.agents : (isRecord(merged.agent) ? merged.agent : null);
    if (section) {
      for (const [id, raw] of Object.entries(section)) {
        if (isRecord(raw)) applyAgentSource(ensure(id), raw);
      }
    }
  } catch {
    void 0;
  }

  return agents;
};

export const resolveAgent = (
  directory: string,
  agentID: string,
  options?: ResolveAgentsOptions,
): ResolvedAgent => {
  const agents = resolveAgents(directory, options);
  const agent = agents.get(agentID) ?? agents.get(agentID.toLowerCase());
  if (!agent) {
    return {
      id: agentID,
      name: agentID,
      mode: 'primary',
      hidden: false,
      native: false,
      disabled: false,
      tools: new Map(),
      permissions: [],
    };
  }
  if (agent.disabled) {
    return { ...agent, permissions: [...agent.permissions, deny('*')] };
  }
  return agent;
};

export const listResolvedAgents = (
  directory: string,
  options?: ResolveAgentsOptions,
): ResolvedAgent[] => Array.from(resolveAgents(directory, options).values()).filter((agent) => !agent.disabled);

export const agentToWire = (agent: ResolvedAgent): JsonObject => {
  const wire: JsonObject = {
    id: agent.id,
    name: agent.name,
    mode: agent.mode,
    hidden: agent.hidden,
    request: { settings: {}, headers: {}, body: {} },
    permissions: agent.permissions.map((rule) => ({ ...rule })),
  };
  if (agent.native) wire.native = true;
  if (agent.description) wire.description = agent.description;
  if (agent.system) wire.system = agent.system;
  if (agent.instructions) wire.instructions = agent.instructions;
  if (agent.color) wire.color = agent.color;
  if (agent.steps !== undefined) wire.steps = agent.steps;
  if (agent.model) {
    const model: JsonObject = { providerID: agent.model.providerID, id: agent.model.id };
    if (agent.model.variant) model.variant = agent.model.variant;
    wire.model = model;
  }
  return wire;
};

export const agentDisablesTool = (agent: ResolvedAgent, toolName: string): boolean => {
  const action = normalizeToolAction(toolName);
  let disabled = false;
  for (const rule of agent.permissions) {
    if (rule.resource !== '*') continue;
    if (wildcardMatch(rule.action, action) || wildcardMatch(rule.action, toolName)) {
      disabled = rule.effect === 'deny';
    }
  }
  return disabled;
};

export const filterToolsForAgent = (
  agent: ResolvedAgent,
  toolNames: ReadonlyArray<string>,
): string[] => toolNames.filter((name) => !agentDisablesTool(agent, name));

export interface AgentToolSession {
  session: {
    getActiveToolNames: () => string[];
    getAllTools: () => Array<{ name: string }>;
    setActiveToolsByName: (toolNames: string[]) => void;
  };
  sessionManager: { appendCustomEntry: (type: string, data: JsonObject) => void };
  agentRemovedTools: Set<string>;
}

export const applyAgentToolsToSession = (live: AgentToolSession, agent: ResolvedAgent): void => {
  const active = live.session.getActiveToolNames();
  const desired = active.filter((name) => !agentDisablesTool(agent, name));
  for (const name of active) {
    if (agentDisablesTool(agent, name)) live.agentRemovedTools.add(name);
  }
  const registered = new Set(live.session.getAllTools().map((tool) => tool.name));
  for (const name of Array.from(live.agentRemovedTools)) {
    if (!agentDisablesTool(agent, name)) {
      live.agentRemovedTools.delete(name);
      if (registered.has(name) && !desired.includes(name)) desired.push(name);
    }
  }
  if (desired.length !== active.length || desired.some((name, index) => name !== active[index])) {
    live.session.setActiveToolsByName(desired);
  }
};

export interface SwitchSessionAgentDeps {
  record: SessionRecord;
  agent: string;
  live?: AgentToolSession | undefined;
  persistIndex: () => void;
  emitSelected: (previous: string) => void;
  switchModel: (model: SessionWireModelRef) => Promise<void>;
}

export const switchSessionAgent = async (deps: SwitchSessionAgentDeps): Promise<void> => {
  const { record, agent } = deps;
  const previous = record.agent;
  record.agent = agent;
  record.time.updated = Date.now();
  deps.persistIndex();
  deps.live?.sessionManager.appendCustomEntry('openchamber-agent', { agent });
  deps.emitSelected(previous);
  const resolved = resolveAgent(record.directory, agent);
  if (deps.live) applyAgentToolsToSession(deps.live, resolved);
  const model = resolved.model;
  if (model && (record.model?.providerID !== model.providerID || record.model?.id !== model.id || record.model?.variant !== model.variant)) {
    await deps.switchModel(model);
  }
};
