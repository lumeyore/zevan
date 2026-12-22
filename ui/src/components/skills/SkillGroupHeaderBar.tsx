import type React from 'react';
import { GroupHeaderBar } from '@/components/group-header-bar';
import { useI18n } from '@/lib/i18n';
import type { TriStateChecked } from './TriStateCheckbox';

export interface SkillGroupHeaderBarProps {
  /** Display title for the section */
  title: string;
  /** Number of items in this section */
  count: number;
  /** Whether the section body is collapsed */
  collapsed: boolean;
  /** Renders title in muted sans style for standalone sections */
  standalone?: boolean;
  /** Optional leading icon or avatar */
  leadingIcon?: React.ReactNode;
  /** Optional inline batch job badge */
  jobBadge?: React.ReactNode;
  /** Optional inline note rendered right after the count */
  note?: string | null;
  /** Opens the note editor for this group */
  onEditNote?: () => void;
  /** Localized label for the note edit control */
  editNoteLabel?: string;
  /** Optional extra controls rendered beside the collapse button on the left */
  leftActions?: React.ReactNode;
  /** Optional right-side summary, hover-slide strip, or menu */
  rightContent?: React.ReactNode;
  /** Enables the bulk tri-state group checkbox */
  bulkMode?: boolean;
  /** Number of selected items in this section */
  selectedCount?: number;
  /** Total selectable items in this section (defaults to `count`) */
  selectableCount?: number;
  /** Disables the bulk checkbox when no selectable items exist */
  checkboxDisabled?: boolean;
  /** Toggles selection for all items in this section */
  onToggleSelectGroup?: () => void;
  /** Toggles collapsed state */
  onToggleCollapse: () => void;
  /** Optional data attributes spread onto the outer header bar */
  headerAttrs?: Record<string, string | undefined>;
  /** Optional data attributes spread onto the collapse toggle button */
  toggleAttrs?: Record<string, string | undefined>;
  /** Optional data attributes spread onto the title span */
  labelAttrs?: Record<string, string | undefined>;
  /** Optional data attributes spread onto the numeric count span */
  countAttrs?: Record<string, string | undefined>;
  /** Optional data attributes spread onto the tri-state checkbox */
  checkboxAttrs?: Record<string, string | undefined>;
  /** Horizontal bleed classes matching the scroll container's inner gutter */
  stickyBleedClass?: string;
  className?: string;
}

/** Sticky full-bar click-to-collapse group header shared across Library, Local, and Project Skills */
export function SkillGroupHeaderBar({
  title,
  count,
  collapsed,
  standalone = false,
  leadingIcon,
  jobBadge,
  note,
  onEditNote,
  editNoteLabel,
  leftActions,
  rightContent,
  bulkMode = false,
  selectedCount = 0,
  selectableCount = count,
  checkboxDisabled = false,
  onToggleSelectGroup,
  onToggleCollapse,
  headerAttrs,
  toggleAttrs,
  labelAttrs,
  countAttrs,
  checkboxAttrs,
  stickyBleedClass,
  className,
}: SkillGroupHeaderBarProps) {
  const { t } = useI18n();
  const checkedState: TriStateChecked =
    selectableCount > 0 && selectedCount >= selectableCount
      ? true
      : selectedCount > 0
        ? 'indeterminate'
        : false;
  const isPartial = bulkMode && selectedCount > 0 && selectedCount < selectableCount;

  return (
    <GroupHeaderBar
      title={title}
      count={count}
      collapsed={collapsed}
      titleVariant={standalone ? 'muted' : 'sans'}
      leadingIcon={leadingIcon}
      afterCount={
        <>
          {isPartial ? (
            <span
              data-group-partial-selected={`${selectedCount}/${selectableCount}`}
              className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[11.5px] font-medium leading-tight tabular-nums text-ink-2"
            >
              {t('skills.group.partialSelected', {
                selected: selectedCount,
                total: selectableCount,
              })}
            </span>
          ) : null}
          {jobBadge}
        </>
      }
      note={note}
      onEditNote={onEditNote}
      editNoteLabel={editNoteLabel}
      leftActions={leftActions}
      rightContent={rightContent}
      bulkMode={bulkMode}
      checkedState={checkedState}
      checkboxDisabled={checkboxDisabled || selectableCount === 0}
      checkboxAriaLabel={t('skills.group.selectAllAria', { group: title })}
      onToggleSelectGroup={onToggleSelectGroup}
      onToggleCollapse={onToggleCollapse}
      headerAttrs={{
        ...headerAttrs,
        'data-skill-group-header-bar': 'true',
      }}
      toggleAttrs={toggleAttrs}
      labelAttrs={labelAttrs}
      countAttrs={countAttrs}
      checkboxAttrs={checkboxAttrs}
      stickyBleedClass={stickyBleedClass}
      className={className}
    />
  );
}
