import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { act } from 'react';
import { Window } from 'happy-dom';

describe('idle maintenance history', () => {
  const browser = new Window({ url: 'http://localhost/' });
  const globals = {
    window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage,
    Node: browser.Node, Element: browser.Element, HTMLElement: browser.HTMLElement,
    Event: browser.Event, CustomEvent: browser.CustomEvent, KeyboardEvent: browser.KeyboardEvent,
    MutationObserver: browser.MutationObserver, ResizeObserver: browser.ResizeObserver,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
    cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

  const compact = { id: 'c', sessionId: 'sample', kind: 'compact', status: 'done', at: 1 };
  let rows: unknown[] = [];
  let failure = false;
  const answer = async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input, 'http://localhost/').pathname;
    // A non-transient failure: runtimeFetch retries a 503 through a restart window.
    if (path === '/api/idle-maintenance') return failure ? new Response(null, { status: 500 }) : Response.json(rows);
    if (path === '/api/location') return Response.json({ directory: '/demo', project: { directory: '/demo' } });
    if (path === '/api/session') return Response.json({ data: [] });
    return Response.json({});
  };

  let fetchSpy: { mockRestore: () => void };
  let mount: () => Promise<void>;
  let unmount: () => Promise<void>;
  let host: HTMLElement;

  beforeAll(async () => {
    Object.assign(globalThis, globals);
    host = document.createElement('div');
    document.body.append(host);
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(answer, { preconnect: () => {} }));
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { IdleMaintenanceSettings } = await import('./IdleMaintenanceSettings');
    mount = async () => {
      const root = createRoot(host);
      unmount = async () => { await act(async () => root.unmount()); };
      await act(async () => root.render(<I18nProvider><IdleMaintenanceSettings /></I18nProvider>));
    };
  });

  afterEach(async () => {
    await unmount();
    failure = false;
    rows = [];
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    host.remove();
    await browser.happyDOM.close();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const refresh = async () => {
    const button = host.querySelector<HTMLButtonElement>('[data-settings-item="sessions.maintenance-history"] > button');
    if (!button) throw new Error('History button missing');
    await act(async () => button.click());
  };
  const values = () => Array.from(host.querySelectorAll('dl dd'), (el) => el.textContent);

  test('only completed pairs affect the net reduction and a failed refresh keeps the last reading', async () => {
    rows = [compact];
    await mount();
    await refresh();
    expect(values()).toEqual(['—', '0 / 1']);
    const context = { before: 90_000, limit: 100_000, after: 20_000, growth: 5000 };
    rows = [
      compact,
      { ...compact, id: 'a', context },
      { ...compact, id: 'b', context: { ...context, after: 91_000 } },
      { ...compact, id: 'queued', status: 'requested', context },
      { ...compact, id: 'd', kind: 'dream', status: 'saved', consolidated: true },
      { ...compact, id: 'e', kind: 'dream', status: 'empty', duplicate: true },
    ];
    await refresh();
    expect(values()).toEqual(['69,000', '2 / 3', '0', '1', '1']);
    expect(host.textContent).toContain('90,000 (90%) → 20,000');
    failure = true;
    await refresh();
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(values()[0]).toBe('69,000');
  });
});
