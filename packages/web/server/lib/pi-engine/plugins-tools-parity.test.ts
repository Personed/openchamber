import { afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord } from '../shared/object-guards.js';
import {
  checkPluginUpdates,
  createTodoWriteToolDefinition,
  discoverPlugins,
  disposeLspClients,
  formatWebSearchResults,
  getSessionTodos,
  listPluginInventory,
  listWebSearchProviders,
  loadOpenCodePlugins,
  resolvePluginOptions,
  runLspOperation,
  runWebSearch,
  updatePluginPackages,
} from './index.js';
import { createPiCompatTools } from './tool-compat.js';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  disposeLspClients();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const writePlugin = (dir: string, name: string, source = 'export default { setup() {} };\n'): string => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
};

const stubApi = (handlers: Map<string, (event: never) => Promise<JsonObject | undefined>>): ExtensionAPI =>
  Object.assign(Object.create(null), {
    on: (name: string, handler: (event: never) => Promise<JsonObject | undefined>) => handlers.set(name, handler),
    registerTool: () => {},
  });

describe('plugin discovery', () => {
  test('global folders, project folders, config path/npm/git specs, disable and policy deny', () => {
    const workDir = makeTempDir('oc-pi-disc-work-');
    const configDir = makeTempDir('oc-pi-disc-config-');
    const cacheDir = makeTempDir('oc-pi-disc-cache-');

    writePlugin(path.join(configDir, 'plugins'), 'global-one.js');
    writePlugin(path.join(configDir, 'plugin'), 'global-legacy.js');
    writePlugin(path.join(workDir, '.opencode', 'plugins'), 'project-one.js');
    const disabledFile = writePlugin(path.join(workDir, '.opencode', 'plugins'), 'disabled-one.js');

    const npmDir = path.join(cacheDir, 'node_modules', 'acme-plugin');
    fs.mkdirSync(npmDir, { recursive: true });
    fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({
      name: 'acme-plugin', version: '1.2.3', type: 'module', main: 'index.js',
    }));
    fs.writeFileSync(path.join(npmDir, 'index.js'), 'export default { setup() {} };\n');

    const deniedDir = path.join(cacheDir, 'node_modules', 'denied-plugin');
    fs.mkdirSync(deniedDir, { recursive: true });
    fs.writeFileSync(path.join(deniedDir, 'package.json'), JSON.stringify({
      name: 'denied-plugin', version: '0.1.0', type: 'module', main: 'index.js',
    }));
    fs.writeFileSync(path.join(deniedDir, 'index.js'), 'export default { setup() {} };\n');

    fs.mkdirSync(path.join(workDir, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.opencode', 'opencode.json'), JSON.stringify({
      plugins: [
        'acme-plugin',
        'denied-plugin',
        'missing-plugin@2.0.0',
        'github:acme/widgets',
        `-${disabledFile}`,
      ],
      policies: [{ action: 'plugin.use', resource: 'denied-plugin', effect: 'deny' }],
    }));

    const discovered = discoverPlugins(workDir, { configDir, cacheDir });
    const keys = discovered.map((plugin) => plugin.key);
    expect(keys.some((key) => key.endsWith('global-one.js'))).toBe(true);
    expect(keys.some((key) => key.endsWith('global-legacy.js'))).toBe(true);
    expect(keys.some((key) => key.endsWith('project-one.js'))).toBe(true);
    expect(keys.some((key) => key.endsWith('disabled-one.js'))).toBe(false);
    expect(keys).not.toContain('denied-plugin');

    const npm = discovered.find((plugin) => plugin.packageName === 'acme-plugin');
    expect(npm?.entryPath).toBe(path.join(npmDir, 'index.js'));
    expect(npm?.version).toBe('1.2.3');

    const missing = discovered.find((plugin) => plugin.packageName === 'missing-plugin');
    expect(missing?.entryPath).toBeNull();
    expect(missing?.error).toContain('not installed');

    const git = discovered.find((plugin) => plugin.key === 'github:acme/widgets');
    expect(git?.entryPath).toBeNull();
    expect(git?.error).toContain('Git plugin specs');

    const inventory = listPluginInventory(workDir, { configDir, cacheDir });
    expect(inventory[0]).toEqual({ source: { type: 'builtin' }, features: {}, state: { status: 'active' } });
    const npmInfo = inventory.find((info) => isRecord(info.source) && info.source.target === 'acme-plugin');
    expect(npmInfo).toMatchObject({
      source: { type: 'package', target: 'acme-plugin', version: '1.2.3' },
      features: { server: true },
      state: { status: 'active' },
    });
    const missingInfo = inventory.find((info) => isRecord(info.source) && info.source.target === 'missing-plugin');
    expect(missingInfo?.state).toMatchObject({ status: 'failed' });
  });

  test('check marks outdated from the registry and update installs into the cache', async () => {
    const workDir = makeTempDir('oc-pi-check-work-');
    const configDir = makeTempDir('oc-pi-check-config-');
    const cacheDir = makeTempDir('oc-pi-check-cache-');
    const npmDir = path.join(cacheDir, 'node_modules', 'acme-plugin');
    fs.mkdirSync(npmDir, { recursive: true });
    fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({
      name: 'acme-plugin', version: '1.2.3', type: 'module', main: 'index.js',
    }));
    fs.writeFileSync(path.join(npmDir, 'index.js'), 'export default { setup() {} };\n');
    fs.mkdirSync(path.join(workDir, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.opencode', 'opencode.json'), JSON.stringify({
      plugins: ['acme-plugin'],
    }));

    /* SAFETY: registry stub answers the one request checkPluginUpdates makes. */
    const fetchImpl = (async () => Response.json({ version: '2.0.0' })) as typeof fetch;
    const checked = await checkPluginUpdates(workDir, { configDir, cacheDir, fetchImpl });
    const info = checked.find((entry) => isRecord(entry.source) && entry.source.target === 'acme-plugin');
    expect(info?.source).toMatchObject({ outdated: true });

    const calls: string[][] = [];
    await updatePluginPackages(['acme-plugin', 'other@1.0.0'], {
      cacheDir,
      runner: async (args) => { calls.push(args); },
    });
    expect(calls).toEqual([[
      'install', '--prefix', cacheDir, '--no-audit', '--no-fund', 'acme-plugin@latest', 'other@1.0.0',
    ]]);
    expect(fs.existsSync(path.join(cacheDir, 'package.json'))).toBe(true);
    await expect(updatePluginPackages(['./local.js'], { cacheDir, runner: async () => {} }))
      .rejects.toThrow('not an npm package');
  });

  test('option secrets resolve env and file references without leaking values', () => {
    const dir = makeTempDir('oc-pi-secret-');
    fs.writeFileSync(path.join(dir, 'token.txt'), 'file-secret\n');
    const resolved = resolvePluginOptions(
      { apiKey: '{env:PI_TEST_KEY}', nested: { token: '{file:token.txt}' }, plain: 'x' },
      dir,
      { PI_TEST_KEY: 'env-secret' },
    );
    expect(resolved).toEqual({ apiKey: 'env-secret', nested: { token: 'file-secret' }, plain: 'x' });
    expect(() => resolvePluginOptions({ apiKey: '{env:PI_MISSING_KEY}' }, dir, {}))
      .toThrow('missing environment variable PI_MISSING_KEY');
    expect(() => resolvePluginOptions({ apiKey: '{file:nope.txt}' }, dir, {}))
      .toThrow('unreadable file nope.txt');
  });
});

