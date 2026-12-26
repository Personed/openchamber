import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsCheckboxRow, SettingsControlGroup, SettingsRadioGroup, SettingsRadioOption, SettingsSection, SETTINGS_HELPER_CLASS } from '@/components/sections/shared/SettingsSection';
import { useI18n } from '@/lib/i18n';
import { githubProjectImport, type GitHubProjectInstallation } from '@/lib/api/github-project-import';
import { useGitHubPages } from '@/hooks/useGitHubProjectImport';
import { useGitHubAutonomy } from '@/hooks/useGitHubAutonomy';
import type { GitHubAutonomySelection } from '@/lib/api/github-autonomy';

const attestations = ['reviewedWorkflows', 'protectedRefs', 'noBypass', 'managedOnly'] as const;

function CatalogStatus({ phase, empty, more, loadMore, kind, busy }: { phase: 'loading' | 'ready' | 'error'; empty: boolean; more: boolean; loadMore: () => void; kind: 'account' | 'repository'; busy: boolean }) {
  const { t } = useI18n();
  return <div className="flex flex-wrap items-center gap-2">
    {phase === 'loading' ? <p role="status" className={SETTINGS_HELPER_CLASS}>{t('common.loading')}</p>
      : phase === 'error' ? <p role="alert" className="typography-meta text-[var(--status-error-text)]">{t('githubProjectImport.error.unavailable')}</p>
        : empty ? <p className={SETTINGS_HELPER_CLASS}>{t(kind === 'account' ? 'githubProjectImport.noAccounts' : 'githubProjectImport.empty')}</p> : null}
    {phase === 'error' || (phase === 'ready' && more) ? <Button size="sm" variant="outline" disabled={busy} onClick={loadMore}>{t(phase === 'error' ? 'directoryExplorerDialog.browse.retry' : kind === 'account' ? 'githubProjectImport.loadAccounts' : 'githubProjectImport.loadRepositories')}</Button> : null}
  </div>;
}

function ApprovalForm({ installationId, repositoryId, repository, defaultBranch, isPrivate, busy, onApprove }: { installationId: number; repositoryId: number; repository: string; defaultBranch: string; isPrivate: boolean; busy: boolean; onApprove: (selection: GitHubAutonomySelection) => void }) {
  const { t } = useI18n();
  const [confirmed, setConfirmed] = React.useState<Record<(typeof attestations)[number], boolean>>({ reviewedWorkflows: false, protectedRefs: false, noBypass: false, managedOnly: false });
  return <SettingsControlGroup title={t('settings.githubAutonomy.review')} contentClassName="space-y-3">
    <p className="typography-meta text-foreground wrap-anywhere">{repository} · {defaultBranch} · {t(isPrivate ? 'settings.githubAutonomy.private' : 'settings.githubAutonomy.public')}</p>
    <p className="typography-meta text-[var(--status-warning-text)]">{t('settings.githubAutonomy.scope')}</p>
    <div className="space-y-2">
      {attestations.map(key => <SettingsCheckboxRow key={key} checked={confirmed[key]} disabled={busy}
        label={t(`settings.githubAutonomy.${key}`)} onChange={checked => setConfirmed(previous => ({ ...previous, [key]: checked }))} />)}
    </div>
    <Button size="sm" disabled={busy || !attestations.every(key => confirmed[key])} onClick={() => onApprove({ installationId, repositoryId, expectedPrivate: isPrivate, expectedDefaultBranch: defaultBranch, attestations: { reviewedWorkflows: true, protectedRefs: true, noBypass: true, managedOnly: true } })}>
      {t('settings.githubAutonomy.approve')}
    </Button>
  </SettingsControlGroup>;
}

function RepositoryCatalog({ installation, busy, onApprove }: { installation: GitHubProjectInstallation; busy: boolean; onApprove: (selection: GitHubAutonomySelection) => void }) {
  const { t } = useI18n();
  const loadPage = React.useCallback((page: number, signal: AbortSignal) => githubProjectImport.repositories(installation.id, page, signal), [installation.id]);
  const catalog = useGitHubPages(loadPage);
  const [query, setQuery] = React.useState('');
  const [selected, setSelected] = React.useState<number | null>(null);
  const rows = catalog.items.filter(repo => repo.fullName.toLowerCase().includes(query.trim().toLowerCase()));
  const repo = catalog.phase === 'ready' ? rows.find(item => item.id === selected && !item.archived && !item.disabled) : undefined;
  return <div className="space-y-3">
    <SettingsControlGroup title={t('settings.githubAutonomy.repository')}>
      <Input value={query} className="h-8 max-w-64" disabled={busy} onChange={event => { setQuery(event.target.value); setSelected(null); }} aria-label={t('githubProjectImport.searchLoaded')} placeholder={t('githubProjectImport.searchLoaded')} />
      <div className="max-h-48 overflow-auto">
        <SettingsRadioGroup aria-label={t('settings.githubAutonomy.repository')}>
          {rows.map(item => <SettingsRadioOption key={item.id} selected={item.id === selected} disabled={busy || item.archived || item.disabled}
            label={<span className="wrap-anywhere" dir="auto">{item.fullName}</span>} description={item.disabled ? t('githubProjectImport.disabled') : item.archived ? t('githubProjectImport.archived') : t(item.private ? 'settings.githubAutonomy.private' : 'settings.githubAutonomy.public')}
            onSelect={() => setSelected(item.id)} />)}
        </SettingsRadioGroup>
      </div>
      <CatalogStatus phase={catalog.phase} empty={catalog.items.length === 0} kind="repository" busy={busy} more={catalog.nextPage !== null} loadMore={catalog.loadMore} />
      {catalog.phase === 'ready' && catalog.items.length > 0 && rows.length === 0 ? <p className={SETTINGS_HELPER_CLASS}>{t('githubProjectImport.noMatches')}</p> : null}
    </SettingsControlGroup>
    {repo ? <ApprovalForm key={repo.id} installationId={installation.id} repositoryId={repo.id} repository={repo.fullName} defaultBranch={repo.defaultBranch} isPrivate={repo.private} busy={busy} onApprove={onApprove} /> : null}
  </div>;
}

