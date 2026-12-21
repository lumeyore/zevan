import { autoUpdate } from '@floating-ui/dom';
import { CaretLeft, DotsThree } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  type ClampedPopoverCoords,
  computeClampedMcpPopoverCoords,
  McpCompactClientsPopover,
  McpCompactScopePopover,
} from '@/components/mcp-compact-popovers';
import { Tooltip } from '@/components/motion/tooltip';
import { normalizeProjectScope, type ProjectScopeOption } from '@/components/project-scope-popover';
import { getPopoverMotionProps, resolvePopoverTransformOrigin } from '@/components/ui/overlays';
import { deriveAgentVisibilityState } from '@/components/upstream-visibility-editor';
import { fetchTokens, type ProjectScope, type TokensResponse } from '@/lib/api';
import { normalizeVisibilityClientList } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useObservedWidth } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { UpstreamSummaryV3 } from './mcp-v3-api';
import { isManagedMcpService, type McpProjectMeta } from './mcp-v3-helpers';

const HOVER_CLOSE_GRACE_MS = 200;
const HOVER_CLICK_PROMOTE_MS = 250;
const STRIP_ENTER = { duration: 0.2, ease: [0.22, 1, 0.36, 1] } as const;
const STRIP_EXIT = { duration: 0.15, ease: [0.4, 0, 0.2, 1] } as const;
const ACTION_GAP_PX = 2;
const MORE_TRIGGER_WIDTH_PX = 24;
const DRAWER_PAD_LEFT_PX = 4;

type StripActionId = 'sleep-wake' | 'reconnect' | 'scope' | 'clients' | 'toggle-enable';

interface StripActionDescriptor {
  id: StripActionId;
  label: string;
  danger?: boolean;
  active?: boolean;
  ariaExpanded?: boolean;
  onClick: () => void;
}

function estimateActionButtonWidthPx(label: string): number {
  let textWidth = 0;
  for (const ch of label) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e7f) textWidth += 12.5;
    else if ('ilI1tfrj.,|!:; '.includes(ch)) textWidth += 5;
    else textWidth += 7.4;
  }
  return Math.ceil(textWidth) + 16;
}

/** Computes how many leading quick-action buttons fit inside the drawer width before folding into `···` */
export function computeMcpStripVisibleCount(
  labels: readonly string[],
  availableWidthPx?: number,
): number {
  if (labels.length === 0) return 0;
  if (availableWidthPx === undefined || availableWidthPx <= 0) return labels.length;

  const widths = labels.map(estimateActionButtonWidthPx);
  const totalWidth =
    DRAWER_PAD_LEFT_PX +
    widths.reduce((sum, w) => sum + w, 0) +
    Math.max(0, widths.length - 1) * ACTION_GAP_PX;
  if (totalWidth <= availableWidthPx) return labels.length;

  const budgetForActions = availableWidthPx - DRAWER_PAD_LEFT_PX - MORE_TRIGGER_WIDTH_PX;
  if (budgetForActions <= 0) return 0;

  let used = 0;
  let visible = 0;
  for (const width of widths) {
    const needed = used + width + ACTION_GAP_PX;
    if (needed > budgetForActions) break;
    used = needed;
    visible += 1;
  }
  return visible;
}

export interface McpQuickActionStripProps {
  service: UpstreamSummaryV3;
  projects: readonly McpProjectMeta[];
  open: boolean;
  busy?: boolean;
  bounded?: boolean;
  availableWidthPx?: number;
  onOpenChange: (next: boolean) => void;
  onSleepOrWake: (service: UpstreamSummaryV3) => void;
  onReconnect: (service: UpstreamSummaryV3) => void;
  onSaveScope: (service: UpstreamSummaryV3, nextScope: ProjectScope) => Promise<boolean>;
  onSaveClients: (service: UpstreamSummaryV3, nextAgents: { only: string[] }) => Promise<boolean>;
  onToggleEnable: (service: UpstreamSummaryV3) => void;
}

