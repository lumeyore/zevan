import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GroupHeaderBar } from '@/components/group-header-bar';
import {
  ProjectScopeEditor,
  type ProjectScopeOption,
  validateProjectScope,
} from '@/components/project-scope-popover';
import type { TriStateChecked } from '@/components/skills';
import { Button } from '@/components/ui/button';
import {
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import { isActiveMcpHealth, isManagedMcpService, type McpScopeGroup } from './mcp-v3-helpers';

export interface McpScopeGroupHeaderProps {
  group: McpScopeGroup;
  collapsed: boolean;
  bulkMode: boolean;
  selectedCount: number;
  busy: boolean;
  onEditNote?: () => void;
  onToggleCollapse: () => void;
  onToggleSelectGroup: () => void;
  onSleepGroup: () => void;
}

/** Pure-white fine-bordered scope group header with tri-state bulk checkbox and group sleep action */
export function McpScopeGroupHeader({
  group,
  collapsed,
  bulkMode,
  selectedCount,
  busy,
  onEditNote,
  onToggleCollapse,
  onToggleSelectGroup,
  onSleepGroup,
}: McpScopeGroupHeaderProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);

  const activeN = group.items.filter((x) => isActiveMcpHealth(resolveUpstreamHealth(x))).length;
  const sleepingN = group.items.filter(
    (x) => isManagedMcpService(x) && resolveUpstreamHealth(x) === 'ready' && x.status !== 'running',
  ).length;
  const offlineN = group.items.filter((x) => resolveUpstreamHealth(x) === 'offline').length;
  const hasManagedRunning = group.items.some(
    (x) => isManagedMcpService(x) && resolveUpstreamHealth(x) === 'running',
  );
  const groupChecked: TriStateChecked =
    selectedCount === 0 ? false : selectedCount >= group.items.length ? true : 'indeterminate';

  const isProjectGroup = group.kind === 'project';

  return (
    <GroupHeaderBar
      title={group.title}
      count={group.items.length}
      collapsed={collapsed}
      titleVariant="sans"
      note={isProjectGroup ? group.note : undefined}
      onEditNote={!bulkMode && isProjectGroup ? onEditNote : undefined}
      editNoteLabel={
        isProjectGroup
          ? group.note
            ? t('upstreams.groupNote.editAction')
            : t('upstreams.groupNote.addAction')
          : undefined
      }
      bulkMode={bulkMode}
      checkedState={groupChecked}
      checkboxAriaLabel={fmtMcpText(text.groups.selectGroupAria, { group: group.title })}
      onToggleSelectGroup={onToggleSelectGroup}
      onToggleCollapse={onToggleCollapse}
      headerAttrs={{ 'data-mcp-group-header': group.id }}
      toggleAttrs={{ 'data-mcp-group-toggle-btn': group.id }}
      checkboxAttrs={{ 'data-mcp-group-checkbox': group.id }}
      leadingIcon={
        group.kind === 'project' ? (
          <span
            aria-hidden="true"
            className="size-[7px] shrink-0 rounded-full"
            style={{ backgroundColor: resolveProjectColorHex(group.color) }}
          />
        ) : null
      }
      rightContent={
        <div className="flex shrink-0 items-center gap-2.5">
          <div className="hidden items-center gap-2 text-[11.5px] tabular-nums text-ink-3 sm:inline-flex">
            {activeN > 0 ? (
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="zv-dot-live" />
                {fmtMcpText(text.groups.runningReadyStat, { count: activeN })}
              </span>
            ) : null}
            {sleepingN > 0 ? (
              <span>{fmtMcpText(text.groups.sleepingStat, { count: sleepingN })}</span>
            ) : null}
            {offlineN > 0 ? (
              <span className="font-medium text-[#c2410c] dark:text-orange-400">
                {fmtMcpText(text.groups.offlineStat, { count: offlineN })}
              </span>
            ) : null}
          </div>

          {!bulkMode && hasManagedRunning ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              data-mcp-sleep-group={group.id}
              onClick={(e) => {
                e.stopPropagation();
                onSleepGroup();
              }}
              className="h-6 rounded-[6px] px-2 text-[11px]"
            >
              {text.actions.sleepGroup}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

export interface McpBulkProjectsPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  projects: readonly ProjectScopeOption[];
  draftProjects: string[];
  busy: boolean;
  onDraftProjectsChange: (next: string[]) => void;
  onClose: () => void;
  onApply: () => void;
}

/** Floating portal popover for Scheme B bulk project binding */
export function McpBulkProjectsPopover({
  open,
  anchorRef,
  projects,
  draftProjects,
  busy,
  onDraftProjectsChange,
  onClose,
  onApply,
}: McpBulkProjectsPopoverProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);
  const reduce = useReducedMotion() ?? false;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [coords, setCoords] = useState<{ x: number; y: number; placement: string } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    let cancelled = false;
    const update = () => {
      void computePosition(anchor, panel, {
        strategy: 'fixed',
        placement: 'bottom-end',
        middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y, placement }) => {
        if (!cancelled) setCoords({ x, y, placement });
      });
    };
    update();
    const cleanup = autoUpdate(anchor, panel, update);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [anchorRef, open]);

  const ignoreTrigger = useCallback(
    (target: Element) => Boolean(anchorRef.current?.contains(target)),
    [anchorRef],
  );
  useDismiss(
    open,
    () => {
      if (!busy) onClose();
    },
    panelRef,
    { ignore: ignoreTrigger },
  );

  const error = validateProjectScope({ mode: 'selected', projects: draftProjects }, locale);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence
      onExitComplete={() => {
        if (!openRef.current) setCoords(null);
      }}
    >
      {open ? (
        <motion.div
          key="mcp-bulk-projects-popover"
          ref={panelRef}
          role="dialog"
          aria-label={text.toolbar.bindProjects}
          initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
          animate={
            coords
              ? {
                  opacity: 1,
                  scale: 1,
                  transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
                }
              : reduce
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.97 }
          }
          exit={
            reduce
              ? { opacity: 0, transition: { duration: 0 } }
              : { opacity: 0, scale: 0.97, transition: OVERLAY_EXIT_TRANSITION }
          }
          style={{
            position: 'fixed',
            left: coords ? `${coords.x}px` : 0,
            top: coords ? `${coords.y}px` : 0,
            visibility: coords ? 'visible' : 'hidden',
            transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
          }}
          className="z-50 w-[348px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_30px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.58)]"
        >
          <div className="border-b border-border px-3.5 py-2.5 text-[0.78125rem] font-semibold text-foreground">
            {text.toolbar.bindProjects}
          </div>
          <div className="px-3.5 py-3">
            <ProjectScopeEditor
              mode="selected"
              selectedProjects={draftProjects}
              projects={projects}
              compact
              error={error}
              onModeChange={() => {}}
              onToggleProject={(pid) =>
                onDraftProjectsChange(
                  draftProjects.includes(pid)
                    ? draftProjects.filter((x) => x !== pid)
                    : [...draftProjects, pid],
                )
              }
            />
          </div>
          <div className="flex items-center justify-end gap-1.5 border-t border-border bg-card-subtle/60 px-3.5 py-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={onClose}
              className="rounded-[6px]"
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={busy || draftProjects.length === 0}
              data-mcp-bulk-projects-apply="true"
              onClick={onApply}
              className="rounded-[6px]"
            >
              {text.toolbar.applyProjects}
            </Button>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
