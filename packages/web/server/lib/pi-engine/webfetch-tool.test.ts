import { describe, expect, test } from 'vitest';
import { createPiCompatTools } from './tool-compat.js';
import { runWebFetch } from './webfetch-tool.js';

const htmlPage = `<!doctype html>
<html>
  <head><title>Example &amp; Docs</title><style>body { color: red; }</style></head>
  <body>
    <script>alert('nope')</script>
    <h1>Getting started</h1>
    <p>Read the <a href="/guide">guide</a> and <strong>run</strong> <code>bun test</code>.</p>
    <ul><li>First</li><li>Second</li></ul>
    <pre>const x = 1 &lt; 2;</pre>
  </body>
</html>`;

const stubFetch = (handler: (url: string, init?: RequestInit) => Response): typeof fetch =>
  /* SAFETY: stub implements the fetch call shape runWebFetch uses (string URL plus init). */
  (async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;

describe('webfetch tool', () => {
  test('is registered among the Pi compat tools', () => {
    const names = createPiCompatTools('/tmp').map((tool) => tool.name);
    expect(names).toContain('webfetch');
  });

  test('converts HTML to markdown by default and resolves relative links', async () => {
    const result = await runWebFetch(
      { url: 'https://example.com/docs' },
      {
        fetchImpl: stubFetch(() =>
          new Response(htmlPage, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })),
      },
    );
    expect(result.details).toMatchObject({ status: 200, format: 'markdown', truncated: false });
    expect(result.output).toContain('# Example & Docs');
    expect(result.output).toContain('# Getting started');
    expect(result.output).toContain('[guide](https://example.com/guide)');
    expect(result.output).toContain('**run**');
    expect(result.output).toContain('`bun test`');
    expect(result.output).toContain('- First');
    expect(result.output).toContain('```\nconst x = 1 < 2;\n```');
    expect(result.output).not.toContain('alert');
    expect(result.output).not.toContain('color: red');
  });

  test('returns plain text and raw HTML when asked', async () => {
    const fetchImpl = stubFetch(() =>
      new Response(htmlPage, { status: 200, headers: { 'content-type': 'text/html' } }));
    const text = await runWebFetch({ url: 'https://example.com', format: 'text' }, { fetchImpl });
    expect(text.output).toContain('Getting started');
    expect(text.output).not.toContain('# Getting');
    expect(text.output).not.toContain('**run**');

    const html = await runWebFetch({ url: 'https://example.com', format: 'html' }, { fetchImpl });
    expect(html.output).toBe(htmlPage);
  });

  test('passes non-HTML bodies through unchanged', async () => {
    const result = await runWebFetch(
      { url: 'https://example.com/data.json' },
      {
        fetchImpl: stubFetch(() =>
          new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })),
      },
    );
    expect(result.output).toBe('{"ok":true}');
  });

  test('rejects non-http URLs and invalid formats without fetching', async () => {
    let calls = 0;
    const fetchImpl = stubFetch(() => {
      calls += 1;
      return new Response('ok');
    });
    await expect(runWebFetch({ url: 'file:///etc/passwd' }, { fetchImpl })).rejects.toThrow('only supports http');
    await expect(runWebFetch({ url: 'not a url' }, { fetchImpl })).rejects.toThrow('invalid URL');
    await expect(
      runWebFetch({ url: 'https://example.com', format: 'pdf' }, { fetchImpl }),
    ).rejects.toThrow('format must be');
    expect(calls).toBe(0);
  });

  test('surfaces HTTP errors and rejects binary content types', async () => {
    await expect(
      runWebFetch(
        { url: 'https://example.com/missing' },
        {
          fetchImpl: stubFetch(() =>
            new Response('<h1>Not here</h1>', { status: 404, statusText: 'Not Found', headers: { 'content-type': 'text/html' } })),
        },
      ),
    ).rejects.toThrow('HTTP 404 Not Found');
    await expect(
      runWebFetch(
        { url: 'https://example.com/logo.png' },
        {
          fetchImpl: stubFetch(() =>
            new Response('png-bytes', { status: 200, headers: { 'content-type': 'image/png' } })),
        },
      ),
    ).rejects.toThrow('does not support content type image/png');
  });

  test('retries once with a browser user agent after a 403', async () => {
    const agents: string[] = [];
    const fetchImpl = stubFetch((_url, init) => {
      const headers = new Headers(init?.headers);
      agents.push(headers.get('user-agent') ?? '');
      if (agents.length === 1) return new Response('blocked', { status: 403 });
      return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
    });
    const result = await runWebFetch({ url: 'https://example.com' }, { fetchImpl });
    expect(result.output).toBe('hello');
    expect(agents).toHaveLength(2);
    expect(agents[1]).toContain('Mozilla/5.0');
  });
});
