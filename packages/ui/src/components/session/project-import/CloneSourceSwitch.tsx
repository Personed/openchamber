import React from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { CloneSource } from './cloneSource';

export function CloneSourceSwitch({ source, isMobile, onChange }: {
  source: CloneSource;
  isMobile: boolean;
  onChange: (source: CloneSource) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn('flex shrink-0 items-center gap-1.5', isMobile ? 'pb-2' : 'px-3 pt-2')}
      role="group"
      aria-label={t('githubProjectImport.source.label')}
    >
      <Button variant="chip" size={isMobile ? 'lg' : 'sm'} aria-pressed={source === 'github'} onClick={() => onChange('github')}>
        {t('githubProjectImport.title')}
      </Button>
      <Button variant="chip" size={isMobile ? 'lg' : 'sm'} aria-pressed={source === 'url'} onClick={() => onChange('url')}>
        {t('githubProjectImport.source.url')}
      </Button>
    </div>
  );
}
