import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { resolveCloneSource } from './cloneSource';

test('a connected GitHub App defaults to GitHub and keeps an explicit URL choice', () => {
  expect(resolveCloneSource(true, null)).toBe('github');
  expect(resolveCloneSource(true, 'github')).toBe('github');
  expect(resolveCloneSource(true, 'url')).toBe('url');
});

test('a disconnected GitHub App always leaves the URL clone flow', () => {
  expect(resolveCloneSource(false, null)).toBe('url');
  expect(resolveCloneSource(false, 'github')).toBe('url');
  expect(resolveCloneSource(false, 'url')).toBe('url');
});

for (const isMobile of [false, true]) {
  test(`the source switch exposes both clone sources and reports the chosen one (${isMobile ? 'mobile' : 'desktop'})`, async () => {
    const browser = new Window({ url: 'http://localhost' });
    const globals = {
      window: browser,
      document: browser.document,
      navigator: browser.navigator,
      localStorage: browser.localStorage,
      sessionStorage: browser.sessionStorage,
      HTMLElement: browser.HTMLElement,
      Element: browser.Element,
      Node: browser.Node,
      Event: browser.Event,
      CustomEvent: browser.CustomEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    Object.assign(globalThis, globals);
    const host = document.createElement('div');
    document.body.append(host);
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { CloneSourceSwitch } = await import('./CloneSourceSwitch');
    const root = createRoot(host);
    const changes: string[] = [];
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <CloneSourceSwitch source="github" isMobile={isMobile} onChange={(source) => changes.push(source)} />
          </I18nProvider>,
        );
      });
      const buttons = () => Array.from(host.querySelectorAll('button'));
      expect(host.querySelector('[role="group"][aria-label="Clone source"]')).not.toBeNull();
      expect(buttons().map((button) => button.textContent)).toEqual(['From GitHub', 'Repository URL']);
      expect(buttons()[0]?.getAttribute('aria-pressed')).toBe('true');
      expect(buttons()[1]?.getAttribute('aria-pressed')).toBe('false');

      await act(async () => { buttons()[1]?.click(); });
      expect(changes).toEqual(['url']);

      await act(async () => { buttons()[0]?.click(); });
      expect(changes).toEqual(['url', 'github']);
    } finally {
      await act(async () => root.unmount());
      await browser.happyDOM.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
}
