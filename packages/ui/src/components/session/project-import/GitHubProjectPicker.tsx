import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icon } from '@/components/icon/Icon';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { handleDropdownNavigationKey } from '@/components/ui/dropdown-navigation';
import { useI18n } from '@/lib/i18n';
import { isIMECompositionEvent } from '@/lib/ime';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { cn } from '@/lib/utils';
import { githubProjectImport, GitHubProjectImportError, type GitHubProjectImportClient, type GitHubProjectImportFailure, type GitHubProjectInstallation } from '@/lib/api/github-project-import';
import { useGitHubImportController, useGitHubPages, type GitHubProjectPickerStatus } from '@/hooks/useGitHubProjectImport';

export type GitHubProjectPickerProps = {
  status: GitHubProjectPickerStatus;
  runtimeKey: string;
  isMobile: boolean;
  client?: GitHubProjectImportClient;
  onOpenSettings: () => void;
  onRefresh: () => void;
  onImported: (path: string, name: string, isCurrent: () => boolean, setupRequired: boolean) => Promise<boolean>;
};

function GitHubProjectFailure({ failure }: { failure: GitHubProjectImportFailure }) {
  const { t } = useI18n();
  const label = failure === 'access' ? t('githubProjectImport.error.access')
    : failure === 'rate-limit' ? t('githubProjectImport.error.rateLimit')
      : failure === 'conflict' ? t('githubProjectImport.error.conflict')
        : failure === 'unsupported' ? t('settings.githubApp.unsupported') : t('githubProjectImport.error.unavailable');
  return <p role="alert" className="typography-ui-label text-status-error">{label}</p>;
}

