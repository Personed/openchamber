import React from 'react';
import { isDesktopShell } from '@/lib/desktop';
import { isCapacitorApp } from '@/lib/platform';
import { captureRuntimeInstance, subscribeRuntimeEndpointChanged, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import { afterDelay } from '@/lib/timing/afterDelay';
import {
  completeGitHubAppSetup,
  disconnectGitHubApp,
  GitHubAppRequestError,
  prepareGitHubAppManifest,
  prepareGitHubAppOAuth,
  readGitHubAppSettings,
  type GitHubAppSettingsStatus,
  type GitHubAppMode,
} from '@/lib/github-app-settings';

type PreparedSetup =
  | { kind: 'manifest'; action: string; manifest: string }
  | { kind: 'oauth'; url: string };

type SetupError = 'failed' | 'unsupported' | 'permissions';

export const useGitHubAppSettings = () => {
  const [status, setStatus] = React.useState<GitHubAppSettingsStatus | null>(null);
  const [prepared, setPrepared] = React.useState<PreparedSetup | null>(null);
  const [organization, setOrganization] = React.useState('');
  const [manifestMode, setManifestMode] = React.useState<GitHubAppMode>('read');
  const [error, setError] = React.useState<SetupError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const activeRequest = React.useRef<AbortController | null>(null);
  const browserSetup = !isDesktopShell() && !isCapacitorApp();

  const run = React.useCallback(async (action: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>) => {
    if (activeRequest.current) return;
    const controller = new AbortController();
    const runtimeCurrent = captureRuntimeInstance();
    const isCurrent = () => activeRequest.current === controller && !controller.signal.aborted && runtimeCurrent();
    activeRequest.current = controller;
    setBusy(true);
    setError(null);
    try {
      await action(controller.signal, isCurrent);
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof GitHubAppRequestError && failure.code === 'GITHUB_APP_PERMISSION_MISMATCH' ? 'permissions' : failure instanceof GitHubAppRequestError && [404, 501].includes(failure.status) ? 'unsupported' : 'failed');
    } finally {
      if (isCurrent()) setBusy(false);
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, []);

  const refresh = React.useCallback(() => run(async (signal, isCurrent) => {
    let next = await readGitHubAppSettings(signal, isCurrent);
    if (!isCurrent()) return;
    if (next.setupAvailable && browserSetup && next.pending?.phase === 'returned') {
      setPrepared(null);
      next = await completeGitHubAppSetup(signal, isCurrent);
    }
    if (!isCurrent()) return;
    setStatus(next);
    if (!next.pending || !next.setupAvailable) setPrepared(null);
  }), [browserSetup, run]);

  React.useEffect(() => {
    const reset = () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
      setStatus(null);
      setPrepared(null);
      setError(null);
      setBusy(false);
      setOrganization('');
      setManifestMode('read');
    };
    const unsubscribeWillChange = subscribeRuntimeEndpointWillChange(reset);
    const unsubscribeChanged = subscribeRuntimeEndpointChanged(() => { void refresh(); });
    void refresh();
    return () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
      unsubscribeWillChange();
      unsubscribeChanged();
    };
  }, [refresh]);

  React.useEffect(() => {
    if (!status?.pending || !status.setupAvailable || !browserSetup || busy || error) return;
    return afterDelay(2500, () => { void refresh(); });
  }, [status, browserSetup, busy, error, refresh]);

  const start = (kind: PreparedSetup['kind'], mode: GitHubAppMode = 'read') => run(async (signal, isCurrent) => {
    const next = kind === 'manifest'
      ? { kind, ...await prepareGitHubAppManifest(organization.trim(), mode, signal, isCurrent) }
      : { kind, ...await prepareGitHubAppOAuth(mode, signal, isCurrent) };
    if (!isCurrent()) return;
    setPrepared(next);
    setStatus((previous) => previous ? { ...previous, pending: { kind, phase: 'waiting' } } : previous);
  });

  const disconnect = () => run(async (signal, current) => {
    const next = await disconnectGitHubApp(signal, current);
    if (!current()) return;
    setStatus(next);
    setPrepared(null);
    setManifestMode('read');
  });

  return {
    status, prepared, organization, setOrganization, manifestMode, setManifestMode, error, busy,
    canSetup: status?.setupAvailable && browserSetup && !error,
    start, refresh, disconnect,
  };
};
