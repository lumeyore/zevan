import type React from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SkillsBulkActionBarProps {
  /** Number of currently selected visible entries */
  selectedCount: number;
  /** Number of visible entries available to select */
  visibleCount: number;
  /** Whether all visible entries are currently selected */
  allVisibleSelected: boolean;
  /** Toggles selection across all visible entries */
  onToggleSelectAll?: () => void;
  /** Data attribute applied to the select-all button for view-specific testing */
  selectAllAttrName?: string;
  /** Optional extra selection shortcuts or status badges on the left side */
  leftExtra?: React.ReactNode;
  /** Action buttons rendered on the right side */
  actions: React.ReactNode;
  /** Additional attributes spread onto the root container */
  rootAttrs?: Record<string, string>;
  className?: string;
}

/** Shared Scheme B Row-2 bulk action bar rendered directly under a Skills browse toolbar */
export function SkillsBulkActionBar({
  selectedCount,
  visibleCount,
  allVisibleSelected,
  onToggleSelectAll,
  selectAllAttrName,
  leftExtra,
  actions,
  rootAttrs,
  className,
}: SkillsBulkActionBarProps) {
  const { t } = useI18n();
  const selectAllAttrs = selectAllAttrName ? { [selectAllAttrName]: 'true' } : undefined;
  const showSelectionControls = Boolean(onToggleSelectAll) || Boolean(leftExtra);

  return (
    <div
      {...rootAttrs}
      className={cn(
        'mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-card-subtle px-3 py-1.5 text-foreground',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          data-bulk-selected-count={selectedCount}
          className="whitespace-nowrap text-[12px] font-semibold tabular-nums text-foreground"
        >
          {t('skills.common.selectedCount', { count: selectedCount })}
        </span>

        {showSelectionControls ? (
          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border-strong" />
        ) : null}

        {onToggleSelectAll ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={visibleCount === 0}
            {...selectAllAttrs}
            onClick={onToggleSelectAll}
            className="h-6.5 px-2 text-[0.71875rem] tabular-nums"
          >
            {allVisibleSelected
              ? t('skills.workspace.deselectAllLabel')
              : t('skills.workspace.selectAllLabel')}
          </Button>
        ) : null}

        {leftExtra}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">{actions}</div>
    </div>
  );
}