describe('plugin loading', () => {
  test('own tool, execute.before, prompt, http.request, options secrets, and v1 return shape', async () => {
    const workDir = makeTempDir('oc-pi-load-work-');
    const configDir = makeTempDir('oc-pi-load-config-');
    const cacheDir = makeTempDir('oc-pi-load-cache-');
    const opencodeDir = path.join(workDir, '.opencode');
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(path.join(opencodeDir, 'secret.txt'), 'from-file\n');
    writePlugin(opencodeDir, 'my-plugin.js', `
export default {
  id: 'my-plugin',
  async setup(ctx, options) {
    globalThis.__piPluginOptions = { ctx: ctx.options, arg: options, directory: ctx.location.directory };
    await ctx.tool.transform((tools) => {
      tools.add({
        name: 'echo_tool',
        description: 'Echo text',
        input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        async execute(input, context) {
          context.progress({ echoing: true });
          return { content: 'echo:' + input.text + ':' + context.sessionID, metadata: { echoed: true } };
        },
      });
      tools.remove('webfetch');
    });
    await ctx.tool.hook('execute.before', (event) => {
      if (event.tool === 'shell') event.input.command = event.input.command + ' # annotated';
      if (event.tool === 'read') throw new Error('reads are blocked by my-plugin');
    });
    await ctx.session.hook('prompt', (event) => { event.text = event.text + ' [via plugin]'; });
    await ctx.session.hook('http.request', (event) => {
      const headers = new Headers(event.request.headers);
      headers.set('x-plugin-added', 'yes');
      event.request = new Request(event.request, { headers });
    });
    return {
      tool: {
        legacy_tool: {
          description: 'Legacy shape',
          args: { value: {} },
          async execute(args) { return 'legacy:' + args.value; },
        },
      },
      'tool.execute.after': async (input, output) => {
        if (input.tool === 'shell') output.output = output.output + ' [after]';
      },
    };
  },
};
`);
    fs.writeFileSync(path.join(opencodeDir, 'opencode.json'), JSON.stringify({
      plugins: [{
        package: './my-plugin.js',
        options: { apiKey: '{env:PI_LOAD_KEY}', token: '{file:secret.txt}' },
      }],
    }));

    const originalFetch = globalThis.fetch;
    let seenHeader: string | null = null;
    globalThis.fetch = async (input) => {
      seenHeader = new Headers(input instanceof Request ? input.headers : undefined).get('x-plugin-added');
      return Response.json({ ok: true });
    };
    const loaded = await loadOpenCodePlugins({
      directory: workDir,
      sessionID: 'ses_load',
      callbacks: {
        getSession: () => ({ location: { directory: workDir } }),
        moveSession: () => {},
        synthetic: async (_id, body) => body,
        getProviderID: () => 'perf',
      },
      discovery: { configDir, cacheDir, env: { ...process.env, PI_LOAD_KEY: 'from-env' } },
    });

    try {
      expect(loaded.count).toBe(1);
      expect(loaded.failures).toEqual([]);
      expect(loaded.removedTools).toEqual(['webfetch']);
      /* SAFETY: the fixture plugin records its options on globalThis. */
      const recorded = (globalThis as { __piPluginOptions?: JsonObject }).__piPluginOptions;
      expect(recorded).toEqual({
        ctx: { apiKey: 'from-env', token: 'from-file' },
        arg: { apiKey: 'from-env', token: 'from-file' },
        directory: workDir,
      });

      const echo = loaded.tools.find((tool) => tool.name === 'echo_tool');
      if (!echo) throw new Error('echo_tool not registered');
      const progress: boolean[] = [];
      /* SAFETY: tool execute context is unused by the compat wrapper. */
      const echoResult = await echo.execute('call1', { text: 'hi' }, undefined, (update) => {
        progress.push(isRecord(update.details) && update.details.echoing === true);
      }, {} as never);
      expect(echoResult.content).toEqual([{ type: 'text', text: 'echo:hi:ses_load' }]);
      expect(echoResult.details).toEqual({ echoed: true });
      expect(progress).toEqual([true]);

      const legacy = loaded.tools.find((tool) => tool.name === 'legacy_tool');
      if (!legacy) throw new Error('legacy_tool not registered');
      /* SAFETY: tool execute context is unused by the compat wrapper. */
      const legacyResult = await legacy.execute('call2', { value: 'v' }, undefined, undefined, {} as never);
      expect(legacyResult.content).toEqual([{ type: 'text', text: 'legacy:v' }]);

      const handlers = new Map<string, (event: never) => Promise<JsonObject | undefined>>();
      loaded.factory(stubApi(handlers));
      const toolCall = handlers.get('tool_call');
      const input = handlers.get('input');
      const toolResult = handlers.get('tool_result');
      if (!toolCall || !input || !toolResult) throw new Error('Expected plugin handlers');

      const shellInput: JsonObject = { command: 'ls' };
      /* SAFETY: mirrors the Pi tool_call event shape. */
      await toolCall({ type: 'tool_call', toolCallId: 'c1', toolName: 'bash', input: shellInput } as never);
      expect(shellInput.command).toBe('ls # annotated');

      /* SAFETY: mirrors the Pi tool_call event shape. */
      const blocked = await toolCall({
        type: 'tool_call', toolCallId: 'c2', toolName: 'read', input: { path: 'x' },
      } as never);
      expect(blocked).toEqual({ block: true, reason: 'reads are blocked by my-plugin' });

      /* SAFETY: mirrors the Pi input event shape. */
      const transformed = await input({ type: 'input', text: 'hello', source: 'interactive' } as never);
      expect(transformed).toEqual({ action: 'transform', text: 'hello [via plugin]' });

      /* SAFETY: mirrors the Pi tool_result event shape. */
      const after = await toolResult({
        type: 'tool_result', toolCallId: 'c1', toolName: 'bash', input: shellInput,
        content: [{ type: 'text', text: 'done' }], details: {}, isError: false,
      } as never);
      expect(JSON.stringify(after)).toContain('done [after]');

      await fetch('https://provider.invalid/v1/chat', {
        headers: { 'x-opencode-session-id': 'ses_load' },
      });
      expect(seenHeader).toBe('yes');
    } finally {
      loaded.dispose();
      globalThis.fetch = originalFetch;
      /* SAFETY: the fixture plugin records its options on globalThis. */
      delete (globalThis as { __piPluginOptions?: JsonObject }).__piPluginOptions;
    }
  });
});

