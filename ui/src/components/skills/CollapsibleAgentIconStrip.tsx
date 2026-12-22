import { CaretLeft } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientIcon } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { resolveClientIconId } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useObservedWidth } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram, resolveProjectColorHex } from '@/lib/palette';
import { PresenceGate } from '@/lib/presence-gate';
import { cn } from '@/lib/utils';
import { AgentIconStrip, type AgentIconStripProps } from './AgentIconStrip';
import type { SkillAgentStripTarget, SkillStripProjectTag } from './types';
import { UniversalDirIcon } from './UniversalDirIcon';

export interface CollapsibleAgentIconStripProps {
  /** Controlled open state of the inline sliding drawer */
  open: boolean;
  /** Called when the user toggles the drawer open or closed */
  onOpenChange: (next: boolean) => void;
  /** Visual variant: `'item'` shows active summary + empty fallback; `'group'` shows active summary only */
  variant: 'item' | 'group';
  /** Props forwarded directly to `AgentIconStrip` when expanded */
  stripProps: AgentIconStripProps;
  /** Optional route-color-dot project tags displayed in the collapsed footer or group summary */
  projectTags?: readonly SkillStripProjectTag[];
  /** Accessible label and instant tooltip shown when collapsed */
  expandLabel: string;
  /** Accessible label and instant tooltip shown when expanded */
  collapseLabel: string;
  /** Collapsed active-only summary alignment */
  summaryAlign?: 'start' | 'end';
  /** Extra utility classes on the root container */
  className?: string;
}

const MAX_COLLAPSED_ICONS = 4;
const MAX_COLLAPSED_PROJECT_TAGS = 2;
const FLUSH_DRAWER_CHROME_PX = 18;
const HOVER_CLOSE_GRACE_MS = 200;
const HOVER_CLICK_PROMOTE_MS = 250;
const DRAWER_ENTER_TRANSITION = { duration: 0.2, ease: [0.22, 1, 0.36, 1] } as const;
const DRAWER_EXIT_TRANSITION = { duration: 0.15, ease: [0.4, 0, 0.2, 1] } as const;

function isDirectInstalledStatus(status: SkillAgentStripTarget['status']): boolean {
  return status === 'installed' || status === 'stale' || status === 'broken';
}

