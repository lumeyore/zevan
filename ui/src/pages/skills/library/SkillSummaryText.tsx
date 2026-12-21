import { useState } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SkillSummaryTextProps {
  /** Single-line skill description rendered in UI sans-serif font. */
  text: string;
  /** Allows inline expansion for long descriptions in addition to hover/focus full text. */
  expandable?: boolean;
  /** Optional threshold above which the inline expand toggle appears. */
  expandThreshold?: number;
  className?: string;
}

const DEFAULT_EXPAND_THRESHOLD = 96;

/**
 * Single-line skill summary with hover and keyboard-focus full text readability.
 * Keeps UI sans-serif typography and restrained focus styling in light and dark themes.
 */
export function SkillSummaryText({
  text,
  expandable = false,
  expandThreshold = DEFAULT_EXPAND_THRESHOLD,
  className,
}: SkillSummaryTextProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const trimmed = text.trim();

  if (!trimmed) return null;

  const isLong = trimmed.length > expandThreshold || trimmed.includes('\n');

  if (expanded) {
    return (
      <div data-skill-summary-text="expanded" className={cn('min-w-0 space-y-1', className)}>
        <p className="whitespace-pre-wrap break-words text-[0.78125rem] leading-relaxed text-ink-2">
          {trimmed}
        </p>
        {expandable && isLong ? (
          <button
            type="button"
            data-skill-summary-toggle="true"
            aria-expanded="true"
            onClick={() => setExpanded(false)}
            className="inline-flex items-center rounded-[5px] text-[0.71875rem] font-medium text-ink-3 transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
          >
            {t('skills.detail.summaryCollapseLabel')}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-skill-summary-text="collapsed"
      className={cn('flex min-w-0 items-center gap-2', className)}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            title={trimmed}
            data-skill-summary-line="true"
            onClick={() => {
              if (expandable && isLong) setExpanded(true);
            }}
            className={cn(
              'min-w-0 flex-1 truncate rounded-[4px] text-left text-[0.78125rem] leading-snug text-ink-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
              expandable && isLong ? 'cursor-pointer hover:text-foreground' : 'cursor-default',
            )}
          >
            {trimmed}
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          className="max-w-[32rem] whitespace-pre-wrap break-words text-[0.75rem] leading-relaxed"
        >
          {trimmed}
        </TooltipContent>
      </Tooltip>
      {expandable && isLong ? (
        <button
          type="button"
          data-skill-summary-toggle="true"
          aria-expanded="false"
          onClick={() => setExpanded(true)}
          className="shrink-0 whitespace-nowrap rounded-[5px] text-[0.71875rem] font-medium text-ink-3 transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
        >
          {t('skills.detail.summaryExpandLabel')}
        </button>
      ) : null}
    </div>
  );
}