describe('websearch tool', () => {
  test('providers from env keys, exa search, formatted output, disabled and unconfigured errors', async () => {
    const workDir = makeTempDir('oc-pi-search-');
    const env = { EXA_API_KEY: 'exa-key' };
    expect(listWebSearchProviders({ directory: workDir, env })).toEqual([{ id: 'exa', name: 'Exa' }]);
    expect(listWebSearchProviders({ directory: workDir, env: {} })).toEqual([]);

    let requestBody = '';
    let requestKey: string | null = null;
    /* SAFETY: provider stub answers the one request runWebSearch makes. */
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      requestBody = String(init?.body ?? '');
      requestKey = new Headers(init?.headers).get('x-api-key');
      return Response.json({
        results: [{
          url: 'https://example.com/a', title: 'Alpha', text: 'First snippet',
          publishedDate: '2026-12-01T00:00:00.000Z',
        }],
      });
    }) as typeof fetch;

    const outcome = await runWebSearch('alpha query', { directory: workDir, env, fetchImpl });
    expect(requestKey).toBe('exa-key');
    expect(JSON.parse(requestBody)).toMatchObject({ query: 'alpha query' });
    expect(outcome.providerID).toBe('exa');
    expect(outcome.results[0]?.time.published).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
    expect(formatWebSearchResults(outcome, 'alpha query')).toBe(
      '## [Alpha](https://example.com/a)\nPublished: 2026-12-01\nFirst snippet',
    );
    expect(formatWebSearchResults({ providerID: 'exa', results: [] }, 'zzz'))
      .toContain('No search results found.');

    await expect(runWebSearch('q', { directory: workDir, env: {}, fetchImpl }))
      .rejects.toThrow('no provider key configured');
    await expect(runWebSearch('q', { directory: workDir, env, fetchImpl, providerID: 'brave' }))
      .rejects.toThrow('provider brave is not available');

    fs.mkdirSync(path.join(workDir, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.opencode', 'opencode.json'), JSON.stringify({ websearch: false }));
    expect(listWebSearchProviders({ directory: workDir, env })).toEqual([]);
    await expect(runWebSearch('q', { directory: workDir, env, fetchImpl }))
      .rejects.toThrow('disabled');
  });
});

