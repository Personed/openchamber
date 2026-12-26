import React from 'react';
import { captureRuntimeInstance, subscribeRuntimeEndpointChanged, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import { isDesktopShell } from '@/lib/desktop';
import { isCapacitorApp } from '@/lib/platform';
import { reportSettingsSaveState } from '@/lib/persistence';
import { GitHubAppRequestError, readGitHubAppSettings, type GitHubAppSettingsStatus } from '@/lib/github-app-settings';
import { enableGitHubAutonomy, GitHubAutonomyError, readGitHubAutonomy, revokeGitHubAutonomy, type GitHubAutonomyFailure, type GitHubAutonomyPolicy, type GitHubAutonomySelection } from '@/lib/api/github-autonomy';

type Access = 'loading' | 'browser-required' | 'storage-unavailable' | 'read' | 'development';
type View = { directory: string; isRuntimeCurrent: () => boolean; access: Access; policy: GitHubAutonomyPolicy | null };
const accessFor = (status: GitHubAppSettingsStatus): Access => status.state === 'storage-unavailable' || status.storage !== 'protected'
  ? 'storage-unavailable' : !status.setupAvailable ? 'browser-required'
    : status.state === 'connected' && status.app?.mode === 'development' && status.authorizationMode === 'development' ? 'development' : 'read';

export function useGitHubAutonomy(directory: string) {
  const [view, setView] = React.useState<View | null>(null);
  const [error, setError] = React.useState<GitHubAutonomyFailure | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [reviewing, setReviewing] = React.useState(false);
  const active = React.useRef<AbortController | null>(null);
  const directBrowser = !isDesktopShell() && !isCapacitorApp();
  const run = React.useCallback(async (operation: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (active.current) return;
    const controller = new AbortController();
    const runtimeCurrent = captureRuntimeInstance();
    active.current = controller;
    const current = () => active.current === controller && !controller.signal.aborted && runtimeCurrent();
    setBusy(true);
    setError(null);
    try { await operation(controller.signal, current); }
    catch (failure) { if (current()) setError(failure instanceof GitHubAutonomyError ? failure.reason : failure instanceof GitHubAppRequestError && [404, 501].includes(failure.status) ? 'unsupported' : 'unavailable'); }
    finally {
      if (current()) setBusy(false);
      if (active.current === controller) active.current = null;
    }
  }, []);
  const refresh = React.useCallback(() => run(async (signal, current) => {
    const isRuntimeCurrent = captureRuntimeInstance();
    setReviewing(false);
    setView(null);
    if (!directBrowser) { setView({ directory, isRuntimeCurrent, access: 'browser-required', policy: null }); return; }
    const status = await readGitHubAppSettings(signal, current);
    if (!current()) return;
    const access = accessFor(status);
    const policy = access === 'read' || access === 'development' ? await readGitHubAutonomy(directory, signal, current) : null;
    if (current()) setView({ directory, isRuntimeCurrent, access, policy });
  }), [directory, directBrowser, run]);
  React.useEffect(() => {
    const reset = () => {
      active.current?.abort();
      active.current = null;
      setView(null);
      setError(null);
      setBusy(false);
      setReviewing(false);
    };
    const unsubscribeWillChange = subscribeRuntimeEndpointWillChange(reset);
    const unsubscribeChanged = subscribeRuntimeEndpointChanged(() => { void refresh(); });
    reset();
    void refresh();
    return () => {
      active.current?.abort();
      active.current = null;
      unsubscribeWillChange(); unsubscribeChanged();
    };
  }, [refresh]);
  const currentView = view?.directory === directory && view.isRuntimeCurrent() ? view : null;
  const access = currentView?.access ?? 'loading';
  const policy = currentView?.policy ?? null;
  const mutate = (selection?: GitHubAutonomySelection) => run(async (signal, current) => {
    if (!currentView?.isRuntimeCurrent() || (selection ? access !== 'development' : !policy?.enabled)) return;
    const expectedRevision = policy?.revision ?? 0;
    reportSettingsSaveState('saving');
    try {
      const next = selection
        ? await enableGitHubAutonomy(directory, expectedRevision, selection, signal, current)
        : await revokeGitHubAutonomy(directory, expectedRevision, signal, current);
      if (!current()) return;
      setView({ ...currentView, policy: next });
      setReviewing(false);
      reportSettingsSaveState('saved');
    } catch (failure) {
      if (current()) {
        setReviewing(false);
        reportSettingsSaveState('error');
      }
      throw failure;
    }
  });
  return { access, policy, error, busy, reviewing, setReviewing, refresh, enable: (selection: GitHubAutonomySelection) => mutate(selection), revoke: () => mutate() };
}
