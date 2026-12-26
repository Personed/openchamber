import React from 'react';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { githubProjectImport, GitHubProjectImportError, type GitHubProjectImportFailure, type GitHubProjectStatus, type GitHubProjectPage } from '@/lib/api/github-project-import';

export type GitHubProjectPickerStatus = GitHubProjectStatus | GitHubProjectImportFailure | 'loading';

export function useGitHubProjectStatus(enabled: boolean, runtimeKey: string) {
  const [loaded, setLoaded] = React.useState<{ runtimeKey: string; status: GitHubProjectPickerStatus } | null>(null);
  const [revision, setRevision] = React.useState(0);
  const refresh = React.useCallback(() => { setLoaded(null); setRevision(value => value + 1); }, []);
  React.useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const isCurrent = captureRuntimeInstance();
    const deliver = (status: GitHubProjectPickerStatus) => {
      if (!controller.signal.aborted && isCurrent()) setLoaded({ runtimeKey, status });
    };
    void githubProjectImport.status(controller.signal).then(deliver, error => deliver(error instanceof GitHubProjectImportError ? error.reason : 'unavailable'));
    return () => { controller.abort(); setLoaded(null); };
  }, [enabled, revision, runtimeKey]);
  return { status: enabled && loaded?.runtimeKey === runtimeKey ? loaded.status : 'loading' as const, refresh };
}

type PageState<T> = GitHubProjectPage<T> & { phase: 'loading' | 'ready' | 'error'; error?: GitHubProjectImportFailure };

export function useGitHubPages<T extends { id: number }>(fetchPage: (page: number, signal: AbortSignal) => Promise<GitHubProjectPage<T>>) {
  const [state, setState] = React.useState<PageState<T>>({ phase: 'loading', items: [], nextPage: 1 });
  const inFlight = React.useRef<AbortController | null>(null);
  const fetchNext = React.useCallback(async (page: number) => {
    if (inFlight.current) return;
    const controller = new AbortController();
    const isCurrent = captureRuntimeInstance();
    inFlight.current = controller;
    setState(previous => ({ ...previous, phase: 'loading', error: undefined }));
    try {
      const result = await fetchPage(page, controller.signal);
      if (controller.signal.aborted || !isCurrent()) return;
      setState(previous => ({ phase: 'ready', items: [...new Map([...(page === 1 ? [] : previous.items), ...result.items].map(item => [item.id, item])).values()], nextPage: result.nextPage }));
    } catch (error) {
      if (!controller.signal.aborted && isCurrent()) setState(previous => ({ ...previous, phase: 'error', error: error instanceof GitHubProjectImportError ? error.reason : 'unavailable' }));
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, [fetchPage]);
  React.useEffect(() => {
    void fetchNext(1);
    return () => { inFlight.current?.abort(); inFlight.current = null; };
  }, [fetchNext]);
  return { ...state, loadMore: () => { if (state.nextPage !== null) void fetchNext(state.nextPage); } };
}

export function useGitHubImportController() {
  const controller = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => controller.current?.abort(), []);
  return controller;
}
