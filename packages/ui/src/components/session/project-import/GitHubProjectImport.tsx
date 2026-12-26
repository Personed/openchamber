import React from 'react';
import { toast } from '@/components/ui';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useI18n } from '@/lib/i18n';
import type { GitHubProjectPickerStatus } from '@/hooks/useGitHubProjectImport';
import { GitHubProjectPicker } from './GitHubProjectPicker';

export function GitHubProjectImport({
  status,
  runtimeKey,
  isMobile,
  onRefresh,
  onOpenSettings,
  onOpenDraft,
}: {
  status: GitHubProjectPickerStatus;
  runtimeKey: string;
  isMobile: boolean;
  onRefresh: () => void;
  onOpenSettings: () => void;
  onOpenDraft: (projectId: string, projectPath: string) => void;
}) {
  const { t } = useI18n();
  const addProject = useProjectsStore((state) => state.addProject);
  const openContextSurface = useUIStore((state) => state.openContextSurface);
  const mobileActions = useMobileAppActions();

  return (
    <GitHubProjectPicker
      status={status}
      runtimeKey={runtimeKey}
      isMobile={isMobile}
      onRefresh={onRefresh}
      onOpenSettings={onOpenSettings}
      onImported={async (path, name, isCurrent, setupRequired) => {
        if (!isCurrent()) return false;
        const project = await addProject(path, { label: name });
        if (!project || !isCurrent()) return false;
        onOpenDraft(project.id, project.path);
        if (setupRequired) {
          if (mobileActions) mobileActions.openChanges();
          else openContextSurface(project.path, 'git');
          toast.warning(t('directoryExplorerDialog.clone.setupRequired'));
        }
        return true;
      }}
    />
  );
}
