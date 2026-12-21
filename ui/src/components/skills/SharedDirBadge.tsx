import { ArrowsClockwise, Check, LinkBreak, Plus } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import type { SkillClientInstallStatus } from '@/components/skills/types';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SharedDirBadgeProps {
  /** Whether the skill is currently present in the shared directory. */
  active: boolean;
  /** Optional health state when active (`installed`, `stale`, `broken`, or `not_installed`). */
  status?: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'>;
  /** Resolved shared directory path shown in the hover tooltip. */
  sharedPath?: string | null;
  /** Optional label override (defaults to localized `skills.sharedDir.label`). */
  label?: string;
  /** Disables interaction cleanly. */
  disabled?: boolean;
  /** Indicates an ongoing shared-directory toggle operation. */
  busy?: boolean;
  /** Stop click/keyboard propagation to parent clickable list rows. */
  stopPropagation?: boolean;
  /** Invoked when clicking the badge to install, sync, repair, or remove. */
  onToggle?: () => void;
  /** Extra utility classes. */
  className?: string;
}

const DEFAULT_SHARED_PATH_DISPLAY = '~/.agents/skills';

/** Inline clickable Shared Directory status badge displayed next to a skill title. */
export function SharedDirBadge({
  active,
  status,
  sharedPath,
  label,
  disabled = false,
  busy = false,
  stopPropagation = true,
  onToggle,
  className,
}: SharedDirBadgeProps) {
  const { t } = useI18n();
  const displayLabel = label ?? t('skills.sharedDir.label');
  const displayPath = sharedPath?.trim() || DEFAULT_SHARED_PATH_DISPLAY;

  const resolvedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'> =
    status ?? (active ? 'installed' : 'not_installed');
  const isActive = active || resolvedStatus !== 'not_installed';
  const isInteractive = Boolean(onToggle) && !disabled && !busy;

  let tooltipText: string;
  if (resolvedStatus === 'broken') {
    tooltipText = t('skills.sharedDir.brokenTip', { path: displayPath });
  } else if (resolvedStatus === 'stale') {
    tooltipText = t('skills.sharedDir.staleTip', { path: displayPath });
  } else if (isActive) {
    tooltipText = t('skills.sharedDir.installedTip', { path: displayPath });
  } else {
    tooltipText = t('skills.sharedDir.installTip', { path: displayPath });
  }

  let toneClasses: string;
  let statusIcon: React.ReactNode;
  if (resolvedStatus === 'broken') {
    toneClasses =
      'border-destructive/45 bg-destructive/10 text-destructive hover:bg-destructive/15';
    statusIcon = <LinkBreak className="size-2.5 shrink-0" />;
  } else if (resolvedStatus === 'stale') {
    toneClasses =
      'border-amber-500/45 bg-amber-500/10 text-amber-700 hover:bg-amber-500/16 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-300';
    statusIcon = <ArrowsClockwise className="size-2.5 shrink-0" />;
  } else if (isActive) {
    toneClasses =
      'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/16 dark:border-emerald-400/35 dark:bg-emerald-500/15 dark:text-emerald-300';
    statusIcon = <Check className="size-2.5 shrink-0" />;
  } else {
    toneClasses =
      'border-dashed border-border-strong bg-transparent text-ink-3 hover:border-foreground/35 hover:bg-surface-hover hover:text-foreground';
    statusIcon = <Plus className="size-2.5 shrink-0" />;
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
    if (!isInteractive) return;
    onToggle?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (stopPropagation && (event.key === 'Enter' || event.key === ' ')) {
      event.stopPropagation();
    }
  };

  return (
    <Tooltip content={tooltipText} side="top" sideOffset={6}>
      <button
        type="button"
        aria-pressed={isActive}
        aria-label={tooltipText}
        disabled={disabled || busy}
        data-shared-status={resolvedStatus}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={cn(
          'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-1.5 text-[0.6875rem] font-medium leading-none transition-colors select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
          isInteractive ? 'cursor-pointer' : 'cursor-default opacity-65',
          busy && 'animate-pulse',
          toneClasses,
          className,
        )}
      >
        {statusIcon}
        <span>{displayLabel}</span>
      </button>
    </Tooltip>
  );
}
