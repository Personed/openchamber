import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { ComposerSuggestion } from './composer/input/useComposerSuggestion';

interface SessionSuggestionActionsProps {
  suggestion: ComposerSuggestion;
  isMobile: boolean;
  isMobileExpanded: boolean;
}

export function SessionSuggestionActions({ suggestion, isMobile, isMobileExpanded }: SessionSuggestionActionsProps) {
  const { t } = useI18n();
  const [dismissing, setDismissing] = React.useState(false);
  const buttonClass = cn('rounded-lg text-muted-foreground hover:text-foreground', isMobile ? 'size-9' : 'size-7');

  const handleDismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await suggestion.dismiss();
    } catch (error) {
      console.warn('Failed to dismiss suggestion:', error);
    } finally {
      setDismissing(false);
    }
  };

  return (
    <div className={cn('absolute inset-e-1.5 z-20 flex items-center', isMobileExpanded ? 'top-1' : isMobile ? 'top-2' : 'top-3')}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={suggestion.apply}
            onMouseDown={(event) => event.preventDefault()}
            aria-label={t('chat.suggestion.applyAria')}
            aria-keyshortcuts={suggestion.acceptKey}
            className={buttonClass}
          >
            <Icon name={isMobile ? 'check' : 'arrow-right'} className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-sm">
          <div>{t('chat.suggestion.applyAria')}</div>
          <div dir="auto" className="whitespace-pre-wrap break-words">{suggestion.text}</div>
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => void handleDismiss()}
            onMouseDown={(event) => event.preventDefault()}
            disabled={dismissing}
            aria-label={t('chat.suggestion.dismissAria')}
            className={buttonClass}
          >
            <Icon name="close" className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t('chat.suggestion.dismissAria')}</TooltipContent>
      </Tooltip>
    </div>
  );
}
