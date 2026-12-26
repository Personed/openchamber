import React from 'react';

export type CloneSource = 'github' | 'url';

export const resolveCloneSource = (canImportFromGitHub: boolean, requested: CloneSource | null): CloneSource => (
  canImportFromGitHub && requested !== 'url' ? 'github' : 'url'
);

export function useCloneSource(canImportFromGitHub: boolean) {
  const [requested, setRequested] = React.useState<CloneSource | null>(null);
  const source = resolveCloneSource(canImportFromGitHub, requested);
  const reset = React.useCallback(() => setRequested(null), []);
  return { source, select: setRequested, reset };
}
