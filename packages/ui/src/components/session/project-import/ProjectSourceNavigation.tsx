import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';

export type ProjectSourcePlace = { key: string; label: string; icon: IconName; pressed: boolean; onSelect: () => void; startsGroup?: boolean };

export function ProjectSourceNavigation({ places, isMobile }: { places: ProjectSourcePlace[]; isMobile: boolean }) {
  const { t } = useI18n();
  if (isMobile) return <div className="-mx-1 flex shrink-0 gap-1.5 overflow-x-auto px-1 pb-2">
    {places.map(place => (
      <Button key={place.key} variant="chip" size="lg" aria-pressed={place.pressed} onClick={place.onSelect} className="shrink-0">
        {place.label}
      </Button>
    ))}
  </div>;
  return <aside className="oc-tile flex w-44 shrink-0 flex-col max-sm:w-32 gap-0.5 overflow-y-auto p-2">
    <DialogTitle className="px-2 pb-2.5 pt-1.5">{t('directoryExplorerDialog.actions.addProject')}</DialogTitle>
    <DialogDescription className="sr-only">{t('directoryExplorerDialog.description')}</DialogDescription>
    {places.map(place => (
      <button key={place.key} type="button" aria-pressed={place.pressed} onClick={place.onSelect}
        className={cn('flex h-7.5 shrink-0 items-center gap-2 rounded-lg px-2 text-start typography-ui-label transition-colors',
          place.startsGroup && 'mt-3', place.pressed ? 'bg-interactive-selection text-interactive-selection-foreground' : 'text-muted-foreground hover:text-foreground')}>
        <Icon name={place.icon} className="size-4 shrink-0" />
        <span className="min-w-0 truncate" dir="auto">{place.label}</span>
      </button>
    ))}
  </aside>;
}
