import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

const directory = '/work/app';
const app = { id: 1, slug: 'fixture', owner: { id: 2, login: 'owner', type: 'User' }, mode: 'development', installationUrl: 'https://github.com/apps/fixture/installations/new', settingsUrl: 'https://github.com/settings/apps/fixture' };
const installation = { id: 4, account: { id: 2, login: 'owner', type: 'User' }, repositorySelection: 'selected', suspended: false };
const repo = { id: 5, owner: 'owner', name: 'app', fullName: 'owner/app', defaultBranch: 'main', private: true, archived: false, disabled: false };
const attestations = { reviewedWorkflows: true, protectedRefs: true, noBypass: true, managedOnly: true };
const policy = { directory, installationId: 4, repositoryId: 5, remoteUrl: 'https://github.com/owner/app.git', private: true, defaultBranch: 'main', enabled: true, revision: 1, attestations };

async function renderPolicy(authorizationMode: 'development' | 'read' | null, initiallyApproved: boolean, run: (fixture: { host: HTMLElement; posts: Array<{ route: string; body: unknown }>; click: (element: HTMLElement) => Promise<void> }) => Promise<void>) {
  const browser = new Window({ url: 'http://localhost' });
  let currentPolicy: typeof policy | null = initiallyApproved ? policy : null;
  const posts: Array<{ route: string; body: unknown }> = [];
  const globals = {
    window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage,
    sessionStorage: browser.sessionStorage, HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
    Event: browser.Event, CustomEvent: browser.CustomEvent, ResizeObserver: browser.ResizeObserver,
    MutationObserver: browser.MutationObserver, getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser), cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = new URL(String(input), 'http://localhost').pathname;
      if (route === '/api/config/settings') return Response.json({});
      if (route.endsWith('/app/status')) return Response.json(authorizationMode
        ? { state: 'connected', storage: 'protected', setupAvailable: true, app, authorizationMode }
        : { state: 'unconfigured', storage: 'protected', setupAvailable: true });
      if (route.endsWith('/app/autonomy')) return Response.json({ policy: currentPolicy });
      if (route.endsWith('/app/installations')) return Response.json({ installations: [installation], nextPage: null });
      if (route.endsWith('/app/installations/4/repositories')) return Response.json({ repositories: [repo], nextPage: null });
      if (route.endsWith('/app/autonomy/enable')) {
        posts.push({ route, body: JSON.parse(String(init?.body)) });
        currentPolicy = policy;
        return Response.json({ policy: currentPolicy });
      }
      if (route.endsWith('/app/autonomy/revoke')) {
        posts.push({ route, body: JSON.parse(String(init?.body)) });
        currentPolicy = { ...policy, enabled: false, revision: 2 };
        return Response.json({ policy: currentPolicy });
      }
      throw new Error('Unexpected fixture route: ' + route);
    },
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const host = document.createElement('div'); document.body.append(host);
  const { createRoot } = await import('react-dom/client');
  const { I18nProvider } = await import('@/lib/i18n');
  const { ProjectGitHubAutonomySection } = await import('./ProjectGitHubAutonomySection');
  const root = createRoot(host);
  try {
    const settle = async () => { for (let tick = 0; tick < 20; tick += 1) await act(async () => { await Promise.resolve(); }); };
    await act(async () => root.render(<I18nProvider><ProjectGitHubAutonomySection directory={directory} /></I18nProvider>));
    await settle();
    await run({ host, posts, click: async (element) => { await act(async () => element.click()); await settle(); } });
  } finally {
    await act(async () => root.unmount());
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const button = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === label);
  if (!found) throw new Error(`Missing ${label}: ${host.textContent}`);
  return found;
};
const choice = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll<HTMLElement>('[role="radio"], [role="switch"], [role="checkbox"]')]
    .find(element => element.closest('div')?.textContent?.includes(label));
  if (!found) throw new Error(`Missing ${label}: ${host.textContent}`);
  return found;
};

test('development account does not grant project writes until selected repo and all four attestations are approved', async () => {
  await renderPolicy('development', false, async ({ host, posts, click }) => {
    expect(host.textContent).toContain('Not approved');
    await click(button(host, 'Review approval'));
    await click(choice(host, 'owner'));
    await click(choice(host, 'owner/app'));
    expect(host.textContent).toContain('owner/app · main · Private');
    expect(button(host, 'Approve managed operations').disabled).toBe(true);
    const confirmations = ['I reviewed the workflows', 'I protected the default', 'The App and agents cannot bypass', 'I trust this single-user server'];
    for (const label of confirmations) await click(choice(host, label));
    expect(posts).toEqual([]);
    expect(button(host, 'Approve managed operations').disabled).toBe(false);
    await click(button(host, 'Approve managed operations'));
    expect(posts.map(post => post.body)).toEqual([{ directory, installationId: 4, repositoryId: 5, expectedRevision: 0, expectedPrivate: true, expectedDefaultBranch: 'main', attestations }]);
    expect(host.textContent).toContain('Managed operations approved');
  });
});

test('read-only GitHub authorization never offers project write approval', async () => {
  await renderPolicy('read', false, async ({ host, posts }) => {
    expect(host.textContent).toContain('Authorize development');
    expect(host.textContent).not.toContain('Approve managed operations');
    expect(host.textContent).not.toContain('Review approval');
    expect(posts).toEqual([]);
  });
});

test('stored approval can be revoked after the account disconnects, without authorization to write', async () => {
  await renderPolicy(null, true, async ({ host, posts, click }) => {
    expect(host.textContent).toContain('Managed operations approved');
    expect(host.textContent).toContain('https://github.com/owner/app.git');
    await click(button(host, 'Revoke approval'));
    expect(posts.map(post => post.body)).toEqual([{ directory, expectedRevision: 1 }]);
    expect(host.textContent).toContain('Not approved');
    expect(host.textContent).not.toContain('Managed operations approved');
  });
});