function ApprovalCatalog({ busy, onApprove }: { busy: boolean; onApprove: (selection: GitHubAutonomySelection) => void }) {
  const { t } = useI18n();
  const catalog = useGitHubPages(githubProjectImport.installations);
  const [selected, setSelected] = React.useState<number | null>(null);
  const installation = catalog.phase === 'ready' ? catalog.items.find(item => item.id === selected && !item.suspended) : undefined;
  return <div className="space-y-3">
    <SettingsControlGroup title={t('githubProjectImport.account')}>
      <div className="max-h-36 overflow-auto">
        <SettingsRadioGroup aria-label={t('githubProjectImport.account')}>
          {catalog.items.map(item => <SettingsRadioOption key={item.id} label={item.account.login} selected={item.id === selected} disabled={busy || item.suspended}
            description={t(item.repositorySelection === 'all' ? 'settings.githubAutonomy.allRepositories' : 'settings.githubAutonomy.selectedRepositories')}
            onSelect={() => setSelected(item.id)} />)}
        </SettingsRadioGroup>
      </div>
      <CatalogStatus phase={catalog.phase} empty={catalog.items.length === 0} kind="account" busy={busy} more={catalog.nextPage !== null} loadMore={catalog.loadMore} />
    </SettingsControlGroup>
    {installation ? <RepositoryCatalog key={installation.id} installation={installation} busy={busy} onApprove={onApprove} /> : null}
  </div>;
}

export function ProjectGitHubAutonomySection({ directory }: { directory: string }) {
  const { t } = useI18n();
  const { access, policy, error, busy, reviewing, setReviewing, refresh, enable, revoke } = useGitHubAutonomy(directory);
  const approved = policy?.enabled === true;
  return <SettingsSection title={t('settings.githubAutonomy.title')} description={t('settings.githubAutonomy.importRequired')} settingsItem="projects.github-autonomy" contentClassName="space-y-3">
    {access === 'loading' && !error ? <p role="status" className={SETTINGS_HELPER_CLASS}>{t('common.loading')}</p> : null}
    {access === 'browser-required' ? <p className={SETTINGS_HELPER_CLASS}>{t('settings.githubApp.browserRequired')}</p> : null}
    {access === 'storage-unavailable' ? <p className={SETTINGS_HELPER_CLASS}>{t('settings.githubApp.storageUnavailable')}</p> : null}
    {access === 'read' || access === 'development' ? <>
      <p role="status" className="typography-meta text-foreground">{t(approved ? 'settings.githubAutonomy.approved' : 'settings.githubAutonomy.notApproved')}</p>
      {approved && policy ? <>
        <p dir="auto" className="typography-meta text-muted-foreground wrap-anywhere">{policy.remoteUrl} · {policy.defaultBranch} · {t(policy.private ? 'settings.githubAutonomy.private' : 'settings.githubAutonomy.public')}</p>
        <p className={SETTINGS_HELPER_CLASS}>{t('settings.githubAutonomy.recheck')}</p>
        <p className="typography-meta text-[var(--status-warning-text)]">{t('settings.githubAutonomy.scope')}</p>
      </> : null}
      {access === 'read' ? <p className={SETTINGS_HELPER_CLASS}>{t('settings.githubAutonomy.connectDevelopment')}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {access === 'development' && !reviewing ? <Button size="sm" disabled={busy || Boolean(error)} onClick={() => setReviewing(true)}>{t('settings.githubAutonomy.review')}</Button> : null}
        {reviewing ? <Button variant="outline" size="sm" disabled={busy} onClick={() => setReviewing(false)}>{t('settings.common.actions.cancel')}</Button> : null}
        {approved ? <Button variant="outline" size="sm" disabled={busy || Boolean(error)} onClick={() => { void revoke(); }}>{t('settings.githubAutonomy.revoke')}</Button> : null}
      </div>
      {reviewing && access === 'development' && !error ? <ApprovalCatalog busy={busy} onApprove={(selection) => { void enable(selection); }} /> : null}
    </> : null}
    {error ? <p role="alert" className="typography-meta text-[var(--status-error-text)]">{t(error === 'conflict' ? 'settings.githubAutonomy.conflict' : error === 'access' ? 'settings.githubAutonomy.access' : error === 'unsupported' ? 'settings.githubApp.unsupported' : 'settings.githubApp.failed')}</p> : null}
    <Button variant="outline" size="sm" disabled={busy} onClick={() => { void refresh(); }}>{t('githubProjectImport.refresh')}</Button>
  </SettingsSection>;
}
