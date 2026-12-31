import { afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isRecord, isString } from '../shared/object-guards.js';
import type { JsonObject } from '../shared/json-values.js';
import { startPiEngineServer } from './index.js';
import { agentDisablesTool, agentToWire, listResolvedAgents, resolveAgent } from './agents.js';
import { PiEventHub } from './events.js';
import { PiPermissionsAndForms } from './permissions-and-forms.js';
import { projectIdForDirectory } from './contracts.js';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const MCP_STDIO_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'echo', version: '1.0.0' } });
  } else if (msg.method === 'tools/list') {
    reply({ tools: [{ name: 'echo_text', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] });
  } else if (msg.method === 'tools/call') {
    reply({ content: [{ type: 'text', text: 'echo:' + (msg.params.arguments.text ?? '') }] });
  } else if (msg.method === 'resources/list') {
    reply({ resources: [{ uri: 'echo://hello', name: 'Hello', description: 'A greeting', mimeType: 'text/plain' }] });
  } else if (msg.method === 'resources/templates/list') {
    reply({ resourceTemplates: [{ uriTemplate: 'echo://{name}', name: 'Echo template', mimeType: 'text/plain' }] });
  } else if (msg.method === 'resources/read') {
    reply({ contents: [{ uri: msg.params.uri, mimeType: 'text/plain', text: 'hello resource' }] });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
});
`;

interface CapturedLlmRequest {
  system: string;
  toolNames: string[];
  toolResults: string[];
}

const startFakeLlm = async (): Promise<{
  url: string;
  requests: CapturedLlmRequest[];
  close: () => void;
}> => {
  const requests: CapturedLlmRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed: unknown = JSON.parse(body);
      const messages = isRecord(parsed) && Array.isArray(parsed.messages) ? parsed.messages : [];
      const tools = isRecord(parsed) && Array.isArray(parsed.tools) ? parsed.tools : [];
      const system = messages
        .filter(isRecord)
        .filter((m) => m.role === 'system')
        .map((m) => (isString(m.content) ? m.content : ''))
        .join('\n');
      const toolResults = messages
        .filter(isRecord)
        .filter((m) => m.role === 'tool')
        .map((m) => (isString(m.content) ? m.content : JSON.stringify(m.content)));
      requests.push({
        system,
        toolNames: tools.filter(isRecord).map((t) => {
          const fn = isRecord(t.function) ? t.function : {};
          return isString(fn.name) ? fn.name : '';
        }),
        toolResults,
      });
      const lastUser = [...messages].filter(isRecord).reverse().find((m) => m.role === 'user');
      const lastUserText = isString(lastUser?.content)
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.filter(isRecord).map((part) => (isString(part.text) ? part.text : '')).join(' ')
          : '';
      const wantsEcho = lastUserText.includes('use echo');
      const chunk = (delta: JsonObject, finish: string | null) => `data: ${JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fake-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (wantsEcho && toolResults.length === 0) {
        res.write(chunk({
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call_echo_1',
            type: 'function',
            function: { name: 'mcp__echo__echo_text', arguments: '{"text":"hi"}' },
          }],
        }, null));
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: 'done' }, null));
        res.write(chunk({}, 'stop'));
      }
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fake-model',
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = isRecord(addr) ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => server.close(),
  };
};

