import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useGitRepoStatusMap, useGitStore } from './useGitStore';
import {
  getSourceControlStatusKey,
  selectEntryVisualSummary,
  useFreshestSourceControlVisualSummaryForBranch,
  useGitHubPrStatusStore,
  type PrVisualSummary,
} from './useGitHubPrStatusStore';
import { getRuntimeKey } from '@/lib/runtime-switch';

const makePrEntry = (index: number, branch = `feat-${index}`): Parameters<typeof selectEntryVisualSummary>[0][string] => ({
  status: {
    connected: true,
    repo: { owner: 'acme', repo: 'app' },
    branch,
    pr: {
      number: index + 1,
      title: `PR ${index + 1}`,
      body: '',
      state: 'open',
      draft: false,
      url: `https://github.com/acme/app/pull/${index + 1}`,
      head: branch,
      base: 'main',
      mergeable: true,
      mergeableState: 'clean',
    },
    checks: null,
    canMerge: true,
  },
  isLoading: false,
  error: null,
  isInitialStatusResolved: true,
  lastRefreshAt: 1,
  lastDiscoveryPollAt: 1,
  watchers: 1,
  params: null,
  identity: null,
  resolvedRemoteName: null,
  paramsRevision: 0,
});

describe('store selector referential stability (React #185 regression)', () => {
  let win: Window;
  let root: Root;
  let container: HTMLDivElement;
  let restoreGlobals: () => void;

  beforeEach(() => {
    win = new Window({ url: 'http://localhost' });
    const globals = {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    restoreGlobals = () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      await win.happyDOM.close();
      restoreGlobals();
    }
  });

  test('useGitRepoStatusMap converges cleanly when directories contains duplicate paths', async () => {
    useGitStore.setState({ directories: new Map() });
    let renders = 0;

    function Probe({ directories }: { directories: string[] }) {
      renders += 1;
      const map = useGitRepoStatusMap(directories, true);
      return <div data-size={map.size}>{map.size}</div>;
    }

    await act(async () => {
      root.render(<Probe directories={['/repo/a', '/repo/a', '/repo/b']} />);
    });

    expect(container.textContent).toBe('2');
    expect(renders).toBeLessThan(5);
  });

  test('selectEntryVisualSummary preserves object identity across more than 300 active entries', () => {
    const entries: Parameters<typeof selectEntryVisualSummary>[0] = {};
    for (let i = 0; i < 350; i += 1) {
      entries[`k${i}`] = makePrEntry(i);
    }

    const firstPass = Object.keys(entries).map((key) => selectEntryVisualSummary(entries, key));
    const secondPass = Object.keys(entries).map((key) => selectEntryVisualSummary(entries, key));

    expect(firstPass[0]).not.toBeNull();
    for (let i = 0; i < firstPass.length; i += 1) {
      expect(secondPass[i]).toBe(firstPass[i]);
    }
  });

  test('useFreshestSourceControlVisualSummaryForBranch keeps stable reference across status refreshes with identical signature', async () => {
    const runtimeKey = getRuntimeKey();
    const context = {
      provider: 'github' as const,
      instance: 'github.com',
      accountId: 'acc_1',
      repositoryId: 'repo_1',
      bindingRevision: 1,
      directory: '/repo/app',
      primaryRemote: 'origin',
    };
    const key = getSourceControlStatusKey(context, 'feat-stable');
    const store = useGitHubPrStatusStore.getState();
    const requestId = store.beginActiveContextsLoad(runtimeKey, '/repo/app', 'probe');
    store.commitActiveContexts(runtimeKey, '/repo/app', 'probe', requestId, [context]);
    useGitHubPrStatusStore.setState((state) => ({
      entries: { ...state.entries, [key]: makePrEntry(42, 'feat-stable') },
    }));

    const seen: Array<PrVisualSummary | null> = [];
    function Probe() {
      const summary = useFreshestSourceControlVisualSummaryForBranch('/repo/app', 'feat-stable');
      seen.push(summary);
      return <div>{summary?.number ?? 'none'}</div>;
    }

    await act(async () => {
      root.render(<Probe />);
    });

    const initial = seen.at(-1);
    expect(initial?.number).toBe(43);

    await act(async () => {
      useGitHubPrStatusStore.setState((state) => ({
        entries: {
          ...state.entries,
          [key]: { ...makePrEntry(42, 'feat-stable'), lastRefreshAt: 2 },
        },
      }));
    });

    expect(seen.length).toBe(1);
    expect(seen[0]).toBe(initial);
  });
});
