import path from 'node:path';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import type { PermissionRule } from './contracts.js';

export const permissionRejectionReason = (message: string): string =>
  JSON.stringify({ error: { type: 'permission.rejected', message }, content: [] });

export const normalizeToolAction = (toolName: string): string => {
  if (toolName === 'bash') return 'shell';
  if (toolName === 'write' || toolName === 'patch') return 'edit';
  if (toolName === 'find') return 'glob';
  if (toolName === 'task') return 'subagent';
  return toolName;
};

export const extractToolResource = (toolName: string, input: JsonObject): string => {
  if (toolName === 'bash' || toolName === 'shell') {
    return asNonEmptyString(input.command) ?? '*';
  }
  if (toolName === 'webfetch') {
    return asNonEmptyString(input.url) ?? '*';
  }
  if (toolName === 'websearch') {
    return asNonEmptyString(input.query) ?? '*';
  }
  const filePath = asNonEmptyString(input.path ?? input.filePath ?? input.file);
  if (filePath) return filePath;
  const pattern = asNonEmptyString(input.pattern);
  if (pattern) return pattern;
  const action = asNonEmptyString(input.action);
  if (action) return action;
  return '*';
};

export const wildcardMatch = (pattern: string, value: string): boolean => {
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__PI_GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__PI_GLOBSTAR__/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
};

export const resourceMatchesPattern = (pattern: string, resource: string, directory: string): boolean => {
  if (wildcardMatch(pattern, resource)) return true;
  if (!pattern.includes('/') && !pattern.includes('\\')) {
    if (wildcardMatch(pattern, path.basename(resource))) return true;
  }
  const rel = path.relative(directory, resource);
  if (rel && !rel.startsWith('..') && wildcardMatch(pattern, rel)) return true;
  return false;
};

export const extractConfigPermissionRules = <Raw>(rawPerm: Raw): PermissionRule[] => {
  if (!isRecord(rawPerm)) return [];
  const rules: PermissionRule[] = [];
  for (const [action, spec] of Object.entries(rawPerm)) {
    if (spec === 'allow' || spec === 'deny' || spec === 'ask') {
      rules.push({ action, resource: '*', effect: spec });
    } else if (isRecord(spec)) {
      for (const [resource, effect] of Object.entries(spec)) {
        if (effect === 'allow' || effect === 'deny' || effect === 'ask') {
          rules.push({ action, resource, effect });
        }
      }
    }
  }
  return rules;
};

export const readConfiguredPermissionRules = (directory: string): PermissionRule[] => {
  const rules: PermissionRule[] = [];
  try {
    const layers = readConfigLayers(directory);
    if (isRecord(layers.mergedConfig)) {
      rules.push(...extractConfigPermissionRules(layers.mergedConfig.permission));
      rules.push(...extractConfigPermissionRules(layers.mergedConfig.permissions));
    }
  } catch {
    void 0;
  }
  const envRaw = process.env.OPENCODE_CONFIG_CONTENT?.trim();
  if (envRaw) {
    try {
      const parsed = JSON.parse(envRaw);
      if (isRecord(parsed)) {
        rules.push(...extractConfigPermissionRules(parsed.permission));
        rules.push(...extractConfigPermissionRules(parsed.permissions));
      }
    } catch {
      void 0;
    }
  }
  return rules;
};
