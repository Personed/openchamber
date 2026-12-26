import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog';
import { SettingsChipGroup, SettingsControlGroup, SettingsFieldRow } from '@/components/sections/shared/SettingsSection';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { useI18n } from '@/lib/i18n';
import { useGitHubAppSettings } from '@/hooks/useGitHubAppSettings';

export const GitHubAppInstallationSection: React.FC = () => {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirmDialog();
  const { status, prepared, organization, setOrganization, manifestMode, setManifestMode, error, busy, canSetup, start, refresh, disconnect } = useGitHubAppSettings();

  const confirmDisconnect = async () => {
    const isCurrent = captureRuntimeInstance();
    if (!await confirm({
      title: t('settings.githubApp.disconnect'),
      message: t('settings.githubApp.disconnectConfirm'),
      action: t('settings.githubApp.disconnect'),
      destructive: true,
    }) || !isCurrent()) return;
    await disconnect();
  };

  const statusText = status?.state === 'connected'
    ? (status.user ? t('settings.githubApp.connected', { login: status.user.login }) : t('settings.sourceControl.provider.status.connected'))
    : status?.state === 'registered'
      ? t('settings.githubApp.registered')
      : status?.state === 'reauth-required'
        ? t('settings.githubApp.reauthorize')
        : t('settings.githubApp.notConnected');

  return (
    <SettingsControlGroup title="GitHub App" description={t('settings.githubApp.description')}>
      {error || !status ? null : (
        <div className="min-w-0 space-y-1 typography-meta text-muted-foreground">
          {status.app ? <p className="wrap-anywhere">{status.app.owner.login}/{status.app.slug}</p> : null}
          <p role="status">{statusText}</p>
          {status.state === 'connected' && status.app ? <p>{t(status.authorizationMode === 'development' && status.app.mode === 'development'
            ? 'settings.githubApp.developmentAuthorization' : 'settings.githubApp.readAuthorization')}</p> : null}
          {status.storage !== 'protected' || status.state === 'storage-unavailable'
            ? <p className="text-[var(--status-warning-text)]">{t('settings.githubApp.storageUnavailable')}</p>
            : !canSetup ? <p>{t('settings.githubApp.browserRequired')}</p> : null}
        </div>
      )}
      {canSetup && status?.state === 'unconfigured' && !prepared ? (
        <div className="space-y-2">
          <SettingsFieldRow label={t('settings.githubApp.organization')} info={t('settings.githubApp.organizationHint')}>
            <Input
              value={organization}
              onChange={(event) => setOrganization(event.target.value)}
              className="h-8 min-w-0 max-w-64 rounded-md"
              aria-label={t('settings.githubApp.organization')}
              disabled={busy}
            />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.githubApp.permissions')}>
            <SettingsChipGroup aria-label={t('settings.githubApp.permissions')} value={manifestMode} onChange={setManifestMode} options={[
              { value: 'read', label: t('settings.githubApp.read'), disabled: busy },
              { value: 'development', label: t('settings.githubApp.development'), disabled: busy },
            ]} />
          </SettingsFieldRow>
          {manifestMode === 'development' ? <p className="typography-meta text-[var(--status-warning-text)]">{t('settings.githubApp.developmentScope')}</p> : null}
          <Button size="sm" onClick={() => { void start('manifest', manifestMode); }} disabled={busy}>{t('settings.githubApp.create')}</Button>
        </div>
      ) : null}
      {canSetup && prepared?.kind === 'manifest' ? (
        <form action={prepared.action} method="post" target="_blank" rel="noopener noreferrer">
          <input type="hidden" name="manifest" value={prepared.manifest} />
          <Button size="sm" type="submit" disabled={busy}>{t('settings.githubApp.continue')}</Button>
        </form>
      ) : null}
      {canSetup && status?.app ? (
        <div className="space-y-2">
          <p className="typography-meta text-muted-foreground">{t('settings.githubApp.developmentScope')}</p>
          {status.app.settingsUrl ? <p className="typography-meta text-muted-foreground">{t('settings.githubApp.upgradeInstructions')}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            {status.app.settingsUrl ? <Button size="sm" variant="outline" asChild>
              <a href={status.app.settingsUrl} target="_blank" rel="noopener noreferrer">{t('settings.githubApp.managePermissions')}</a>
            </Button> : null}
            <Button size="sm" variant="outline" asChild>
              <a href={status.app.installationUrl} target="_blank" rel="noopener noreferrer">{t('settings.githubApp.install')}</a>
            </Button>
            {prepared?.kind === 'oauth' ? (
              <Button asChild size="sm"><a href={prepared.url} target="_blank" rel="noopener noreferrer">{t('settings.githubApp.continue')}</a></Button>
            ) : (
              <>
                <Button size="sm" variant="outline" onClick={() => { void start('oauth', 'read'); }} disabled={busy}>
                  {t(status.app.settingsUrl ? 'settings.githubApp.authorizeRead' : status.state === 'connected' ? 'settings.githubApp.reconnect' : 'settings.githubApp.authorize')}
                </Button>
                {status.app.settingsUrl ? <Button size="sm" onClick={() => { void start('oauth', 'development'); }} disabled={busy}>
                  {t('settings.githubApp.authorizeDevelopment')}
                </Button> : null}
              </>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void confirmDisconnect(); }}>{t('settings.githubApp.disconnect')}</Button>
          </div>
        </div>
      ) : null}
      {status?.pending && canSetup ? <p className="typography-meta text-muted-foreground">{t('settings.githubApp.pending')}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {error ? (
          <span role="alert" className="typography-meta text-[var(--status-error-text)]">
            {t(error === 'unsupported' ? 'settings.githubApp.unsupported' : error === 'permissions' ? 'settings.githubApp.approvalRequired' : 'settings.githubApp.failed')}
          </span>
        ) : !status ? <span role="status" className="typography-meta text-muted-foreground">{t('common.loading')}</span> : null}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { void refresh(); }}>{t('settings.githubApp.check')}</Button>
      </div>
      {dialog}
    </SettingsControlGroup>
  );
};
