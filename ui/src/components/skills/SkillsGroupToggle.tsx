import { Folders } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SkillsGroupToggleProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> {
  grouped: boolean;
  onToggle: () => void;
  label: string;
}

/** Compact icon-only group-by-skill toggle button with instant active-state tooltip */
export function SkillsGroupToggle({
  grouped,
  onToggle,
  label,
  className,
  ...buttonProps
}: SkillsGroupToggleProps) {
  const { t } = useI18n();
  const tooltipText = grouped
    ? t('skills.common.groupBySkillOnTip')
    : t('skills.common.groupBySkillOffTip');

  return (
    <Tooltip delay={0} content={tooltipText} side="top" sideOffset={6}>
      <button
        type="button"
        aria-pressed={grouped}
        aria-label={label}
        onClick={onToggle}
        className={cn(
          'press zv-focus-ring inline-flex size-7.5 shrink-0 cursor-pointer items-center justify-center rounded-lg border shadow-none',
          grouped ? 'zv-control-flat-active' : 'zv-control-flat',
          className,
        )}
        {...buttonProps}
      >
        <Folders className="size-3.5" aria-hidden="true" />
      </button>
    </Tooltip>
  );
}