describe('todowrite tool', () => {
  test('stores the list, returns it with metadata, rejects bad status', async () => {
    const tool = createTodoWriteToolDefinition('ses_todo');
    /* SAFETY: tool execute context is unused by the compat wrapper. */
    const result = await tool.execute('call1', {
      todos: [
        { content: 'Write tests', status: 'in_progress', priority: 'high' },
        { content: 'Ship', status: 'pending' },
      ],
    }, undefined, undefined, {} as never);
    expect(JSON.parse(String(result.content[0]?.type === 'text' ? result.content[0].text : ''))).toEqual([
      { content: 'Write tests', status: 'in_progress', priority: 'high' },
      { content: 'Ship', status: 'pending', priority: 'medium' },
    ]);
    expect(result.details).toMatchObject({
      todos: [{ content: 'Write tests', status: 'in_progress' }, { content: 'Ship' }],
    });
    expect(getSessionTodos('ses_todo')).toHaveLength(2);
    /* SAFETY: tool execute context is unused by the compat wrapper. */
    await expect(tool.execute('call2', {
      todos: [{ content: 'Bad', status: 'doing' }],
    }, undefined, undefined, {} as never)).rejects.toThrow('status must be');
  });
});

describe('lsp tool', () => {
  test('definition, hover, and documentSymbol against a stdio server', async () => {
    const workDir = makeTempDir('oc-pi-lsp-');
    const serverPath = path.join(workDir, 'fake-lsp.cjs');
    fs.writeFileSync(serverPath, `
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\\r\\n\\r\\n');
    if (end === -1) return;
    const header = buffer.subarray(0, end).toString();
    const length = Number(/content-length:\\s*(\\d+)/i.exec(header)[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    if (message.id === undefined) continue;
    let result = null;
    if (message.method === 'initialize') result = { capabilities: {} };
    if (message.method === 'textDocument/definition') {
      result = [{ uri: message.params.textDocument.uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } }];
    }
    if (message.method === 'textDocument/hover') result = { contents: { kind: 'markdown', value: 'const hello' } };
    if (message.method === 'textDocument/documentSymbol') result = [{ name: 'hello', kind: 13, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } }];
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
  }
});
`);
    fs.writeFileSync(path.join(workDir, 'main.ts'), 'const hello = 1;\nconsole.log(hello);\n');
    const server = {
      name: 'fake', command: [process.execPath, serverPath], extensions: ['.ts'], env: {}, initialization: {},
    };

    const definition = await runLspOperation(
      { operation: 'goToDefinition', filePath: 'main.ts', line: 2, character: 13 },
      { directory: workDir, server },
    );
    expect(definition.details).toMatchObject({ server: 'fake', operation: 'goToDefinition' });
    expect(JSON.parse(definition.output)[0].range.start).toEqual({ line: 0, character: 6 });

    const hover = await runLspOperation(
      { operation: 'hover', filePath: 'main.ts', line: 1, character: 8 },
      { directory: workDir, server },
    );
    expect(hover.output).toContain('const hello');

    const symbols = await runLspOperation(
      { operation: 'documentSymbol', filePath: 'main.ts' },
      { directory: workDir, server },
    );
    expect(JSON.parse(symbols.output)[0].name).toBe('hello');

    await expect(runLspOperation(
      { operation: 'rename', filePath: 'main.ts' },
      { directory: workDir, server },
    )).rejects.toThrow('operation must be one of');
    await expect(runLspOperation(
      { operation: 'hover', filePath: 'notes.unknownext', line: 1, character: 1 },
      { directory: workDir },
    )).rejects.toThrow('No LSP server configured');
  });
});

describe('compat tool set', () => {
  test('websearch, todowrite, and lsp are registered for a session', () => {
    const workDir = makeTempDir('oc-pi-tools-');
    const names = createPiCompatTools({ cwd: workDir, sessionID: 'ses_tools', directory: workDir })
      .map((tool) => tool.name);
    expect(names).toContain('websearch');
    expect(names).toContain('todowrite');
    expect(names).toContain('lsp');
    expect(names).toContain('webfetch');
  });
});