function isInsideStripInteractiveSurface(target: Element): boolean {
  let cur: Node | null = target;
  while (cur) {
    if (cur instanceof Element) {
      if (
        cur.hasAttribute('data-strip-drawer-root') ||
        cur.hasAttribute('data-strip-overflow-popover') ||
        cur.hasAttribute('data-strip-hover-bridge') ||
        cur.hasAttribute('data-strip-project-popover') ||
        cur.hasAttribute('data-strip-project-hover-bridge') ||
        cur.hasAttribute('data-mock-dialog') ||
        cur.hasAttribute('data-mock-confirm') ||
        cur.getAttribute('role') === 'dialog' ||
        cur.getAttribute('data-testid') === 'mock-dialog' ||
        cur.classList.contains('zv-dialog-content') ||
        cur.classList.contains('zv-dialog-overlay')
      ) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

/** Coordinates single-open drawer exclusivity with Escape and outside-click dismissal */
export function useSingleOpenStrip(validKeys?: ReadonlySet<string> | null) {
  const [openStripKey, setOpenStripKey] = useState<string | null>(null);

  const closeAllStrips = useCallback(() => {
    setOpenStripKey(null);
  }, []);

  useDismiss(openStripKey !== null, closeAllStrips, null, {
    behavior: 'pass-through',
    ignore: isInsideStripInteractiveSurface,
  });

  useEffect(() => {
    if (!validKeys || openStripKey === null) return;
    if (!validKeys.has(openStripKey)) {
      setOpenStripKey(null);
    }
  }, [openStripKey, validKeys]);

  const isStripOpen = useCallback((key: string) => openStripKey === key, [openStripKey]);

  const setStripOpen = useCallback((key: string, next: boolean) => {
    setOpenStripKey((prev) => (next ? key : prev === key ? null : prev));
  }, []);

  return { openStripKey, isStripOpen, setStripOpen, closeAllStrips };
}

function PureIconTilesPopover({
  header,
  targets,
  isViaUniversal,
}: {
  header?: string;
  targets: readonly SkillAgentStripTarget[];
  isViaUniversal?: boolean;
}) {
  return (
    <div
      data-via-universal-popover={isViaUniversal ? 'true' : undefined}
      data-strip-summary-popover="true"
      className="space-y-1.5"
    >
      {header ? (
        <div className="text-[11px] font-medium leading-[1.4] tabular-nums text-ink-2">
          {header}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        {targets.map((target) => {
          const iconId =
            target.iconId ?? resolveClientIconId(target.clientKind ?? target.id, target.name);
          return (
            <span
              key={target.id}
              role="img"
              title={target.name}
              aria-label={target.name}
              data-via-universal-tile={target.id}
              className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-[6px] border border-border/70 bg-card-subtle/60"
            >
              {iconId ? (
                <ClientIcon id={iconId} className="size-[15px] shrink-0" />
              ) : (
                <span className="text-[0.5625rem] font-semibold leading-none tracking-tight text-ink-2 select-none">
                  {buildNodeMonogram(target.name)}
                </span>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function CollapsedStripSummary({
  variant,
  targets,
  sharedState,
  sharedStatus,
  projectTags,
  hidden,
  summaryAlign,
  reduce,
}: {
  variant: 'item' | 'group';
  targets: readonly SkillAgentStripTarget[];
  sharedState?: 'on' | 'partial' | 'off';
  sharedStatus?: AgentIconStripProps['sharedStatus'];
  projectTags: readonly SkillStripProjectTag[];
  hidden: boolean;
  summaryAlign: 'start' | 'end';
  reduce: boolean;
}) {
  const { t } = useI18n();
  const isGroup = variant === 'group';
  const sharedVisible = sharedState === 'on' || (isGroup && sharedState === 'partial');
  const directTargets = targets.filter((item) =>
    isGroup
      ? isDirectInstalledStatus(item.status) || item.status === 'partial'
      : isDirectInstalledStatus(item.status),
  );
  const viaSharedTargets = targets.filter((item) => item.status === 'via_shared');
  const clientSlotBudget = sharedVisible ? MAX_COLLAPSED_ICONS - 1 : MAX_COLLAPSED_ICONS;
  const orderedActiveClients = [...directTargets, ...viaSharedTargets];
  const visibleClients = orderedActiveClients.slice(0, clientSlotBudget);
  const overflowClients = orderedActiveClients.slice(clientSlotBudget);
  const visibleProjects = projectTags.slice(0, MAX_COLLAPSED_PROJECT_TAGS);
  const overflowProjectCount = Math.max(0, projectTags.length - MAX_COLLAPSED_PROJECT_TAGS);
  const hasClientSummary = sharedVisible || orderedActiveClients.length > 0;
  const hasProjectSummary = projectTags.length > 0;
  const isEmpty = !hasClientSummary && !hasProjectSummary;

  if (isGroup && isEmpty) {
    return null;
  }

  const viaUniversalPopover =
    viaSharedTargets.length > 0 ? (
      <PureIconTilesPopover
        isViaUniversal
        header={t('skills.strip.viaUniversalPopoverHeader', { count: viaSharedTargets.length })}
        targets={viaSharedTargets}
      />
    ) : null;

  const overflowIsAllViaShared =
    overflowClients.length > 0 && overflowClients.every((item) => item.status === 'via_shared');

  return (
    <div
      aria-hidden={hidden}
      inert={hidden}
      data-strip-collapsed-preview="true"
      className={cn(
        'flex min-w-0 flex-1 items-center gap-1.5 transition-opacity',
        summaryAlign === 'end' ? 'justify-end' : 'justify-start',
        hidden ? 'pointer-events-none opacity-0 duration-75' : 'opacity-100 duration-150',
        reduce && 'duration-0',
      )}
    >
      {sharedVisible ? (
        <Tooltip
          content={viaUniversalPopover ?? t('skills.common.sharedDir')}
          side="top"
          sideOffset={6}
          delay={0}
          disabled={hidden}
          className={
            viaUniversalPopover
              ? 'w-auto max-w-[232px] rounded-[9px] p-2 whitespace-normal'
              : undefined
          }
        >
          <span
            data-strip-summary-shared="true"
            className={cn(
              'relative inline-flex size-[14px] shrink-0 items-center justify-center',
              sharedState === 'partial' && 'opacity-65',
            )}
          >
            <UniversalDirIcon size={14} className="shrink-0 text-foreground" />
            {sharedStatus === 'broken' || sharedStatus === 'stale' ? (
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute -top-0.5 -right-0.5 size-[5px] rounded-full ring-[1px] ring-card',
                  sharedStatus === 'broken' ? 'bg-destructive' : 'bg-amber-500',
                )}
              />
            ) : null}
          </span>
        </Tooltip>
      ) : null}

      {visibleClients.map((target) => {
        const iconId =
          target.iconId ?? resolveClientIconId(target.clientKind ?? target.id, target.name);
        const dotClass =
          target.status === 'broken'
            ? 'bg-destructive'
            : target.status === 'stale'
              ? 'bg-amber-500'
              : null;
        const tooltipText =
          target.status === 'partial' && target.partialCountText
            ? `${target.name} (${target.partialCountText})`
            : target.name;

        return (
          <Tooltip
            key={target.id}
            content={tooltipText}
            side="top"
            sideOffset={6}
            delay={0}
            disabled={hidden}
          >
            <span
              data-strip-summary-client={target.id}
              data-strip-summary-status={target.status}
              className={cn(
                'relative inline-flex size-[14px] shrink-0 items-center justify-center',
                target.status === 'partial' && 'opacity-65',
                target.status === 'via_shared' && 'opacity-85',
              )}
            >
              {iconId ? (
                <ClientIcon id={iconId} className="size-[14px] shrink-0" />
              ) : (
                <span className="inline-flex size-[14px] items-center justify-center text-[0.5625rem] font-semibold leading-none tracking-tight text-ink-2 select-none">
                  {buildNodeMonogram(target.name)}
                </span>
              )}
              {dotClass ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute -top-0.5 -right-0.5 size-[5px] rounded-full ring-[1px] ring-card',
                    dotClass,
                  )}
                />
              ) : null}
            </span>
          </Tooltip>
        );
      })}

      {overflowClients.length > 0 ? (
        <Tooltip
          content={
            overflowIsAllViaShared && viaUniversalPopover ? (
              viaUniversalPopover
            ) : (
              <PureIconTilesPopover
                isViaUniversal={viaSharedTargets.length > 0}
                header={
                  viaSharedTargets.length > 0
                    ? t('skills.strip.viaUniversalPopoverHeader', {
                        count: viaSharedTargets.length,
                      })
                    : undefined
                }
                targets={overflowClients}
              />
            )
          }
          side="top"
          sideOffset={6}
          delay={0}
          disabled={hidden}
          className="w-auto max-w-[232px] rounded-[9px] p-2 whitespace-normal"
        >
          <span
            data-strip-summary-overflow={overflowClients.length}
            data-strip-summary-direct-overflow={
              !overflowIsAllViaShared ? overflowClients.length : undefined
            }
            data-strip-summary-via-universal={
              viaSharedTargets.length > 0 ? viaSharedTargets.length : undefined
            }
            className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-black/[0.05] px-1 text-[11.5px] font-medium leading-[1.4] tabular-nums text-ink-3 select-none dark:bg-white/[0.08]"
          >
            +{overflowClients.length}
          </span>
        </Tooltip>
      ) : null}

      {hasClientSummary && hasProjectSummary ? (
        <span aria-hidden="true" className="h-[11px] w-px shrink-0 bg-border" />
      ) : null}

      {hasProjectSummary ? (
        <span
          data-strip-summary-projects="true"
          className="inline-flex min-w-0 shrink items-center gap-1"
        >
          {visibleProjects.map((project) => (
            <Tooltip
              key={project.id}
              content={project.name}
              side="top"
              sideOffset={6}
              delay={0}
              disabled={hidden}
            >
              <span
                data-strip-summary-project={project.id}
                className="inline-flex h-[18px] max-w-[7rem] min-w-0 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 text-[11px] leading-[1.4] text-ink-2 select-none"
              >
                <span
                  aria-hidden="true"
                  className="size-[5px] shrink-0 rounded-full"
                  style={{ backgroundColor: resolveProjectColorHex(project.color) }}
                />
                <span className="truncate">{project.name}</span>
              </span>
            </Tooltip>
          ))}
          {overflowProjectCount > 0 ? (
            <Tooltip
              content={projectTags.map((item) => item.name).join(' · ')}
              side="top"
              sideOffset={6}
              delay={0}
              disabled={hidden}
            >
              <span
                data-strip-summary-project-overflow={overflowProjectCount}
                className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-border bg-card-subtle px-1 text-[11.5px] font-medium leading-[1.4] tabular-nums text-ink-3 select-none"
              >
                +{overflowProjectCount}
              </span>
            </Tooltip>
          ) : null}
        </span>
      ) : null}

      {!isGroup && isEmpty ? (
        <span
          data-strip-summary-empty="true"
          className="truncate py-0.5 text-[11.5px] leading-[1.4] text-ink-3 select-none"
        >
          {t('skills.strip.noneEnabled')}
        </span>
      ) : null}
    </div>
  );
}

/** Default-collapsed inline drawer sliding `AgentIconStrip` leftward on hover or click */
export function CollapsibleAgentIconStrip({
  open,
  onOpenChange,
  variant,
  stripProps,
  projectTags,
  expandLabel,
  collapseLabel,
  summaryAlign,
  className,
}: CollapsibleAgentIconStripProps) {
  const reduce = useReducedMotion() ?? false;
  const [settled, setSettled] = useState(false);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [trackWidthPx, setTrackWidthPx] = useState<number>(0);

  const handleTrackWidth = useCallback((nextWidth: number) => {
    setTrackWidthPx((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  useObservedWidth(trackRef, stripProps.availableWidthPx !== undefined, handleTrackWidth);

  const openRef = useRef(open);
  openRef.current = open;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const pinnedRef = useRef(false);
  const openedByHoverRef = useRef(false);
  const hoverOpenedAtRef = useRef(0);
  const pointerInDrawerRef = useRef(false);
  const pointerInPopoverRef = useRef(false);
  const childPopoverOpenRef = useRef(false);
  const childPopoverPinnedRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onPopoverOpenChangeRef = useRef(stripProps.onPopoverOpenChange);
  onPopoverOpenChangeRef.current = stripProps.onPopoverOpenChange;

  const clearPendingClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingClose(), [clearPendingClose]);

  useEffect(() => {
    if (!open) {
      clearPendingClose();
      pinnedRef.current = false;
      openedByHoverRef.current = false;
      pointerInPopoverRef.current = false;
      childPopoverOpenRef.current = false;
      childPopoverPinnedRef.current = false;
      setSettled(false);
    }
  }, [clearPendingClose, open]);

  const scheduleHoverClose = useCallback(() => {
    clearPendingClose();
    if (!openRef.current || pinnedRef.current || childPopoverPinnedRef.current) return;
    if (pointerInDrawerRef.current || pointerInPopoverRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (
        openRef.current &&
        !pinnedRef.current &&
        !childPopoverPinnedRef.current &&
        !pointerInDrawerRef.current &&
        !pointerInPopoverRef.current
      ) {
        onOpenChangeRef.current(false);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearPendingClose]);

  const handleDrawerSurfaceEnter = useCallback(() => {
    pointerInDrawerRef.current = true;
    clearPendingClose();
  }, [clearPendingClose]);

  const handleDrawerSurfaceLeave = useCallback(() => {
    pointerInDrawerRef.current = false;
    scheduleHoverClose();
  }, [scheduleHoverClose]);

  const handleTriggerHoverEnter = useCallback(() => {
    pointerInDrawerRef.current = true;
    clearPendingClose();
    if (!openRef.current) {
      openedByHoverRef.current = true;
      hoverOpenedAtRef.current = Date.now();
      onOpenChangeRef.current(true);
    }
  }, [clearPendingClose]);

  const handlePopoverHoverEnter = useCallback(() => {
    pointerInPopoverRef.current = true;
    clearPendingClose();
    stripProps.onPopoverHoverEnter?.();
  }, [clearPendingClose, stripProps.onPopoverHoverEnter]);

  const handlePopoverHoverLeave = useCallback(() => {
    pointerInPopoverRef.current = false;
    stripProps.onPopoverHoverLeave?.();
    scheduleHoverClose();
  }, [scheduleHoverClose, stripProps.onPopoverHoverLeave]);

  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean, nextPinned = false) => {
      const wasOpen = childPopoverOpenRef.current;
      const resolvedPinned = nextOpen && nextPinned;
      childPopoverOpenRef.current = nextOpen;
      childPopoverPinnedRef.current = resolvedPinned;
      onPopoverOpenChangeRef.current?.(nextOpen, resolvedPinned);
      if (resolvedPinned) {
        clearPendingClose();
      } else if (!nextOpen && wasOpen) {
        pointerInPopoverRef.current = false;
        if (!closeTimerRef.current) {
          scheduleHoverClose();
        }
      }
    },
    [clearPendingClose, scheduleHoverClose],
  );

  const resolvedProjectTags = useMemo<readonly SkillStripProjectTag[]>(() => {
    if (projectTags) return projectTags;
    if (!stripProps.projectTargets) return [];
    return stripProps.projectTargets
      .filter((item) => item.status !== 'not_installed')
      .map((item) => ({ id: item.id, name: item.name, color: item.color }));
  }, [projectTags, stripProps.projectTargets]);

  if (
    stripProps.targets.length === 0 &&
    stripProps.sharedState === undefined &&
    stripProps.projectTargets === undefined &&
    resolvedProjectTags.length === 0
  ) {
    return null;
  }

  const toggleLabel = open ? collapseLabel : expandLabel;
  const resolvedSummaryAlign = summaryAlign ?? (variant === 'group' ? 'end' : 'start');
  const resolvedAvailableWidthPx =
    stripProps.availableWidthPx ??
    (trackWidthPx > 0 ? Math.max(0, trackWidthPx - FLUSH_DRAWER_CHROME_PX) : undefined);

  return (
    <div
      data-strip-drawer-root="true"
      data-strip-drawer-open={open ? 'true' : 'false'}
      data-strip-drawer-variant={variant}
      onClick={(event) => {
        if (variant !== 'group' || open) {
          event.stopPropagation();
        }
      }}
      onMouseEnter={handleDrawerSurfaceEnter}
      onPointerEnter={handleDrawerSurfaceEnter}
      onMouseLeave={handleDrawerSurfaceLeave}
      onPointerLeave={handleDrawerSurfaceLeave}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
      className={cn(
        'relative flex h-6 min-w-0 items-center gap-1',
        variant === 'group' ? 'flex-1 justify-end' : 'w-full justify-between',
        className,
      )}
    >
      <CollapsedStripSummary
        variant={variant}
        targets={stripProps.targets}
        sharedState={stripProps.sharedState}
        sharedStatus={stripProps.sharedStatus}
        projectTags={resolvedProjectTags}
        hidden={open}
        summaryAlign={resolvedSummaryAlign}
        reduce={reduce}
      />

      {/* Full-width right-aligned flush overlay track anchored left of the caret trigger */}
      <div
        ref={trackRef}
        aria-hidden={!open}
        data-strip-floating-track="true"
        className="pointer-events-none absolute inset-y-0 right-[28px] left-0 z-[1] flex items-center justify-end"
      >
        <AnimatePresence initial={false}>
          {open ? (
            <PresenceGate key="drawer">
              {({ gate }) => (
                <motion.div
                  data-strip-floating-drawer="true"
                  data-strip-surface-match="true"
                  initial={reduce ? false : { clipPath: 'inset(0 0 0 100%)', x: 12 }}
                  animate={
                    reduce
                      ? { x: 0 }
                      : {
                          clipPath: settled ? 'none' : 'inset(0 0 0 0%)',
                          x: 0,
                        }
                  }
                  exit={
                    reduce
                      ? { transition: { duration: 0 } }
                      : {
                          clipPath: settled
                            ? ['inset(0 0 0 0%)', 'inset(0 0 0 100%)']
                            : 'inset(0 0 0 100%)',
                          x: 10,
                          transition: DRAWER_EXIT_TRANSITION,
                        }
                  }
                  transition={reduce ? { duration: 0 } : DRAWER_ENTER_TRANSITION}
                  onAnimationComplete={() => {
                    if (open) setSettled(true);
                  }}
                  inert={gate.inert}
                  style={gate.style}
                  onClick={(event) => event.stopPropagation()}
                  className="zv-strip-surface pointer-events-auto relative flex h-full w-full min-w-0 items-center justify-end pl-2 after:absolute after:inset-y-0 after:-right-1.5 after:w-1.5 after:content-['']"
                >
                  <AgentIconStrip
                    {...stripProps}
                    compact={stripProps.compact ?? variant === 'item'}
                    availableWidthPx={resolvedAvailableWidthPx}
                    align={stripProps.align ?? 'end'}
                    widthMode={stripProps.widthMode ?? 'fill'}
                    stopPropagation={stripProps.stopPropagation ?? true}
                    onPopoverHoverEnter={handlePopoverHoverEnter}
                    onPopoverHoverLeave={handlePopoverHoverLeave}
                    onPopoverOpenChange={handlePopoverOpenChange}
                  />
                </motion.div>
              )}
            </PresenceGate>
          ) : null}
        </AnimatePresence>
      </div>

      <Tooltip content={expandLabel} side="top" sideOffset={6} disabled={open}>
        <button
          type="button"
          aria-expanded={open}
          aria-label={toggleLabel}
          data-strip-drawer-toggle="true"
          onMouseEnter={handleTriggerHoverEnter}
          onPointerEnter={handleTriggerHoverEnter}
          onClick={(event) => {
            event.stopPropagation();
            clearPendingClose();
            if (!open) {
              pinnedRef.current = true;
              openedByHoverRef.current = false;
              onOpenChange(true);
              return;
            }
            if (
              openedByHoverRef.current &&
              Date.now() - hoverOpenedAtRef.current < HOVER_CLICK_PROMOTE_MS
            ) {
              pinnedRef.current = true;
              openedByHoverRef.current = false;
              return;
            }
            pinnedRef.current = false;
            openedByHoverRef.current = false;
            onOpenChange(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.stopPropagation();
            }
          }}
          className="zv-ghost-icon-btn relative z-[2] inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] active:scale-[0.94] select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
        >
          <CaretLeft
            aria-hidden="true"
            className={cn(
              'size-3.5 transition-transform duration-200 ease-out',
              open && 'rotate-180',
            )}
          />
        </button>
      </Tooltip>
    </div>
  );
}
