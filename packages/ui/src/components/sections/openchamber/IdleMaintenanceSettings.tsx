import React from 'react';
import { z } from 'zod';
import {
  SettingsCheckboxRow, SettingsFieldRow, SettingsSection, SETTINGS_HELPER_CLASS, SETTINGS_NUMBER_INPUT_CLASS,
} from '@/components/sections/shared/SettingsSection';
import { SettingsInlineLink } from '@/components/sections/classification/JevAccessNote';
import { Button } from '@/components/ui/button';
import { NumberInput } from '@/components/ui/number-input';
import { useI18n } from '@/lib/i18n';
import { useMaintenanceSettings } from '@/hooks/useMaintenanceSettings';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { useUIStore } from '@/stores/useUIStore';

const statusKeys = {
  started: 'gitView.operation.state.running',
  requested: 'sessions.scheduledTasks.dialog.status.queued',
  done: 'chat.todo.completed',
  pending: 'chat.todo.pending',
  empty: 'settings.maintenance.unchanged',
  saved: 'settings.common.status.saved',
  undone: 'settings.maintenance.undone',
  dismissed: 'gitView.operation.state.skipped',
  failed: 'gitView.operation.state.failed',
  cancelled: 'gitView.operation.state.cancelled',
  unknown: 'gitView.operation.state.outcome-unknown',
} as const;

const historySchema = z.array(z.object({
  id: z.string(),
  at: z.number(),
  sessionId: z.string(),
  kind: z.enum(['dream', 'compact']),
  status: z.enum(['started', 'requested', 'done', 'pending', 'empty', 'saved', 'undone', 'dismissed', 'failed', 'cancelled', 'unknown']),
  duplicate: z.boolean().optional(),
  consolidated: z.boolean().optional(),
  context: z.object({
    before: z.number().int().positive(),
    limit: z.number().int().positive(),
    growth: z.number().int().nonnegative(),
    after: z.number().int().positive().optional(),
  }).optional(),
  saved: z.object({ title: z.string(), body: z.string(), scope: z.enum(['project', 'global']) }).optional(),
  proposal: z.object({ title: z.string(), body: z.string() }).optional(),
}));
type Action = 'approve' | 'dismiss' | 'undo';
const endpoint = '/api/idle-maintenance';

type HistoryEntry = z.infer<typeof historySchema>[number];

const MaintenanceSummary: React.FC<{ entries: HistoryEntry[] }> = ({ entries }) => {
  const { t, locale } = useI18n();
  const number = new Intl.NumberFormat(locale);
  const completed = entries.filter((entry) => entry.kind === 'compact' && entry.status === 'done');
  const changes = completed.flatMap(({ context }) => context?.after === undefined ? [] : [context.before - context.after]);
  const memories = entries.filter((entry) => entry.kind === 'dream');
  const saved = memories.filter((entry) => entry.status === 'saved');
  const consolidated = saved.filter((entry) => entry.consolidated).length;
  const stats = [
    { label: t('settings.maintenance.reduction'), value: changes.length ? number.format(changes.reduce((sum, delta) => sum + delta, 0)) : '—' },
    { label: t('settings.maintenance.measured'), value: number.format(changes.length) + ' / ' + number.format(completed.length) },
    ...(memories.length ? [
      { label: t('settings.maintenance.created'), value: number.format(saved.length - consolidated) },
      { label: t('settings.maintenance.consolidated'), value: number.format(consolidated) },
      { label: t('settings.maintenance.duplicates'), value: number.format(memories.filter((entry) => entry.duplicate).length) },
    ] : []),
  ];
  return (
    <div className="space-y-2 py-2">
      <dl className="grid grid-cols-2 gap-3 @xl:grid-cols-3">
        {stats.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className={SETTINGS_HELPER_CLASS}>{label}</dt>
            <dd className="break-words typography-ui-label tabular-nums text-foreground"><bdi dir="ltr">{value}</bdi></dd>
          </div>
        ))}
      </dl>
      <p className={SETTINGS_HELPER_CLASS}>{t('settings.maintenance.measuringInfo')}</p>
    </div>
  );
};

const ContextReading: React.FC<{ context: NonNullable<HistoryEntry['context']> }> = ({ context }) => {
  const { t, locale } = useI18n();
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: 'percent' });
  return (
    <p className={SETTINGS_HELPER_CLASS}>
      <bdi dir="ltr">{number.format(context.before)} ({percent.format(context.before / context.limit)}) → {context.after === undefined ? '—' : number.format(context.after)}</bdi>
      {context.growth > 0 ? <> · {t('settings.maintenance.growth', { count: number.format(context.growth) })}</> : null}
    </p>
  );
};

