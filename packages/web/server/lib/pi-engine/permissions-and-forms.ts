import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';
import {
  buildLocationInfo,
  nextEngineId,
  projectIdForDirectory,
  resolveDirectoryFromRequest,
  toJsonObject,
  type PermissionRule,
  type PiToolExecutor,
} from './contracts.js';
import type { PiEventHub } from './events.js';

export interface SavedPermissionRule {
  id: string;
  projectID: string;
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

interface PendingPermissionEntry {
  id: string;
  sessionID: string;
  directory: string;
  action: string;
  resources: string[];
  save: string[];
  metadata?: JsonObject | undefined;
  message?: string | undefined;
  resolve: (result: { allowed: boolean; reason?: string | undefined }) => void;
}

interface StoredFormEntry {
  id: string;
  sessionID: string;
  directory: string;
  title: string;
  metadata?: JsonObject | undefined;
  fields: JsonObject[];
  state:
    | { status: 'pending' }
    | { status: 'answered'; answer: JsonObject }
    | { status: 'cancelled'; message?: string | undefined };
  resolve?: ((answer: JsonObject) => void) | undefined;
  reject?: ((error: Error) => void) | undefined;
}

interface CustomToolSpec {
  name: string;
  label: string;
  description: string;
  parameters: JsonObject;
  executor: PiToolExecutor;
}

const normalizeToolAction = (toolName: string): string => {
  if (toolName === 'bash') return 'shell';
  if (toolName === 'write' || toolName === 'patch') return 'edit';
  if (toolName === 'find') return 'glob';
  return toolName;
};

const extractToolResource = (toolName: string, input: JsonObject): string => {
  if (toolName === 'bash' || toolName === 'shell') {
    return asNonEmptyString(input.command) ?? '*';
  }
  if (toolName === 'webfetch') {
    return asNonEmptyString(input.url) ?? '*';
  }
  const filePath = asNonEmptyString(input.path ?? input.filePath ?? input.file);
  if (filePath) return filePath;
  const pattern = asNonEmptyString(input.pattern);
  if (pattern) return pattern;
  const action = asNonEmptyString(input.action);
  if (action) return action;
  return '*';
};

const wildcardMatch = (pattern: string, value: string): boolean => {
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__PI_GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__PI_GLOBSTAR__/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
};

const resourceMatchesPattern = (pattern: string, resource: string, directory: string): boolean => {
  if (wildcardMatch(pattern, resource)) return true;
  if (!pattern.includes('/') && !pattern.includes('\\')) {
    if (wildcardMatch(pattern, path.basename(resource))) return true;
  }
  const rel = path.relative(directory, resource);
  if (rel && !rel.startsWith('..') && wildcardMatch(pattern, rel)) return true;
  return false;
};

const extractConfigPermissionRules = <Raw>(rawPerm: Raw): PermissionRule[] => {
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

const readConfiguredPermissionRules = (directory: string): PermissionRule[] => {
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

export class PiPermissionsAndForms {
  private readonly storeFile: string;
  private readonly defaultDirectory: string;
  private readonly events: PiEventHub;
  private readonly savedRules = new Map<string, SavedPermissionRule>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly forms = new Map<string, StoredFormEntry>();
  private readonly customTools = new Map<string, CustomToolSpec>();

  constructor(options: { agentDir: string; defaultDirectory: string; events: PiEventHub }) {
    this.storeFile = path.join(options.agentDir, 'openchamber-permissions.json');
    this.defaultDirectory = options.defaultDirectory;
    this.events = options.events;
    this.loadSavedRules();
  }

  private loadSavedRules(): void {
    try {
      if (!fs.existsSync(this.storeFile)) return;
      const raw = fs.readFileSync(this.storeFile, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!isRecord(item)) continue;
        const id = asNonEmptyString(item.id);
        const projectID = asNonEmptyString(item.projectID);
        const action = asNonEmptyString(item.action);
        const resource = asNonEmptyString(item.resource);
        const effect = item.effect;
        if (id && projectID && action && resource && (effect === 'allow' || effect === 'deny' || effect === 'ask')) {
          this.savedRules.set(id, { id, projectID, action, resource, effect });
        }
      }
    } catch {
      return;
    }
  }

  private persistSavedRules(): void {
    try {
      fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
      fs.writeFileSync(this.storeFile, JSON.stringify(Array.from(this.savedRules.values()), null, 2));
    } catch {
      return;
    }
  }

  registerCustomTool(spec: CustomToolSpec): void {
    this.customTools.set(spec.name, spec);
  }

  evaluatePermission(
    action: string,
    resource: string,
    directory: string,
    sessionRules: ReadonlyArray<PermissionRule>,
  ): 'allow' | 'deny' | 'ask' {
    const projectID = projectIdForDirectory(directory);
    let effect: 'allow' | 'deny' | 'ask' = 'allow';
    for (const rule of readConfiguredPermissionRules(directory)) {
      if (wildcardMatch(rule.action, action) && resourceMatchesPattern(rule.resource, resource, directory)) {
        effect = rule.effect;
      }
    }
    for (const rule of sessionRules) {
      if (wildcardMatch(rule.action, action) && resourceMatchesPattern(rule.resource, resource, directory)) {
        effect = rule.effect;
      }
    }
    for (const rule of this.savedRules.values()) {
      if (rule.projectID !== projectID) continue;
      if (wildcardMatch(rule.action, action) && resourceMatchesPattern(rule.resource, resource, directory)) {
        effect = rule.effect;
      }
    }
    return effect;
  }

  createExtensionFactory(
    sessionID: string,
    directory: string,
    getRules: () => ReadonlyArray<PermissionRule>,
    getSystemInstructions?: () => string | null,
  ): ExtensionFactory {
    return (api: ExtensionAPI) => {
      api.on('before_provider_headers', (event) => {
        event.headers['x-opencode-session-id'] = sessionID;
      });

      if (getSystemInstructions) {
        api.on('before_agent_start', (event) => {
          const extra = getSystemInstructions();
          if (!extra) return undefined;
          return { systemPrompt: `${event.systemPrompt}\n\n${extra}` };
        });
      }

      api.on('tool_call', async (event) => {
        const inputObj = toJsonObject(event.input);
        const action = normalizeToolAction(event.toolName);
        const resource = extractToolResource(event.toolName, inputObj);
        const decision = this.evaluatePermission(action, resource, directory, getRules());
        if (decision === 'allow') return undefined;
        if (decision === 'deny') {
          return { block: true, reason: `Permission denied for ${action} (${resource})` };
        }

        const requestID = nextEngineId('perm');
        const asked = await new Promise<{ allowed: boolean; reason?: string | undefined }>((resolve) => {
          const entry: PendingPermissionEntry = {
            id: requestID,
            sessionID,
            directory,
            action,
            resources: [resource],
            save: [resource],
            metadata: { toolName: event.toolName, input: inputObj },
            message: `Allow ${action} on ${resource}?`,
            resolve,
          };
          this.pendingPermissions.set(requestID, entry);
          this.events.emit(
            'permission.asked',
            {
              id: requestID,
              sessionID,
              action,
              resources: entry.resources,
              save: entry.save,
              metadata: entry.metadata ?? {},
              message: entry.message ?? '',
            },
            { directory },
          );
        });

        if (!asked.allowed) {
          return { block: true, reason: asked.reason ?? 'Permission rejected by user' };
        }
        return undefined;
      });

      const questionParams: JsonObject = {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short form title' },
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                key: { type: 'string' },
                question: { type: 'string' },
                title: { type: 'string' },
                options: { type: 'array', items: { type: 'object' } },
              },
            },
          },
        },
        required: ['questions'],
      };

