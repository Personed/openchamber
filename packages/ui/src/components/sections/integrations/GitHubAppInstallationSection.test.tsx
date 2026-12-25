import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import type { GitHubAppSettingsStatus } from '@/lib/github-app-settings';

const app = { id: 1, slug: 'fixture-app', owner: { id: 2, login: 'fixture-owner', type: 'User' }, installationUrl: 'https://github.com/apps/fixture-app/installations/new', settingsUrl: 'https://github.com/settings/apps/fixture-app', mode: 'read' as const };
const connected: GitHubAppSettingsStatus = { state: 'connected', storage: 'protected', setupAvailable: true, app, authorizationMode: 'read', user: { id: 2, login: 'fixture-owner' } };
const unconfigured: GitHubAppSettingsStatus = { state: 'unconfigured', storage: 'protected', setupAvailable: true };
async function renderSection(status: GitHubAppSettingsStatus, run: (fixture: { host: HTMLElement; posts: Array<{ route: string; body: unknown }>; click: (label: string) => Promise<void>; updateStatus: (next: GitHubAppSettingsStatus) => void; rejectDevelopment: () => void }) => Promise<void>) {
  const browser = new Window({ url: 'http://localhost' });
  let current = status;
  let rejected = false;
  const posts: Array<{ route: string; body: unknown }> = [];
  const globals = {
    window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage, sessionStorage: browser.sessionStorage,
    HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node, Event: browser.Event, CustomEvent: browser.CustomEvent,
    ResizeObserver: browser.ResizeObserver, MutationObserver: browser.MutationObserver, getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser), cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = new URL(String(input), 'http://localhost').pathname;
      if (route === '/api/fs/home') return Response.json({ home: '/home/fixture' });
      if (route.endsWith('/app/status')) return Response.json(current);
      if (init?.method === 'POST') posts.push({ route, body: JSON.parse(String(init.body)) });
      if (route.endsWith('/app/manifest/start')) return Response.json({ action: 'https://github.com/settings/apps/new?state=fixture-state', manifest: '{}' });
      if (route.endsWith('/app/oauth/start')) return Response.json({ url: 'https://github.com/login/oauth/authorize?state=fixture-state' });
      if (route.endsWith('/app/complete') && rejected) return Response.json({ code: 'GITHUB_APP_PERMISSION_MISMATCH' }, { status: 403 });
      if (!route.startsWith('/api/source-control/github/app/')) return Response.json({}, { status: 404 });
      throw new Error('Unexpected fixture route');
    },
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const host = document.createElement('div'); document.body.append(host);
  const { createRoot } = await import('react-dom/client');
  const { I18nProvider } = await import('@/lib/i18n');
  const { TooltipProvider } = await import('@/components/ui/tooltip');
  const { GitHubAppInstallationSection } = await import('./GitHubAppInstallationSection');
  const root = createRoot(host);
  try {
    const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => { await Promise.resolve(); }); };
    await act(async () => root.render(<I18nProvider><TooltipProvider><GitHubAppInstallationSection /></TooltipProvider></I18nProvider>));
    await settle();
    await run({ host, posts, updateStatus: next => { current = next; }, rejectDevelopment: () => { rejected = true; }, click: async label => {
      const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === label);
      if (!button) throw new Error(`Missing ${label}: ${host.textContent}`);
      await act(async () => button.click()); await settle();
    } });
  } finally {
    await act(async () => root.unmount()); await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('App creation defaults to read-only and prepares a manifest only on user action', async () => {
  await renderSection(unconfigured, async ({ host, posts, click }) => {
    expect(host.textContent).toContain('Read-only');
    expect(posts).toEqual([]);
    await click('Create GitHub App');
    expect(posts.map(post => post.body)).toEqual([{ mode: 'read' }]);
  });
});

test('a new development manifest must be explicitly selected before creating the App', async () => {
  await renderSection(unconfigured, async ({ posts, click }) => {
    await click('Development');
    expect(posts).toEqual([]);
    await click('Create GitHub App');
    expect(posts.map(post => post.body)).toEqual([{ mode: 'development' }]);
  });
});

test('existing read authorization does not claim development before GitHub returns it', async () => {
  await renderSection(connected, async ({ host, posts, click, updateStatus }) => {
    expect(host.textContent).toContain('Read-only account authorization');
    expect(host.textContent).not.toContain('Development account authorization');
    expect(host.querySelector('a[href="https://github.com/settings/apps/fixture-app"]')).not.toBeNull();
    await click('Authorize development');
    expect(posts.map(post => post.body)).toEqual([{ mode: 'development' }]);
    expect(host.textContent).not.toContain('Development account authorization');
    updateStatus({ ...connected, authorizationMode: 'development', app: { ...app, mode: 'development' } });
    await click('Check connection');
    expect(host.textContent).toContain('Development account authorization');
  });
});

test('a denied development verification explains that GitHub permission approval is required', async () => {
  await renderSection(connected, async ({ host, click, updateStatus, rejectDevelopment }) => {
    await click('Authorize development');
    rejectDevelopment();
    updateStatus({ ...connected, pending: { kind: 'oauth', phase: 'returned' } });
    await click('Check connection');
    expect(host.textContent).toContain('GitHub did not verify the development permissions');
    expect(host.textContent).not.toContain('Development account authorization');
  });
});