const MaintenanceHistory: React.FC = () => {
  const { t, locale } = useI18n();
  const [entries, setEntries] = React.useState<z.infer<typeof historySchema> | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const refresh = async (review?: { id: string; action: Action }) => {
    const current = captureRuntimeInstance();
    setBusy(true);
    setFailed(false);
    try {
      if (review) {
        const result = await runtimeFetch([endpoint, encodeURIComponent(review.id), review.action].join('/'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        if (!current()) return;
        if (!result.ok) setFailed(true);
      }
      const response = await runtimeFetch(endpoint, { cache: 'no-store' });
      if (!response.ok) throw new Error('History unavailable');
      const items = historySchema.parse(await response.json());
      if (current()) setEntries(items);
    } catch {
      if (current()) setFailed(true);
    } finally {
      if (current()) setBusy(false);
    }
  };
  return (
    <div data-settings-item="sessions.maintenance-history" className="min-w-0 space-y-2">
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>
        {entries ? t('gitView.history.refresh') : t('gitView.history.title')}
      </Button>
      {failed ? <p role="alert" className="typography-meta text-destructive">{t('settings.sourceControl.instance.status.operationFailed')}</p> : null}
      {entries?.length === 0 ? <p className={SETTINGS_HELPER_CLASS}>{t('settings.maintenance.empty')}</p> : null}
      {entries?.length ? <MaintenanceSummary entries={entries} /> : null}
      {entries?.map(({ id, at, sessionId, kind, status, proposal, saved, context, consolidated, duplicate }) => (
        <div key={id} className="space-y-1 border-t border-border/50 py-2 typography-ui-label">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{kind === 'dream' ? t('settings.maintenance.dream') : t('settings.maintenance.compact')}</span>
            <span className={SETTINGS_HELPER_CLASS}>
              {consolidated ? t('settings.maintenance.consolidated') : duplicate ? t('settings.maintenance.duplicate') : t(statusKeys[status])}
            </span>
          </div>
          <div className="break-all typography-meta text-muted-foreground">
            {new Date(at).toLocaleString(locale)} · <bdi>{sessionId}</bdi>
          </div>
          {context && status === 'done' ? <ContextReading context={context} /> : null}
          {status === 'pending' && proposal ? (
            <div className="space-y-1 break-words">
              <p dir="auto">{proposal.title}</p>
              <p dir="auto" className={SETTINGS_HELPER_CLASS}>{proposal.body}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void refresh({ id, action: 'approve' })}>
                  {t('settings.maintenance.approve')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void refresh({ id, action: 'dismiss' })}>
                  {t('chat.autoReview.actions.dismiss')}
                </Button>
              </div>
            </div>
          ) : null}
          {status === 'saved' && saved ? (
            <div className="space-y-1 break-words">
              <p>{saved.scope === 'global' ? t('rightSidebar.contextNotesTodo.memory.scope.global') : t('rightSidebar.contextNotesTodo.memory.scope.project')} · <bdi>{saved.title}</bdi></p>
              <p dir="auto" className={SETTINGS_HELPER_CLASS + ' whitespace-pre-line'}>{saved.body}</p>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void refresh({ id, action: 'undo' })}>
                {t('sessions.sidebar.session.archive.undo')}
              </Button>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
};

export const IdleMaintenanceSettings: React.FC = () => {
  const { t } = useI18n();
  const available = useUIStore((state) => state.agentMemoryFeatureAvailable);
  const memory = useUIStore((state) => state.agentMemoryToolEnabled);
  const jump = useUIStore((state) => state.requestSettingsJump);
  const { values, failed, saving, save } = useMaintenanceSettings();
  const disabled = !values || saving;
  return (
    <SettingsSection title={t('settings.maintenance.title')} description={t('settings.maintenance.description')} contentClassName="space-y-2">
      {available ? (
        <SettingsCheckboxRow
          settingsItem="sessions.smart-dreaming"
          checked={memory && values?.smartDreamingEnabled === true}
          disabled={disabled || !memory}
          onChange={(smartDreamingEnabled) => void save({ smartDreamingEnabled })}
          ariaLabel={t('settings.maintenance.dream')}
          label={t('settings.maintenance.dream')}
          description={t('settings.maintenance.dreamInfo')}
          footer={
            <span className={SETTINGS_HELPER_CLASS}>
              <SettingsInlineLink onClick={() => jump('general', memory ? 'sessions.agent-memory-dreaming-model' : 'sessions.agent-memory-tool')}>
                {memory ? t('settings.openchamber.tools.dreamingModel.searchTitle') : t('settings.openchamber.tools.field.agentMemoryTool')}
              </SettingsInlineLink>
            </span>
          }
        />
      ) : null}
      <SettingsCheckboxRow
        settingsItem="sessions.idle-compaction"
        checked={values?.idleCompactionEnabled === true}
        disabled={disabled}
        onChange={(idleCompactionEnabled) => void save({ idleCompactionEnabled })}
        ariaLabel={t('settings.maintenance.compact')}
        label={t('settings.maintenance.compact')}
        description={t('settings.maintenance.compactInfo')}
      />
      <SettingsFieldRow settingsItem="sessions.maintenance-limit" label={t('settings.maintenance.limit')}>
        <NumberInput
          value={values?.idleMaintenanceDailyLimit ?? 6}
          onValueChange={(idleMaintenanceDailyLimit) => void save({ idleMaintenanceDailyLimit })}
          min={1} max={24} step={1}
          disabled={disabled}
          containerClassName="w-32 max-w-full"
          className={SETTINGS_NUMBER_INPUT_CLASS}
          aria-label={t('settings.maintenance.limit')}
        />
      </SettingsFieldRow>
      {failed ? <p role="alert" className="typography-meta text-destructive">{t('settings.sourceControl.instance.status.operationFailed')}</p> : null}
      <MaintenanceHistory key={String(memory)} />
    </SettingsSection>
  );
};