describe('agent resolution', () => {
  test('Plan and Explore are read-only; custom markdown and config agents merge prompt, model, tools, permissions', () => {
    const workDir = makeTempDir('oc-pi-agents-work-');
    const agentDirs = [path.join(workDir, '.opencode', 'agents')];
    fs.mkdirSync(agentDirs[0] ?? '', { recursive: true });
    fs.writeFileSync(path.join(agentDirs[0] ?? '', 'reviewer.md'), [
      '---',
      'description: Reviews code',
      'mode: subagent',
      'model: fake/fake-model',
      'tools:',
      '  edit: false',
      'permission:',
      '  shell: deny',
      '---',
      'You review code and never edit it.',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(workDir, 'opencode.json'), JSON.stringify({
      agents: {
        reviewer: { model: 'fake/other-model#high' },
        ghost: { disabled: true },
      },
    }));

    const plan = resolveAgent(workDir, 'plan', { agentDirs });
    for (const tool of ['edit', 'write', 'patch', 'shell', 'bash', 'subagent', 'execute', 'mcp__echo__echo_text']) {
      expect(agentDisablesTool(plan, tool), tool).toBe(true);
    }
    for (const tool of ['read', 'grep', 'glob', 'question', 'webfetch', 'read_mcp_resource']) {
      expect(agentDisablesTool(plan, tool), tool).toBe(false);
    }
    expect(plan.instructions).toContain('read-only');

    const reviewer = resolveAgent(workDir, 'reviewer', { agentDirs });
    expect(reviewer.system).toContain('never edit');
    expect(reviewer.mode).toBe('subagent');
    // Config model wins over the markdown model, variant included.
    expect(reviewer.model).toEqual({ providerID: 'fake', id: 'other-model', variant: 'high' });
    expect(agentDisablesTool(reviewer, 'edit')).toBe(true);
    expect(agentDisablesTool(reviewer, 'shell')).toBe(true);
    expect(agentDisablesTool(reviewer, 'read')).toBe(false);

    const listed = listResolvedAgents(workDir, { agentDirs });
    expect(listed.map((a) => a.id)).not.toContain('ghost');
    const wire = agentToWire(plan);
    expect(Array.isArray(wire.permissions)).toBe(true);
    expect(wire.permissions).toContainEqual({ action: 'edit', resource: '*', effect: 'deny' });
    // A disabled agent resolves deny-all for enforcement.
    expect(agentDisablesTool(resolveAgent(workDir, 'ghost', { agentDirs }), 'read')).toBe(true);
  });

  test('agent deny rules win over saved and session allows', () => {
    const agentDir = makeTempDir('oc-pi-agents-perm-');
    const workDir = makeTempDir('oc-pi-agents-perm-work-');
    fs.writeFileSync(path.join(agentDir, 'openchamber-permissions.json'), JSON.stringify([{
      id: 'prm_saved',
      projectID: projectIdForDirectory(workDir),
      action: 'edit',
      resource: '*',
      effect: 'allow',
    }]));
    const permissions = new PiPermissionsAndForms({
      agentDir,
      defaultDirectory: workDir,
      events: new PiEventHub(),
    });
    const plan = resolveAgent(workDir, 'plan', { agentDirs: [] });
    const decision = permissions.evaluatePermission(
      'edit',
      'a.ts',
      workDir,
      [{ action: 'edit', resource: '*', effect: 'allow' }],
      plan.permissions,
    );
    expect(decision).toBe('deny');
  });
});

describe('MCP tools and agents in live sessions', () => {
  test('MCP tools register and execute, resource catalog is real, Plan is read-only, custom agent applies', async () => {
    const workDir = makeTempDir('oc-pi-mcp-work-');
    const agentDir = makeTempDir('oc-pi-mcp-agent-');
    const llm = await startFakeLlm();
    const mcpScript = path.join(workDir, 'echo-mcp.cjs');
    fs.writeFileSync(mcpScript, MCP_STDIO_SERVER);
    fs.writeFileSync(path.join(workDir, 'opencode.json'), JSON.stringify({
      provider: {
        fake: {
          name: 'Fake',
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: llm.url, apiKey: 'test' },
          models: { 'fake-model': { name: 'Fake Model' } },
        },
      },
      mcp: {
        servers: {
          echo: { type: 'local', command: [process.execPath, mcpScript] },
        },
      },
      agents: {
        reviewer: {
          prompt: 'CUSTOM REVIEWER PROMPT: only review.',
          model: 'fake/fake-model',
          tools: { edit: false },
          permission: { shell: 'deny' },
        },
      },
    }));
    const engine = await startPiEngineServer({
      defaultDirectory: workDir,
      agentDir,
      inMemorySessions: true,
    });
    try {
      const directory = encodeURIComponent(workDir);
      // Sync the config provider so fake/fake-model resolves.
      await fetch(`${engine.url}/api/provider?directory=${directory}`);

      const catalog = (await (await fetch(`${engine.url}/api/mcp/resource?directory=${directory}`)).json()).data;
      expect(catalog.resources).toContainEqual(expect.objectContaining({
        server: 'echo',
        uri: 'echo://hello',
        name: 'Hello',
        mimeType: 'text/plain',
      }));
      expect(catalog.templates).toContainEqual(expect.objectContaining({
        server: 'echo',
        uriTemplate: 'echo://{name}',
      }));

      const agents = (await (await fetch(`${engine.url}/api/agent?directory=${directory}`)).json()).data;
      const planWire = agents.find((a: { id: string }) => a.id === 'plan');
      expect(planWire.permissions).toContainEqual({ action: 'edit', resource: '*', effect: 'deny' });
      const reviewerWire = agents.find((a: { id: string }) => a.id === 'reviewer');
      expect(reviewerWire.system).toContain('CUSTOM REVIEWER PROMPT');
      expect(reviewerWire.model).toEqual({ providerID: 'fake', id: 'fake-model' });

      const createSession = async (body: JsonObject): Promise<string> => {
        const res = await fetch(`${engine.url}/api/session?directory=${directory}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ directory: workDir, ...body }),
        });
        expect(res.status).toBe(200);
        return String((await res.json()).data.id);
      };
      const prompt = async (sessionID: string, text: string): Promise<void> => {
        const res = await fetch(`${engine.url}/api/session/${sessionID}/prompt?directory=${directory}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        expect(res.status).toBe(200);
        await engine.sessions.waitForIdle(sessionID);
      };

      // Build agent: MCP tool is declared to the model and really executes.
      const buildID = await createSession({ agent: 'build', model: { providerID: 'fake', id: 'fake-model' } });
      await prompt(buildID, 'use echo please');
      expect(llm.requests.length).toBeGreaterThanOrEqual(2);
      expect(llm.requests[0]?.toolNames).toContain('mcp__echo__echo_text');
      expect(llm.requests[0]?.toolNames).toContain('edit');
      const toolResultRequest = llm.requests.find((r) => r.toolResults.length > 0);
      expect(toolResultRequest?.toolResults.join('\n')).toContain('echo:hi');

      // Plan agent: mutating and MCP tools are not declared, prompt says read-only.
      const beforePlan = llm.requests.length;
      const planID = await createSession({ agent: 'plan', model: { providerID: 'fake', id: 'fake-model' } });
      await prompt(planID, 'plan the change');
      const planRequest = llm.requests[beforePlan];
      expect(planRequest?.system).toContain('read-only');
      for (const tool of ['edit', 'write', 'patch', 'shell', 'bash', 'subagent', 'mcp__echo__echo_text']) {
        expect(planRequest?.toolNames, tool).not.toContain(tool);
      }
      expect(planRequest?.toolNames).toContain('read');

      // Switching the same session to Build restores the tools.
      const switchRes = await fetch(`${engine.url}/api/session/${planID}/agent?directory=${directory}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: 'build' }),
      });
      expect(switchRes.status).toBe(204);
      const beforeBuild = llm.requests.length;
      await prompt(planID, 'now build it');
      expect(llm.requests[beforeBuild]?.toolNames).toContain('edit');
      expect(llm.requests[beforeBuild]?.toolNames).toContain('shell');
      expect(llm.requests[beforeBuild]?.toolNames).toContain('mcp__echo__echo_text');

      // Custom agent: model, prompt, tools and permissions all apply.
      const reviewerID = await createSession({ agent: 'reviewer' });
      const reviewerRecord = engine.sessions.getRecord(reviewerID);
      expect(reviewerRecord?.model).toEqual({ providerID: 'fake', id: 'fake-model' });

      // A session nobody chose a model for carries none, even though a
      // configured default exists: the default resolves when it first runs,
      // so it cannot outrank a model picked before the first prompt.
      const unpickedID = await createSession({ agent: 'build' });
      expect(engine.sessions.getRecord(unpickedID)?.model).toBeUndefined();

      const beforeReviewer = llm.requests.length;
      await prompt(reviewerID, 'review this');
      const reviewerRequest = llm.requests[beforeReviewer];
      expect(reviewerRequest?.system).toContain('CUSTOM REVIEWER PROMPT');
      expect(reviewerRequest?.toolNames).not.toContain('edit');
      expect(reviewerRequest?.toolNames).not.toContain('shell');
      expect(reviewerRequest?.toolNames).toContain('read');

      // Disconnect: catalog empties and new sessions get no MCP tools.
      const disconnect = await fetch(
        `${engine.url}/api/experimental/mcp/echo/disconnect?directory=${directory}`,
        { method: 'POST' },
      );
      expect(disconnect.status).toBe(204);
      const catalogAfter = (await (await fetch(`${engine.url}/api/mcp/resource?directory=${directory}`)).json()).data;
      expect(catalogAfter.resources).toEqual([]);
      const afterID = await createSession({ agent: 'build', model: { providerID: 'fake', id: 'fake-model' } });
      const beforeAfter = llm.requests.length;
      await prompt(afterID, 'hello');
      expect(llm.requests[beforeAfter]?.toolNames).not.toContain('mcp__echo__echo_text');
    } finally {
      await engine.stop();
      llm.close();
    }
  }, 60_000);

  test('remote MCP resource catalog parses streamable HTTP and SSE', async () => {
    const workDir = makeTempDir('oc-pi-mcp-remote-work-');
    const agentDir = makeTempDir('oc-pi-mcp-remote-agent-');
    const mcpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const msg: unknown = JSON.parse(body);
        if (!isRecord(msg) || msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'remote', version: '1' } }
          : msg.method === 'resources/list'
            ? { resources: [{ uri: 'remote://doc', name: 'Doc' }] }
            : msg.method === 'resources/templates/list'
              ? { resourceTemplates: [{ uriTemplate: 'remote://{id}', name: 'Remote template' }] }
              : null;
        if (result === null) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }));
          return;
        }
        // Answer as SSE with a session id, like a streamable HTTP server.
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      });
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = mcpServer.address();
      const port = isRecord(addr) ? addr.port : 0;
      fs.writeFileSync(path.join(workDir, 'opencode.json'), JSON.stringify({
        mcp: { servers: { remote: { type: 'remote', url: `http://127.0.0.1:${port}/mcp` } } },
      }));
      const engine = await startPiEngineServer({
        defaultDirectory: workDir,
        agentDir,
        inMemorySessions: true,
      });
      try {
        const catalog = (await (await fetch(
          `${engine.url}/api/mcp/resource?directory=${encodeURIComponent(workDir)}`,
        )).json()).data;
        expect(catalog.resources).toContainEqual(expect.objectContaining({ server: 'remote', uri: 'remote://doc' }));
        expect(catalog.templates).toContainEqual(expect.objectContaining({ server: 'remote', uriTemplate: 'remote://{id}' }));
      } finally {
        await engine.stop();
      }
    } finally {
      mcpServer.close();
    }
  }, 30_000);
});