function GitHubProjectEmpty({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-10 text-center typography-ui-label text-muted-foreground">{children}</div>;
}

type CatalogProps = Omit<GitHubProjectPickerProps, 'client' | 'status' | 'runtimeKey'> & { client: GitHubProjectImportClient };

function GitHubRepositoryList({ installation, client, isMobile, onImported, onOpenSettings, onRefresh, accounts }: CatalogProps & {
  installation: GitHubProjectInstallation; accounts: (busy: boolean) => React.ReactNode;
}) {
  const { t } = useI18n();
  const fetchPage = React.useCallback((page: number, signal: AbortSignal) => client.repositories(installation.id, page, signal), [client, installation.id]);
  const catalog = useGitHubPages(fetchPage);
  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<number | null>(null);
  const [importFailure, setImportFailure] = React.useState<GitHubProjectImportFailure | 'registration' | null>(null);
  const [importing, setImporting] = React.useState(false);
  const importController = useGitHubImportController();
  const listRef = React.useRef<HTMLDivElement>(null);
  const rows = React.useMemo(() => catalog.items.filter(repository => repository.fullName.toLowerCase().includes(query.trim().toLowerCase())), [catalog.items, query]);
  const selected = rows.find(repository => repository.id === selectedId && !repository.disabled);

  const add = async () => {
    if (!selected || importController.current || catalog.phase === 'error') return;
    const controller = new AbortController();
    const runtimeCurrent = captureRuntimeInstance();
    const isCurrent = () => !controller.signal.aborted && runtimeCurrent();
    importController.current = controller;
    setImporting(true);
    setImportFailure(null);
    try {
      const result = await client.importRepository(installation.id, selected.id, controller.signal);
      if (!isCurrent()) return;
      if (!await onImported(result.path, selected.name, isCurrent, result.setupRequired === true) && isCurrent()) setImportFailure('registration');
    } catch (error) {
      if (isCurrent()) setImportFailure(error instanceof GitHubProjectImportError ? error.reason : 'unavailable');
    } finally {
      if (importController.current === controller) importController.current = null;
      if (isCurrent()) setImporting(false);
    }
  };

  const navigate = (event: React.KeyboardEvent<HTMLElement>) => {
    if (isIMECompositionEvent(event)) return;
    const move = (key: 'ArrowDown' | 'ArrowUp') => {
      const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-github-repository]:not([disabled])') ?? []);
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = index < 0 ? (key === 'ArrowDown' ? 0 : buttons.length - 1) : index + (key === 'ArrowDown' ? 1 : -1);
      buttons[next]?.focus();
    };
    if (handleDropdownNavigationKey(event, move)) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    move(event.key);
    event.preventDefault();
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className={cn('flex shrink-0 items-center gap-1.5 pb-2', !isMobile && 'px-3 pt-2')}>
      {accounts(importing)}
      <Button variant="ghost" size={isMobile ? 'lg' : 'sm'} onClick={onRefresh} disabled={importing} aria-label={t('githubProjectImport.refresh')} title={t('githubProjectImport.refresh')}>
        <Icon name="refresh" className="size-4" />
      </Button>
    </div>
    <div className={cn('pb-2', !isMobile && 'px-3')}>
      <Input value={query} disabled={importing} onChange={event => { setQuery(event.target.value); setSelectedId(null); }} onKeyDown={navigate}
        placeholder={t('githubProjectImport.searchLoaded')} aria-label={t('githubProjectImport.searchLoaded')} inputSize={isMobile ? 'default' : 'compact'} className={isMobile ? 'h-9' : undefined} />
    </div>
    <ScrollableOverlay outerClassName="min-h-0 flex-1" disableHorizontal className={cn('pb-1', !isMobile && 'px-2')}>
      {catalog.phase === 'error' && <div className="flex flex-wrap items-center gap-2 px-2.5 py-2"><GitHubProjectFailure failure={catalog.error ?? 'unavailable'} />
        <Button size="xs" variant="outline" onClick={catalog.loadMore}>{t('directoryExplorerDialog.browse.retry')}</Button>
        {catalog.error === 'access' && <Button size="xs" variant="ghost" onClick={onOpenSettings}>{t('githubProjectImport.settings')}</Button>}
      </div>}
      <div ref={listRef} className="space-y-0.5">
        {rows.map(repository => <button key={repository.id} type="button" data-github-repository={repository.id}
          aria-pressed={selectedId === repository.id} disabled={repository.disabled || importing} onKeyDown={navigate}
          onClick={() => { setSelectedId(repository.id); setImportFailure(null); }}
          className={cn('flex w-full items-center gap-2 rounded-lg px-2.5 text-start typography-ui-label transition-colors hover:bg-interactive-hover focus-visible:bg-interactive-hover disabled:opacity-50',
            isMobile ? 'min-h-11' : 'h-8', selectedId === repository.id && 'bg-interactive-selection text-interactive-selection-foreground')}>
          <Icon name={repository.private ? 'lock' : 'git-branch'} className="size-4 shrink-0 text-muted-foreground" />
          <span dir="auto" title={repository.fullName} className="oc-ui-start-align min-w-0 flex-1 truncate">{repository.fullName}</span>
          {repository.disabled ? <span className="typography-meta text-muted-foreground">{t('githubProjectImport.disabled')}</span>
            : repository.archived ? <span className="typography-meta text-muted-foreground">{t('githubProjectImport.archived')}</span> : null}
          {selectedId === repository.id && <Icon name="check" className="size-4 shrink-0" />}
        </button>)}
      </div>
      {catalog.phase === 'loading' && <GitHubProjectEmpty>{t('githubProjectImport.loading')}</GitHubProjectEmpty>}
      {catalog.phase === 'ready' && rows.length === 0 && <GitHubProjectEmpty>{catalog.items.length === 0 ? t('githubProjectImport.empty') : t('githubProjectImport.noMatches')}</GitHubProjectEmpty>}
      {catalog.phase === 'ready' && catalog.nextPage !== null && <div className="px-2.5 py-2"><Button variant="outline" size={isMobile ? 'lg' : 'sm'} disabled={importing} onClick={catalog.loadMore}>{t('githubProjectImport.loadRepositories')}</Button></div>}
    </ScrollableOverlay>
    <div className={cn('flex shrink-0 flex-col gap-1.5 pb-2', !isMobile && 'px-3 pt-2')}>
      {importFailure === 'registration' ? <p role="alert" className="typography-ui-label text-status-error">{t('githubProjectImport.error.registration')}</p>
        : importFailure && <GitHubProjectFailure failure={importFailure} />}
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 typography-micro text-muted-foreground">{t('githubProjectImport.readAccess')}</span>
        <Button size={isMobile ? 'lg' : 'sm'} disabled={!selected || importing || catalog.phase === 'error'} onClick={() => void add()}>
          {importing ? t('directoryExplorerDialog.actions.cloning') : t('directoryExplorerDialog.actions.cloneAndAdd')}
        </Button>
      </div>
    </div>
  </div>;
}

function GitHubInstallationCatalog(props: CatalogProps) {
  const { client, isMobile, onOpenSettings, onRefresh } = props;
  const { t } = useI18n();
  const fetchPage = React.useCallback((page: number, signal: AbortSignal) => client.installations(page, signal), [client]);
  const catalog = useGitHubPages(fetchPage);
  const [installationId, setInstallationId] = React.useState('');
  const installation = catalog.items.find(entry => String(entry.id) === installationId && !entry.suspended)
    ?? catalog.items.find(entry => !entry.suspended);
  const selector = (busy: boolean) => (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <Select disabled={busy} value={installation ? String(installation.id) : ''} onValueChange={setInstallationId}>
        <SelectTrigger aria-label={t('githubProjectImport.account')} className={cn('min-w-0 max-w-full', isMobile && 'min-h-9')}><SelectValue>{installation?.account.login}</SelectValue></SelectTrigger>
        <SelectContent>{catalog.items.map(entry => <SelectItem key={entry.id} value={String(entry.id)} disabled={entry.suspended}>{entry.account.login}</SelectItem>)}</SelectContent>
      </Select>
      {catalog.phase === 'ready' && catalog.nextPage !== null && <Button size="xs" variant="ghost" disabled={busy} onClick={catalog.loadMore}>{t('githubProjectImport.loadAccounts')}</Button>}
      {catalog.phase === 'error' && <Button size="xs" variant="ghost" disabled={busy} onClick={catalog.loadMore}>{t('directoryExplorerDialog.browse.retry')}</Button>}
    </div>
  );
  if (installation) return <>{catalog.phase === 'error' && <div className="px-2.5 py-2"><GitHubProjectFailure failure={catalog.error ?? 'unavailable'} /></div>}
    <GitHubRepositoryList key={installation.id} {...props} installation={installation} accounts={selector} /></>;
  return <GitHubProjectEmpty>
    {catalog.phase === 'loading' ? t('githubProjectImport.loading') : catalog.phase === 'error' ? <GitHubProjectFailure failure={catalog.error ?? 'unavailable'} />
      : catalog.items.length > 0 ? t('githubProjectImport.error.access') : t('githubProjectImport.noAccounts')}
    {catalog.phase === 'error' && <Button size={isMobile ? 'lg' : 'sm'} variant="outline" onClick={catalog.loadMore}>{t('directoryExplorerDialog.browse.retry')}</Button>}
    {catalog.phase === 'ready' && catalog.nextPage !== null && <Button size={isMobile ? 'lg' : 'sm'} variant="outline" onClick={catalog.loadMore}>{t('githubProjectImport.loadAccounts')}</Button>}
    {catalog.phase !== 'loading' && <><Button variant="outline" size={isMobile ? 'lg' : 'sm'} onClick={onRefresh}>{t('githubProjectImport.refresh')}</Button>
      <Button size={isMobile ? 'lg' : 'sm'} onClick={onOpenSettings}>{t('githubProjectImport.settings')}</Button></>}
  </GitHubProjectEmpty>;
}

export function GitHubProjectPicker({ status, runtimeKey, client = githubProjectImport, ...props }: GitHubProjectPickerProps) {
  const { t } = useI18n();
  if (status === 'connected') return <GitHubInstallationCatalog key={runtimeKey} client={client} {...props} />;
  const setup = status === 'unconfigured' || status === 'registered' || status === 'reauth-required' || status === 'access';
  return <GitHubProjectEmpty>
    {status === 'loading' ? t('githubProjectImport.loading') : setup ? t('githubProjectImport.connect')
      : status === 'storage-unavailable' ? t('settings.githubApp.storageUnavailable')
        : status === 'browser-required' ? t('settings.githubApp.browserRequired')
          : <GitHubProjectFailure failure={status === 'rate-limit' || status === 'unsupported' ? status : 'unavailable'} />}
    {setup && <Button size={props.isMobile ? 'lg' : 'sm'} onClick={props.onOpenSettings}>{t('githubProjectImport.settings')}</Button>}
    {status !== 'loading' && <Button variant="outline" size={props.isMobile ? 'lg' : 'sm'} onClick={props.onRefresh}>{t('githubProjectImport.refresh')}</Button>}
  </GitHubProjectEmpty>;
}