      const registerParameterizedTool = (
        name: string,
        label: string,
        description: string,
        parameters: JsonObject,
        run: (toolCallId: string, params: JsonObject) => Promise<{ content: Array<{ type: 'text'; text: string }>; details: JsonObject }>,
      ) => {
        const schemaParam: Parameters<ExtensionAPI['registerTool']>[0]['parameters'] = JSON.parse(
          JSON.stringify(parameters),
        );
        const toolDef: Parameters<ExtensionAPI['registerTool']>[0] = {
          name,
          label,
          description,
          parameters: schemaParam,
          execute: async (toolCallId, params) => run(toolCallId, toJsonObject(params)),
        };
        api.registerTool(toolDef);
      };

      registerParameterizedTool(
        'question',
        'Ask User Question',
        'Ask the user structured questions through an interactive form and await their response.',
        questionParams,
        async (toolCallId, params) => {
          const title = asNonEmptyString(params.title) ?? 'Question';
          const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
          const fields: JsonObject[] = [];
          for (let idx = 0; idx < rawQuestions.length; idx++) {
            const q = rawQuestions[idx];
            if (!isRecord(q)) continue;
            const key = asNonEmptyString(q.key ?? q.id) ?? `q_${idx + 1}`;
            const options: JsonObject[] = [];
            if (Array.isArray(q.options)) {
              for (const opt of q.options) {
                if (!isRecord(opt)) continue;
                const label = asNonEmptyString(opt.label ?? opt.value) ?? '';
                if (!label) continue;
                const optObj: JsonObject = {
                  value: asNonEmptyString(opt.value ?? opt.label) ?? label,
                  label,
                };
                const optDesc = asNonEmptyString(opt.description);
                if (optDesc) optObj.description = optDesc;
                options.push(optObj);
              }
            }
            const field: JsonObject = {
              key,
              type: 'string',
              title: asNonEmptyString(q.title ?? q.question ?? q.header) ?? key,
            };
            const desc = asNonEmptyString(q.description);
            if (desc) field.description = desc;
            if (options.length > 0) field.options = options;
            fields.push(field);
          }

          if (fields.length === 0) {
            fields.push({ key: 'answer', type: 'string', title });
          }

          const answer = await this.createAndAwaitForm(sessionID, directory, title, fields, { callID: toolCallId });
          return {
            content: [{ type: 'text', text: JSON.stringify(answer) }],
            details: answer,
          };
        },
      );

