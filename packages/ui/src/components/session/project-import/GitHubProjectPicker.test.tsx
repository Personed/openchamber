import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { githubProjectImportClient } from '@/lib/api/github-project-import';
import type { GitHubProjectPickerProps } from './GitHubProjectPicker';

const account = { id: 9, account: { id: 42, login: 'personal', type: 'User' }, repositorySelection: 'selected', suspended: false };
const repo = (id: number, name: string, disabled = false) => ({ id, owner: 'personal', name, fullName: `personal/${name}`, private: true, defaultBranch: 'main', archived: false, disabled });

const renderPicker = async (isMobile: boolean, responses: Array<Response | Promise<Response>>, run: (ui: {
  root: HTMLElement; requests: Array<{ path: string; init: RequestInit }>; added: Array<[string, string]>; click: (button: HTMLButtonElement) => Promise<void>; close: () => Promise<void>; search: (value: string) => Promise<void>;
}) => Promise<void>, status: GitHubProjectPickerProps['status'] = 'connected') => {
  const browser = new Window({ url: 'http://localhost' });
  const globals = {
    window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage,
    sessionStorage: browser.sessionStorage, HTMLElement: browser.HTMLElement, HTMLInputElement: browser.HTMLInputElement, Element: browser.Element, Node: browser.Node,
    Event: browser.Event, CustomEvent: browser.CustomEvent, ResizeObserver: browser.ResizeObserver,
    MutationObserver: browser.MutationObserver, getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser), cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const host = document.createElement('div'); document.body.append(host);
  const { createRoot } = await import('react-dom/client');
  const { I18nProvider } = await import('@/lib/i18n');
  const { GitHubProjectPicker } = await import('./GitHubProjectPicker');
  const root = createRoot(host);
  const requests: Array<{ path: string; init: RequestInit }> = [];
  const added: Array<[string, string]> = [];
  const client = githubProjectImportClient(async (path, init) => {
    requests.push({ path, init });
    const response = responses.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  });
  let closed = false;
  const close = async () => { if (!closed) await act(async () => root.unmount()); closed = true; };
  try {
    await act(async () => root.render(<I18nProvider><GitHubProjectPicker status={status} runtimeKey="local" isMobile={isMobile}
      client={client} onRefresh={() => {}} onOpenSettings={() => {}} onImported={async (path, name) => { added.push([path, name]); return true; }}/></I18nProvider>));
    for (let tick = 0; tick < 20; tick += 1) await act(async () => { await Promise.resolve(); });
    await run({ root: host, requests, added, close, click: async (button) => { await act(async () => button.click()); },
      search: async (value) => {
        const input = host.querySelector<HTMLInputElement>('input[aria-label="Search loaded repositories"]');
        if (!input) throw new Error('Missing search input');
        const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')?.set;
        await act(async () => { input.focus(); setter?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); });
      },
    });
  } finally {
    await close();
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
};
const button = (root: HTMLElement, label: string) => {
  const match = Array.from(root.querySelectorAll('button')).find(button => button.textContent?.includes(label));
  if (!match) throw new Error(`No button: ${label}; visible: ${root.textContent}`);
  return match;
};
const installations = () => Response.json({ installations: [account], nextPage: null });

for (const isMobile of [false, true]) {
  test(`authorized repo can be selected and explicitly imported (${isMobile ? 'mobile' : 'desktop'})`, async () => {
    await renderPicker(isMobile, [installations(), Response.json({ repositories: [repo(3, 'first'), repo(4, 'disabled', true)], nextPage: 2 }),
      Response.json({ repositories: [repo(5, 'second')], nextPage: null }), Response.json({ path: '/fixture/checkout' })], async ({ root, requests, added, click }) => {
      expect(button(root, 'personal/disabled').disabled).toBe(true);
      expect(button(root, 'Clone & add').disabled).toBe(true);
      await click(button(root, 'Load more repositories'));
      await click(button(root, 'personal/second'));
      expect(requests).toHaveLength(3);
      expect(added).toEqual([]);
      expect(button(root, 'personal/second').getAttribute('aria-pressed')).toBe('true');
      await click(button(root, 'Clone & add'));
      expect(added).toEqual([['/fixture/checkout', 'second']]);
      expect(JSON.parse(String(requests[3]?.init.body))).toEqual({ installationId: 9, repositoryId: 5 });
    });
  });
}

test('does not report GitHub access failure as an empty authorized catalog', async () => {
  await renderPicker(false, [installations(), Response.json({ code: 'revoked' }, { status: 403 })], async ({ root, requests, added }) => {
    expect(root.textContent).toContain('GitHub access changed');
    expect(root.textContent).not.toContain('No authorized repositories');
    expect(button(root, 'Clone & add').disabled).toBe(true);
    expect(requests).toHaveLength(2);
    expect(added).toEqual([]);
  });
});

test('unconfigured picker exposes Settings without requesting a catalog', async () => {
  await renderPicker(true, [], async ({ root, requests }) => {
    expect(button(root, 'GitHub Settings')).toBeDefined();
    expect(requests).toHaveLength(0);
  }, 'unconfigured');
});


test('search limits the selection to loaded matching repositories and leaves more pages reachable', async () => {
  await renderPicker(false, [installations(), Response.json({ repositories: [repo(3, 'first'), { ...repo(4, 'archive'), archived: true }], nextPage: 2 })],
    async ({ root, requests, click, search }) => {
      await click(button(root, 'personal/first'));
      await search('arch');
      expect(root.textContent).not.toContain('personal/first');
      expect(button(root, 'personal/archive').disabled).toBe(false);
      expect(button(root, 'Clone & add').disabled).toBe(true);
      await search('not-loaded');
      expect(root.textContent).toContain('No matching loaded repositories');
      expect(button(root, 'Load more repositories').disabled).toBe(false);
      expect(requests).toHaveLength(2);
    });
});

test('closing the picker during import aborts its request and cannot add a late checkout', async () => {
  let resolveImport: (response: Response) => void = () => {};
  const pending = new Promise<Response>(resolve => { resolveImport = resolve; });
  await renderPicker(false, [installations(), Response.json({ repositories: [repo(3, 'first')], nextPage: null }), pending],
    async ({ root, requests, added, click, close }) => {
      await click(button(root, 'personal/first'));
      await click(button(root, 'Clone & add'));
      expect(requests).toHaveLength(3);
      await close();
      expect(requests[2]?.init.signal?.aborted).toBe(true);
      resolveImport(Response.json({ path: '/fixture/checkout' }));
      await act(async () => { await Promise.resolve(); });
      expect(added).toEqual([]);
    });
});


test('paired client explains direct browser requirement without requesting protected repositories', async () => {
  await renderPicker(true, [], async ({ root, requests }) => {
    expect(root.textContent).toContain('Open this server directly in a browser');
    expect(root.textContent).not.toContain('GitHub Settings');
    expect(requests).toHaveLength(0);
  }, 'browser-required');
});
