import { CaretRight, PencilSimple } from '@phosphor-icons/react';
import type React from 'react';
import { TriStateCheckbox, type TriStateChecked } from '@/components/skills/TriStateCheckbox';
import { cn } from '@/lib/utils';

export interface GroupHeaderBarProps {
  /** Display title for the section */
  title: string;
  /** Number of items in this section */
  count: number;
  /** Whether the section body is collapsed */
  collapsed: boolean;
  /** Renders title in muted sans style for standalone/non-mono sections */
  titleVariant?: 'mono' | 'sans' | 'muted';
  /** Optional leading icon, dot, or avatar */
  leadingIcon?: React.ReactNode;
  /** Optional inline badge shown after the numeric count */
  afterCount?: React.ReactNode;
  /** Optional inline note rendered right after the count */
  note?: string | null;
  /** Opens the note editor for this group */
  onEditNote?: () => void;
  /** Localized label for the note edit control */
  editNoteLabel?: string;
  /** Optional extra interactive controls rendered beside the title on the left */
  leftActions?: React.ReactNode;
  /** Optional right-side summary, hover-slide strip, or action controls */
  rightContent?: React.ReactNode;
  /** Enables the bulk tri-state group checkbox */
  bulkMode?: boolean;
  /** Tri-state checked value for bulk mode */
  checkedState?: TriStateChecked;
  /** Disables the bulk checkbox when no selectable items exist */
  checkboxDisabled?: boolean;
  /** Accessible label for the bulk tri-state checkbox */
  checkboxAriaLabel?: string;
  /** Toggles selection for all items in this section */
  onToggleSelectGroup?: () => void;
  /** Toggles collapsed state when clicking anywhere on the bar */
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

/** Shared frameless sticky full-bar click-to-collapse group header unified across Skills, Local Skills, Project Skills, and MCP */
export function GroupHeaderBar({
  title,
  count,
  collapsed,
  titleVariant = 'sans',
  leadingIcon,
  afterCount,
  note,
  onEditNote,
  editNoteLabel,
  leftActions,
  rightContent,
  bulkMode = false,
  checkedState = false,
  checkboxDisabled = false,
  checkboxAriaLabel,
  onToggleSelectGroup,
  onToggleCollapse,
  headerAttrs,
  toggleAttrs,
  labelAttrs,
  countAttrs,
  checkboxAttrs,
  stickyBleedClass = '-mx-5 px-5',
  className,
}: GroupHeaderBarProps) {
  const trimmedNote = note?.trim() ?? '';

  return (
    <div
      data-sticky-group-header={!collapsed ? 'true' : 'false'}
      className={cn(
        'pointer-events-auto py-0',
        !collapsed
          ? [
              'sticky top-0 z-30 zv-canvas-surface',
              "before:pointer-events-none before:absolute before:inset-x-0 before:-top-px before:h-px before:bg-[var(--zv-canvas)] before:content-['']",
              stickyBleedClass,
            ]
          : 'static mb-0.5',
      )}
    >
      <div
        {...headerAttrs}
        data-group-header-bar="true"
        onClick={onToggleCollapse}
        className={cn(
          'zv-group-header-surface group group/header relative z-10 flex h-[30px] cursor-pointer items-center justify-between gap-2 rounded-[7px] border-0 bg-[var(--row-surface)] px-1.5 select-none',
          className,
        )}
      >
        <div
          className={cn(
            'flex min-w-0 items-center gap-1.5',
            rightContent ? 'max-w-[58%] shrink' : 'flex-1',
          )}
        >
          {bulkMode && onToggleSelectGroup ? (
            <span
              onClick={(event) => event.stopPropagation()}
              className="inline-flex shrink-0 items-center"
            >
              <TriStateCheckbox
                {...checkboxAttrs}
                checked={checkedState}
                disabled={checkboxDisabled}
                aria-label={checkboxAriaLabel}
                onCheckedChange={onToggleSelectGroup}
              />
            </span>
          ) : null}

          <button
            type="button"
            aria-expanded={!collapsed}
            {...toggleAttrs}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapse();
            }}
            className="zv-focus-ring inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] py-0.5 pr-1 text-left"
          >
            <CaretRight
              aria-hidden="true"
              className={cn(
                'size-3 shrink-0 text-slate-400 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none group-hover:text-slate-600 dark:text-slate-500 dark:group-hover:text-slate-300',
                !collapsed && 'rotate-90',
              )}
            />
            {leadingIcon}
            <span
              {...labelAttrs}
              data-title-variant={titleVariant}
              className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[#475569] group-hover:text-slate-700 dark:text-slate-300 dark:group-hover:text-slate-200"
            >
              {title}
            </span>
            <span
              {...countAttrs}
              className="shrink-0 text-[11.5px] font-normal tabular-nums text-ink-3"
            >
              {count}
            </span>
            {afterCount}
          </button>

          {trimmedNote ? (
            onEditNote ? (
              <button
                type="button"
                data-group-header-note="true"
                aria-label={editNoteLabel || trimmedNote}
                title={trimmedNote}
                onClick={(event) => {
                  event.stopPropagation();
                  onEditNote();
                }}
                className="zv-focus-ring max-w-[260px] min-w-0 shrink cursor-pointer truncate rounded-[5px] px-1.5 py-0.5 text-[11.5px] font-normal text-ink-3 hover:bg-black/[0.05] hover:text-ink-2 dark:hover:bg-white/[0.07]"
              >
                · {trimmedNote}
              </button>
            ) : (
              <span
                data-group-header-note="true"
                title={trimmedNote}
                className="max-w-[260px] min-w-0 shrink truncate px-1.5 py-0.5 text-[11.5px] font-normal text-ink-3"
              >
                · {trimmedNote}
              </span>
            )
          ) : onEditNote ? (
            <button
              type="button"
              data-group-header-edit-note="true"
              aria-label={editNoteLabel}
              title={editNoteLabel}
              onClick={(event) => {
                event.stopPropagation();
                onEditNote();
              }}
              className="zv-focus-ring inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11.5px] font-normal text-ink-3 opacity-0 transition-opacity group-hover/header:opacity-100 focus-visible:opacity-100 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
            >
              <PencilSimple className="size-[11px] shrink-0" aria-hidden="true" />
              {editNoteLabel ? <span className="truncate">{editNoteLabel}</span> : null}
            </button>
          ) : null}

          {leftActions ? (
            <div
              onClick={(event) => event.stopPropagation()}
              className="flex shrink-0 items-center gap-1"
            >
              {leftActions}
            </div>
          ) : null}
        </div>

        {rightContent ? (
          <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">{rightContent}</div>
        ) : null}
      </div>
    </div>
  );
}