      for (const custom of this.customTools.values()) {
        registerParameterizedTool(
          custom.name,
          custom.label,
          custom.description,
          custom.parameters,
          async (toolCallId, params) => {
            const result = await custom.executor(params, {
              sessionID,
              directory,
              callID: toolCallId,
            });
            const text = isString(result)
              ? result
              : (isRecord(result) && isString(result.output) ? result.output : JSON.stringify(result));
            const details = isRecord(result)
              ? (isRecord(result.metadata) ? toJsonObject(result.metadata) : toJsonObject(result))
              : { result };
            return {
              content: [{ type: 'text', text }],
              details,
            };
          },
        );
      }
    };
  }

  private createAndAwaitForm(
    sessionID: string,
    directory: string,
    title: string,
    fields: JsonObject[],
    metadata?: JsonObject,
  ): Promise<JsonObject> {
    const id = nextEngineId('frm');
    return new Promise<JsonObject>((resolve, reject) => {
      const form: StoredFormEntry = {
        id,
        sessionID,
        directory,
        title,
        metadata,
        fields,
        state: { status: 'pending' },
        resolve,
        reject,
      };
      this.forms.set(id, form);
      this.events.emit(
        'form.created',
        { form: this.toWireFormInfo(form) },
        { directory },
      );
    });
  }

  private toWirePermissionRequest(entry: PendingPermissionEntry): JsonObject {
    const out: JsonObject = {
      id: entry.id,
      sessionID: entry.sessionID,
      action: entry.action,
      resources: entry.resources,
      save: entry.save,
    };
    if (entry.metadata) out.metadata = entry.metadata;
    if (entry.message) out.message = entry.message;
    return out;
  }

  private toWireFormInfo(entry: StoredFormEntry): JsonObject {
    const out: JsonObject = {
      id: entry.id,
      sessionID: entry.sessionID,
      title: entry.title,
      fields: entry.fields,
    };
    if (entry.metadata) out.metadata = entry.metadata;
    return out;
  }

  private toWireFormDetail(entry: StoredFormEntry): JsonObject {
    const out = this.toWireFormInfo(entry);
    if (entry.state.status === 'pending') {
      out.state = { status: 'pending' };
    } else if (entry.state.status === 'answered') {
      out.state = { status: 'answered', answer: entry.state.answer };
    } else {
      const cancelled: JsonObject = { status: 'cancelled' };
      if (entry.state.message) cancelled.message = entry.state.message;
      out.state = cancelled;
    }
    return out;
  }

  replyPermission(
    sessionID: string,
    requestID: string,
    decision: 'once' | 'always' | 'reject',
    message?: string,
  ): boolean {
    const entry = this.pendingPermissions.get(requestID);
    if (!entry || entry.sessionID !== sessionID) return false;
    this.pendingPermissions.delete(requestID);

    if (decision === 'always') {
      const projectID = projectIdForDirectory(entry.directory);
      for (const resource of entry.save.length > 0 ? entry.save : entry.resources) {
        const ruleID = nextEngineId('prm');
        this.savedRules.set(ruleID, {
          id: ruleID,
          projectID,
          action: entry.action,
          resource,
          effect: 'allow',
        });
      }
      this.persistSavedRules();
    }

    this.events.emit(
      'permission.replied',
      { sessionID, requestID, reply: decision },
      { directory: entry.directory },
    );
    entry.resolve({
      allowed: decision !== 'reject',
      reason: decision === 'reject' ? (message ?? 'Rejected by user') : undefined,
    });
    return true;
  }

  replyForm(sessionID: string, formID: string, answer: JsonObject): boolean {
    const form = this.forms.get(formID);
    if (!form || form.sessionID !== sessionID || form.state.status !== 'pending') return false;
    form.state = { status: 'answered', answer };
    this.events.emit(
      'form.replied',
      { id: formID, sessionID, answer },
      { directory: form.directory },
    );
    form.resolve?.(answer);
    form.resolve = undefined;
    form.reject = undefined;
    return true;
  }

  cancelForm(sessionID: string, formID: string, message?: string): boolean {
    const form = this.forms.get(formID);
    if (!form || form.sessionID !== sessionID) return false;
    if (form.state.status === 'pending') {
      const cancelMsg = message ?? 'The user dismissed this question';
      form.state = { status: 'cancelled', message: cancelMsg };
      this.events.emit('form.cancelled', { id: formID, sessionID }, { directory: form.directory });
      form.reject?.(new Error(cancelMsg));
      form.resolve = undefined;
      form.reject = undefined;
    }
    return true;
  }

  rejectPendingForSession(sessionID: string): void {
    for (const [id, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.sessionID !== sessionID) continue;
      this.pendingPermissions.delete(id);
      this.events.emit(
        'permission.replied',
        { sessionID, requestID: id, reply: 'reject' },
        { directory: entry.directory },
      );
      entry.resolve({ allowed: false, reason: 'Session interrupted' });
    }
    for (const form of this.forms.values()) {
      if (form.sessionID === sessionID && form.state.status === 'pending') {
        this.cancelForm(sessionID, form.id, 'Session interrupted');
      }
    }
  }

  async handleRequest(req: Request, res: Response, pathname: string): Promise<boolean> {
    const directory = resolveDirectoryFromRequest(req, this.defaultDirectory);
    const location = { directory: buildLocationInfo(directory).directory };

    if (req.method === 'GET' && pathname === '/api/permission/request') {
      const items = Array.from(this.pendingPermissions.values())
        .map((entry) => this.toWirePermissionRequest(entry));
      res.json({ location, data: items });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/permission/saved') {
      const items = Array.from(this.savedRules.values()).map((r) => ({
        id: r.id,
        projectID: r.projectID,
        action: r.action,
        resource: r.resource,
        effect: r.effect,
      }));
      res.json({ location, data: items });
      return true;
    }

    const savedMatch = pathname.match(/^\/api\/permission\/saved\/([^/]+)$/);
    if (savedMatch) {
      const id = decodeURIComponent(savedMatch[1] ?? '');
      const existing = this.savedRules.get(id);
      if (req.method === 'PATCH') {
        if (!existing) {
          res.status(404).json({ error: 'Saved rule not found' });
          return true;
        }
        const body = isRecord(req.body) ? req.body : {};
        if (body.effect === 'allow' || body.effect === 'deny' || body.effect === 'ask') {
          existing.effect = body.effect;
        }
        if (isString(body.resource) && body.resource.trim()) {
          existing.resource = body.resource.trim();
        }
        this.persistSavedRules();
        res.json({
          location,
          data: {
            id: existing.id,
            projectID: existing.projectID,
            action: existing.action,
            resource: existing.resource,
            effect: existing.effect,
          },
        });
        return true;
      }
      if (req.method === 'DELETE') {
        this.savedRules.delete(id);
        this.persistSavedRules();
        res.status(204).end();
        return true;
      }
    }

    const sessionPermListMatch = pathname.match(/^\/api\/session\/([^/]+)\/permission$/);
    if (sessionPermListMatch) {
      const sessionID = decodeURIComponent(sessionPermListMatch[1] ?? '');
      if (req.method === 'GET') {
        const items = Array.from(this.pendingPermissions.values())
          .filter((entry) => entry.sessionID === sessionID)
          .map((entry) => this.toWirePermissionRequest(entry));
        res.json({ location, data: items });
        return true;
      }
      if (req.method === 'POST') {
        const body = isRecord(req.body) ? req.body : {};
        const requestID = nextEngineId('perm');
        const entry: PendingPermissionEntry = {
          id: requestID,
          sessionID,
          directory,
          action: asNonEmptyString(body.action) ?? 'tool',
          resources: Array.isArray(body.resources) ? body.resources.filter(isString) : ['*'],
          save: Array.isArray(body.save) ? body.save.filter(isString) : [],
          metadata: isRecord(body.metadata) ? toJsonObject(body.metadata) : undefined,
          message: asNonEmptyString(body.message) ?? undefined,
          resolve: () => {},
        };
        this.pendingPermissions.set(requestID, entry);
        const wire = this.toWirePermissionRequest(entry);
        this.events.emit('permission.asked', wire, { directory });
        res.json({ location, data: wire });
        return true;
      }
    }

    const sessionPermItemMatch = pathname.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)$/);
    if (req.method === 'GET' && sessionPermItemMatch) {
      const sessionID = decodeURIComponent(sessionPermItemMatch[1] ?? '');
      const requestID = decodeURIComponent(sessionPermItemMatch[2] ?? '');
      const entry = this.pendingPermissions.get(requestID);
      if (!entry || entry.sessionID !== sessionID) {
        res.status(404).json({ error: 'Permission request not found' });
        return true;
      }
      res.json({ location, data: this.toWirePermissionRequest(entry) });
      return true;
    }

    const sessionPermReplyMatch = pathname.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/);
    if (req.method === 'POST' && sessionPermReplyMatch) {
      const sessionID = decodeURIComponent(sessionPermReplyMatch[1] ?? '');
      const requestID = decodeURIComponent(sessionPermReplyMatch[2] ?? '');
      const body = isRecord(req.body) ? req.body : {};
      const decision = body.decision ?? body.reply;
      if (decision !== 'once' && decision !== 'always' && decision !== 'reject') {
        res.status(400).json({ error: 'decision must be once, always, or reject' });
        return true;
      }
      const note = asNonEmptyString(body.message) ?? asNonEmptyString(body.reason) ?? undefined;
      const ok = this.replyPermission(sessionID, requestID, decision, note);
      if (!ok) {
        res.status(404).json({ error: 'Permission request not found' });
        return true;
      }
      res.status(204).end();
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/form') {
      const items = Array.from(this.forms.values())
        .filter((form) => form.state.status === 'pending')
        .map((form) => this.toWireFormInfo(form));
      res.json({ location, data: items });
      return true;
    }

    const sessionFormListMatch = pathname.match(/^\/api\/session\/([^/]+)\/form$/);
    if (sessionFormListMatch) {
      const sessionID = decodeURIComponent(sessionFormListMatch[1] ?? '');
      if (req.method === 'GET') {
        const items = Array.from(this.forms.values())
          .filter((form) => form.sessionID === sessionID && form.state.status === 'pending')
          .map((form) => this.toWireFormInfo(form));
        res.json({ location, data: items });
        return true;
      }
      if (req.method === 'POST') {
        const body = isRecord(req.body) ? req.body : {};
        const formID = nextEngineId('frm');
        const fields = Array.isArray(body.fields) ? body.fields.filter(isRecord).map(toJsonObject) : [];
        const entry: StoredFormEntry = {
          id: formID,
          sessionID,
          directory,
          title: asNonEmptyString(body.title) ?? 'Form',
          metadata: isRecord(body.metadata) ? toJsonObject(body.metadata) : undefined,
          fields,
          state: { status: 'pending' },
        };
        this.forms.set(formID, entry);
        const info = this.toWireFormInfo(entry);
        this.events.emit('form.created', { form: info }, { directory });
        res.json({ location, data: info });
        return true;
      }
    }

    const sessionFormReplyMatch = pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/);
    if (req.method === 'POST' && sessionFormReplyMatch) {
      const sessionID = decodeURIComponent(sessionFormReplyMatch[1] ?? '');
      const formID = decodeURIComponent(sessionFormReplyMatch[2] ?? '');
      const body = isRecord(req.body) ? req.body : {};
      const answer = isRecord(body.answer) ? toJsonObject(body.answer) : toJsonObject(body);
      if (!this.replyForm(sessionID, formID, answer)) {
        res.status(404).json({ error: 'Pending form not found' });
        return true;
      }
      res.status(204).end();
      return true;
    }

    const sessionFormCancelMatch = pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && sessionFormCancelMatch) {
      const sessionID = decodeURIComponent(sessionFormCancelMatch[1] ?? '');
      const formID = decodeURIComponent(sessionFormCancelMatch[2] ?? '');
      if (!this.cancelForm(sessionID, formID)) {
        res.status(404).json({ error: 'Form not found' });
        return true;
      }
      res.status(204).end();
      return true;
    }

    const sessionFormItemMatch = pathname.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)$/);
    if (sessionFormItemMatch) {
      const sessionID = decodeURIComponent(sessionFormItemMatch[1] ?? '');
      const formID = decodeURIComponent(sessionFormItemMatch[2] ?? '');
      if (req.method === 'GET') {
        const form = this.forms.get(formID);
        if (!form || form.sessionID !== sessionID) {
          res.status(404).json({ error: 'Form not found' });
          return true;
        }
        res.json({ location, data: this.toWireFormDetail(form) });
        return true;
      }
      if (req.method === 'DELETE') {
        if (!this.cancelForm(sessionID, formID)) {
          res.status(404).json({ error: 'Form not found' });
          return true;
        }
        res.status(204).end();
        return true;
      }
    }

    return false;
  }
}