const STRIP_BTN_BASE =
  'zv-focus-ring inline-flex h-[24px] shrink-0 cursor-pointer items-center rounded-[6px] border-0 bg-transparent px-[7px] text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors disabled:cursor-not-allowed disabled:opacity-45';
const STRIP_BTN_CLS = `${STRIP_BTN_BASE} hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-foreground`;
const STRIP_DANGER_BTN_CLS = `${STRIP_BTN_BASE} hover:bg-destructive/10 hover:text-destructive`;

/** Hover-to-slide quick action strip on MCP cards and list rows with width-aware `···` folding and compact popovers */
export function McpQuickActionStrip({
  service,
  projects,
  open,
  busy = false,
  bounded = true,
  availableWidthPx,
  onOpenChange,
  onSleepOrWake,
  onReconnect,
  onSaveScope,
  onSaveClients,
  onToggleEnable,
}: McpQuickActionStripProps) {
  const { locale } = useI18n();
  const text = useMcpV3Text(locale);
  const reduce = useReducedMotion() ?? false;

  const [activePopover, setActivePopover] = useState<'scope' | 'clients' | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [popoverSession, setPopoverSession] = useState(0);
  const [popoverSaving, setPopoverSaving] = useState(false);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);
  const [coords, setCoords] = useState<ClampedPopoverCoords | null>(null);
  const [moreCoords, setMoreCoords] = useState<{ x: number; y: number; placement: string } | null>(
    null,
  );
  const [measuredTrackWidthPx, setMeasuredTrackWidthPx] = useState(0);

  const savedScope = useMemo(() => resolveUpstreamProjectScope(service), [service]);
  const savedVis = useMemo(
    () => deriveAgentVisibilityState(service.agents?.only),
    [service.agents?.only],
  );

  const openRef = useRef(open);
  openRef.current = open;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const activePopoverRef = useRef(activePopover);
  activePopoverRef.current = activePopover;
  const moreOpenRef = useRef(moreOpen);
  moreOpenRef.current = moreOpen;

  const pinnedRef = useRef(false);
  const openedByHoverRef = useRef(false);
  const hoverOpenedAtRef = useRef(0);
  const pointerInStripRef = useRef(false);
  const hadOverlayRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const scopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const clientsBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const handleTrackWidth = useCallback((nextWidth: number) => {
    setMeasuredTrackWidthPx((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  useObservedWidth(trackRef, !bounded || availableWidthPx !== undefined, handleTrackWidth);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    if (!open) {
      clearCloseTimer();
      pinnedRef.current = false;
      openedByHoverRef.current = false;
      hadOverlayRef.current = false;
      setActivePopover(null);
      setMoreOpen(false);
    }
  }, [clearCloseTimer, open]);

  useEffect(() => {
    if (activePopover !== 'clients') return;
    let cancelled = false;
    void fetchTokens()
      .then((res) => {
        if (!cancelled) setRegisteredTokens(res.entryTokens || []);
      })
      .catch(() => {
        if (!cancelled) setRegisteredTokens([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activePopover]);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    if (
      !openRef.current ||
      pinnedRef.current ||
      activePopoverRef.current !== null ||
      moreOpenRef.current
    ) {
      return;
    }
    if (pointerInStripRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (
        openRef.current &&
        !pinnedRef.current &&
        activePopoverRef.current === null &&
        !moreOpenRef.current &&
        !pointerInStripRef.current
      ) {
        onOpenChangeRef.current(false);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearCloseTimer]);

  useEffect(() => {
    if (activePopover !== null || moreOpen) {
      hadOverlayRef.current = true;
      clearCloseTimer();
      return;
    }
    if (open && hadOverlayRef.current) {
      hadOverlayRef.current = false;
      scheduleHoverClose();
    }
  }, [activePopover, clearCloseTimer, moreOpen, open, scheduleHoverClose]);

  useLayoutEffect(() => {
    if (!activePopover) return;
    const anchor =
      (activePopover === 'scope' ? scopeBtnRef.current : clientsBtnRef.current) ??
      moreBtnRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    let cancelled = false;
    const update = () => {
      void computeClampedMcpPopoverCoords(anchor, panel).then((next) => {
        if (!cancelled) setCoords(next);
      });
    };
    update();
    const cleanup = autoUpdate(anchor, panel, update);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [activePopover]);

  useLayoutEffect(() => {
    if (!moreOpen) return;
    const anchor = moreBtnRef.current;
    const menu = moreMenuRef.current;
    if (!anchor || !menu) return;
    let cancelled = false;
    const update = () => {
      void computeClampedMcpPopoverCoords(anchor, menu).then((next) => {
        if (!cancelled) setMoreCoords(next);
      });
    };
    update();
    const cleanup = autoUpdate(anchor, menu, update);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [moreOpen]);

  const ignoreAnchor = useCallback(
    (target: Element) =>
      Boolean(
        scopeBtnRef.current?.contains(target) ||
          clientsBtnRef.current?.contains(target) ||
          moreBtnRef.current?.contains(target),
      ),
    [],
  );

  const ignoreMoreAnchor = useCallback(
    (target: Element) => Boolean(moreBtnRef.current?.contains(target)),
    [],
  );

  useDismiss(
    activePopover !== null,
    () => {
      if (!popoverSaving) setActivePopover(null);
    },
    panelRef,
    { ignore: ignoreAnchor },
  );

  useDismiss(
    moreOpen,
    () => {
      setMoreOpen(false);
    },
    moreMenuRef,
    { ignore: ignoreMoreAnchor },
  );

  const isManaged = isManagedMcpService(service);
  const health = resolveUpstreamHealth(service);
  const isDisabled = health === 'disabled';
  const isRunning = health === 'running';
  const hasRestrictedClients = normalizeVisibilityClientList(service.agents?.only).length > 0;

  const projectOptions = useMemo<ProjectScopeOption[]>(
    () => projects.map((p) => ({ id: p.id, name: p.name, color: p.color })),
    [projects],
  );

  const openCompactPopover = useCallback(
    (kind: 'scope' | 'clients') => {
      clearCloseTimer();
      const next = activePopoverRef.current === kind ? null : kind;
      setMoreOpen(false);
      if (next !== null) {
        setPopoverSession((n) => n + 1);
      }
      setActivePopover(next);
    },
    [clearCloseTimer],
  );

  const allActions: StripActionDescriptor[] = [];
  if (isManaged && !isDisabled) {
    allActions.push({
      id: 'sleep-wake',
      label: isRunning ? text.actions.sleep : text.actions.wake,
      onClick: () => {
        setMoreOpen(false);
        onSleepOrWake(service);
      },
    });
  }
  if (!isDisabled) {
    allActions.push({
      id: 'reconnect',
      label: text.actions.reconnect,
      onClick: () => {
        setMoreOpen(false);
        onReconnect(service);
      },
    });
  }
  allActions.push({
    id: 'scope',
    label: text.actions.switchScope,
    active: activePopover === 'scope',
    ariaExpanded: activePopover === 'scope',
    onClick: () => openCompactPopover('scope'),
  });
  allActions.push({
    id: 'clients',
    label: hasRestrictedClients ? text.actions.editClients : text.actions.limitClients,
    active: activePopover === 'clients',
    ariaExpanded: activePopover === 'clients',
    onClick: () => openCompactPopover('clients'),
  });
  allActions.push({
    id: 'toggle-enable',
    label: isDisabled ? text.actions.enable : text.actions.disable,
    danger: !isDisabled,
    onClick: () => {
      setMoreOpen(false);
      onToggleEnable(service);
    },
  });

  const resolvedAvailableWidthPx = bounded
    ? (availableWidthPx ?? (measuredTrackWidthPx > 0 ? measuredTrackWidthPx : undefined))
    : undefined;
  const visibleCount = computeMcpStripVisibleCount(
    allActions.map((item) => item.label),
    resolvedAvailableWidthPx,
  );
  const inlineActions = allActions.slice(0, visibleCount);
  const overflowActions = allActions.slice(visibleCount);

  useEffect(() => {
    if (overflowActions.length === 0 && moreOpen) {
      setMoreOpen(false);
    }
  }, [moreOpen, overflowActions.length]);

  const handleApplyScope = async (nextScope: ProjectScope) => {
    if (popoverSaving) return;
    setPopoverSaving(true);
    try {
      const ok = await onSaveScope(service, normalizeProjectScope(nextScope));
      if (ok) {
        setActivePopover(null);
        onOpenChange(false);
      }
    } finally {
      setPopoverSaving(false);
    }
  };

  const handleApplyClients = async (nextAgents: { only: string[] }) => {
    if (popoverSaving) return;
    setPopoverSaving(true);
    try {
      const ok = await onSaveClients(service, nextAgents);
      if (ok) {
        setActivePopover(null);
        onOpenChange(false);
      }
    } finally {
      setPopoverSaving(false);
    }
  };

  return (
    <div
      data-strip-drawer-root="true"
      data-mcp-strip={service.name}
      data-mcp-strip-open={open ? 'true' : 'false'}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
      onMouseEnter={() => {
        pointerInStripRef.current = true;
        clearCloseTimer();
      }}
      onMouseLeave={() => {
        pointerInStripRef.current = false;
        scheduleHoverClose();
      }}
      className={cn(
        'inline-flex h-[24px] shrink-0 items-center justify-end',
        !bounded && 'relative',
      )}
    >
      <div
        ref={trackRef}
        className={cn(
          'pointer-events-none absolute inset-y-0 right-[30px] z-[1] flex items-center justify-end',
          bounded && 'left-0',
        )}
      >
        <AnimatePresence initial={false}>
          {open ? (
            <motion.div
              key="mcp-strip-drawer"
              data-mcp-strip-drawer={service.name}
              data-strip-surface-match="true"
              initial={reduce ? { opacity: 0 } : { opacity: 0, x: 10 }}
              animate={reduce ? { opacity: 1 } : { opacity: 1, x: 0 }}
              exit={
                reduce
                  ? { opacity: 0, transition: { duration: 0 } }
                  : { opacity: 0, x: 8, transition: STRIP_EXIT }
              }
              transition={reduce ? { duration: 0 } : STRIP_ENTER}
              className={cn(
                "zv-strip-surface pointer-events-auto relative flex h-full items-center justify-end gap-[2px] pl-1 after:absolute after:inset-y-0 after:-right-1.5 after:w-1.5 after:content-['']",
                bounded ? 'w-full min-w-0' : 'inline-flex',
              )}
            >
              {inlineActions.map((action) => (
                <button
                  key={action.id}
                  ref={
                    action.id === 'scope'
                      ? scopeBtnRef
                      : action.id === 'clients'
                        ? clientsBtnRef
                        : undefined
                  }
                  type="button"
                  disabled={busy}
                  data-mcp-action={action.id}
                  aria-expanded={action.ariaExpanded}
                  onClick={action.onClick}
                  className={cn(
                    action.danger ? STRIP_DANGER_BTN_CLS : STRIP_BTN_CLS,
                    action.active && 'bg-black/[0.06] text-foreground dark:bg-white/[0.08]',
                  )}
                >
                  {action.label}
                </button>
              ))}

              {overflowActions.length > 0 ? (
                <button
                  ref={moreBtnRef}
                  type="button"
                  disabled={busy}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-label={text.actions.moreActions}
                  data-mcp-strip-more={service.name}
                  onClick={() => {
                    clearCloseTimer();
                    setActivePopover(null);
                    setMoreOpen((prev) => !prev);
                  }}
                  className={cn(
                    'zv-focus-ring inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-45',
                    moreOpen && 'bg-black/[0.06] text-foreground dark:bg-white/[0.08]',
                  )}
                >
                  <DotsThree weight="bold" aria-hidden="true" className="size-3.5" />
                </button>
              ) : null}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      <Tooltip content={text.actions.quickActions} side="top" sideOffset={6} disabled={open}>
        <button
          type="button"
          aria-expanded={open}
          aria-label={text.actions.quickActions}
          data-mcp-strip-trigger={service.name}
          onMouseEnter={() => {
            pointerInStripRef.current = true;
            clearCloseTimer();
            if (!openRef.current) {
              openedByHoverRef.current = true;
              hoverOpenedAtRef.current = Date.now();
              onOpenChangeRef.current(true);
            }
          }}
          onClick={(e) => {
            e.stopPropagation();
            clearCloseTimer();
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
            setActivePopover(null);
            setMoreOpen(false);
            onOpenChange(false);
          }}
          className={cn(
            'zv-focus-ring relative z-[2] inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent transition-[background-color,color,transform] duration-150 active:scale-[0.94]',
            open
              ? 'bg-black/[0.06] text-foreground dark:bg-white/[0.08]'
              : 'text-ink-3 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]',
          )}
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

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence
            onExitComplete={() => {
              if (!moreOpenRef.current) setMoreCoords(null);
            }}
          >
            {moreOpen && overflowActions.length > 0 ? (
              <motion.div
                key="mcp-strip-more-menu"
                ref={moreMenuRef}
                role="menu"
                data-strip-overflow-popover="true"
                data-mcp-strip-more-menu={service.name}
                aria-label={text.actions.moreActions}
                {...getPopoverMotionProps(reduce, Boolean(moreCoords))}
                style={{
                  position: 'fixed',
                  left: moreCoords ? `${moreCoords.x}px` : 0,
                  top: moreCoords ? `${moreCoords.y}px` : 0,
                  visibility: moreCoords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(moreCoords?.placement),
                }}
                onClick={(e) => e.stopPropagation()}
                className="zv-popover-shell z-50 min-w-[120px] p-1"
              >
                {overflowActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    data-mcp-action={action.id}
                    onClick={action.onClick}
                    className={cn(
                      'zv-focus-ring flex w-full cursor-pointer items-center rounded-[6px] px-2.5 py-1.5 text-left text-[12px] font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                      action.danger
                        ? 'text-ink-2 hover:bg-destructive/10 hover:text-destructive'
                        : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
                    )}
                  >
                    {action.label}
                  </button>
                ))}
              </motion.div>
            ) : null}
          </AnimatePresence>,
          document.body,
        )}

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence
            onExitComplete={() => {
              if (!activePopoverRef.current) setCoords(null);
            }}
          >
            {activePopover ? (
              <motion.div
                key="mcp-strip-pop"
                ref={panelRef}
                role="dialog"
                data-strip-overflow-popover="true"
                data-mcp-compact-popover={activePopover}
                aria-label={
                  activePopover === 'scope' ? text.actions.switchScope : text.actions.limitClients
                }
                {...getPopoverMotionProps(reduce, Boolean(coords))}
                style={{
                  position: 'fixed',
                  left: coords ? `${coords.x}px` : 0,
                  top: coords ? `${coords.y}px` : 0,
                  visibility: coords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
                }}
                onClick={(e) => e.stopPropagation()}
                className={cn(
                  'zv-popover-shell z-50 p-1.5',
                  activePopover === 'scope' ? 'w-[224px]' : 'w-[228px]',
                )}
              >
                {activePopover === 'scope' ? (
                  <McpCompactScopePopover
                    key={`scope-${popoverSession}`}
                    savedScope={savedScope}
                    projects={projectOptions}
                    saving={popoverSaving}
                    onApplyScope={handleApplyScope}
                  />
                ) : (
                  <McpCompactClientsPopover
                    key={`clients-${popoverSession}`}
                    savedMode={savedVis.mode}
                    savedItems={savedVis.items}
                    registeredTokens={registeredTokens}
                    saving={popoverSaving}
                    onApplyClients={handleApplyClients}
                  />
                )}
              </motion.div>
            ) : null}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
