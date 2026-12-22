import type React from 'react';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import {
  AGENT_STRIP_ALL_BUTTON_DEFAULT_PX,
  AGENT_STRIP_COMPACT_ICON_SIZE_PX,
  AGENT_STRIP_COMPACT_MIN_VISIBLE,
  AGENT_STRIP_COMPACT_SHARED_SLOT_WIDTH_PX,
  AGENT_STRIP_ICON_SIZE_PX,
  AGENT_STRIP_MAX_VISIBLE,
  AGENT_STRIP_MIN_VISIBLE,
  AGENT_STRIP_PROJECT_DIVIDER_OVERHEAD_PX,
  AGENT_STRIP_PROJECT_SLOT_WIDTH_PX,
  AGENT_STRIP_SAFETY_MARGIN_PX,
  AGENT_STRIP_SHARED_SLOT_WIDTH_PX,
  computeAgentStripIdealWidthPx,
  computeAgentStripVisibleCount,
  type SkillAgentStripTarget,
  type SkillClientInstallStatus,
  type SkillStripProjectTarget,
} from '@/components/skills/types';
import { DialogPortalContainerContext } from '@/components/ui/overlays';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useObservedWidth, useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';
import {
  AgentStripOverflowPopover,
  type AgentStripPopoverLayout,
  getStripGlyphTone,
  isStripTargetActive,
  renderStripClientGlyph,
  STRIP_STATUS_VISUAL,
} from './AgentStripOverflowPopover';
import { AgentStripProjectControl } from './AgentStripProjectPopover';
import { UniversalDirIcon } from './UniversalDirIcon';

export type { AgentStripPopoverLayout };

export interface AgentIconStripProps {
  /** Client installation targets ordered by priority/pinning. */
  targets: readonly SkillAgentStripTarget[];
  /** Whether to render the leading "All" toggle button. Defaults to `true`. */
  showAllButton?: boolean;
  /** Disables toggling actions across the strip. */
  disabled?: boolean;
  /** Stops click/keyboard events from bubbling to parent row handlers. */
  stopPropagation?: boolean;
  /** Alignment along the horizontal container axis. */
  align?: 'start' | 'end';
  /** Width sizing mode: `'ideal'` hugs full unshrunk targets without shrinking below parent budget; `'fill'` spans 100% width. */
  widthMode?: 'ideal' | 'fill';
  /** Optional explicit container width override (primarily for deterministic testing). */
  availableWidthPx?: number;
  /** Compact 22px button sizing with 4px gap for narrow 3-column card footers. */
  compact?: boolean;
  /** Optional minimum visible client icon clamp override. */
  minVisible?: number;
  /** Optional Universal Dir (`~/.agents/skills`) state rendered inside the strip after `All`. */
  sharedState?: 'on' | 'partial' | 'off';
  /** Optional health state when Universal Dir is active on a single skill. */
  sharedStatus?: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'>;
  /** Optional partial ratio summary for Universal Dir in group mode (e.g. "2/4"). */
  sharedCountText?: string;
  /** Resolved Universal Dir path displayed in tooltip. */
  sharedPath?: string | null;
  /** Marks the Universal Dir toggle as busy. */
  sharedBusy?: boolean;
  /** Enables group tri-state tooltips across client buttons and `All`. */
  groupMode?: boolean;
  /** Called when clicking the inline Universal Dir toggle. */
  onToggleShared?: () => void;
  /** Called when clicking an individual client icon or overflow popover row. */
  onToggleClient?: (target: SkillAgentStripTarget) => void;
  /** Called when clicking the leading "All" button (`allActive` reflects current state). */
  onToggleAll?: (allActive: boolean) => void;
  /** Called when clicking "Install Targets" inside the overflow popover. */
  onOpenInstallTargets?: () => void;
  /** Optional registered projects shown in the trailing quick project popover. */
  projectTargets?: readonly SkillStripProjectTarget[];
  /** Called when toggling a project inside the trailing quick project popover. */
  onToggleProject?: (project: SkillStripProjectTarget) => void;
  /** Internal hover bridge callback when pointer enters a floating child popover */
  onPopoverHoverEnter?: () => void;
  /** Internal hover bridge callback when pointer leaves a floating child popover */
  onPopoverHoverLeave?: () => void;
  /** Internal callback notifying when any child popover opens, pins, or closes */
  onPopoverOpenChange?: (open: boolean, pinned?: boolean) => void;
  /** Extra utility classes on the strip wrapper. */
  className?: string;
}

const POPOVER_WIDTH_PX = 252;
const POPOVER_GAP_PX = 6;
const POPOVER_ESTIMATED_HEIGHT_PX = 284;
const VIEWPORT_PADDING_PX = 8;
const HOVER_CLOSE_DELAY_MS = 140;
const STRIP_BTN_BASE =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-[6px] border transition-colors select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35';

/** Computes viewport-safe right-aligned floating popover layout and hover bridge bounds. */
export function computeAgentStripPopoverLayout(
  triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  viewport: { width: number; height: number },
): AgentStripPopoverLayout {
  const width = Math.min(POPOVER_WIDTH_PX, Math.max(180, viewport.width - VIEWPORT_PADDING_PX * 2));
  const rawLeft = triggerRect.right - width;
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewport.width - width - VIEWPORT_PADDING_PX);
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rawLeft, maxLeft));

  const spaceBelow = viewport.height - triggerRect.bottom - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
  const spaceAbove = triggerRect.top - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
  const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
  const avail = openAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(140, Math.min(POPOVER_ESTIMATED_HEIGHT_PX, avail));
  const top = openAbove
    ? Math.max(VIEWPORT_PADDING_PX, triggerRect.top - POPOVER_GAP_PX - maxHeight)
    : Math.min(
        Math.max(VIEWPORT_PADDING_PX, triggerRect.bottom + POPOVER_GAP_PX),
        Math.max(VIEWPORT_PADDING_PX, viewport.height - maxHeight - VIEWPORT_PADDING_PX),
      );
  return {
    left,
    top,
    width,
    maxHeight,
    transformOrigin: openAbove ? 'bottom right' : 'top right',
    bridgeRect: {
      left: Math.min(left, triggerRect.left),
      top: openAbove ? triggerRect.top - POPOVER_GAP_PX - 2 : triggerRect.bottom - 2,
      width: Math.max(width, triggerRect.width),
      height: POPOVER_GAP_PX + 6,
    },
  };
}

const DEFAULT_SHARED_PATH_DISPLAY = '~/.agents/skills';

const SHARED_BTN_STYLE: Record<'on' | 'partial' | 'off', string> = {
  on: 'border-border-strong bg-card text-foreground hover:bg-surface-hover',
  partial:
    'border-[1.5px] border-dashed border-ink-3/60 bg-card-subtle/60 text-ink-3 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
  off: 'border-transparent bg-transparent text-ink-3 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
};

const STATIC_TOOLTIP_KEY = {
  stale: 'skills.strip.staleTip',
  broken: 'skills.strip.brokenTip',
  not_installed: 'skills.strip.installClientTip',
} as const;

/** Magpie-style single-row non-wrapping agent install icon strip with `+N` hover overflow popover. */
export function AgentIconStrip({
  targets,
  showAllButton = true,
  disabled = false,
  stopPropagation = true,
  align = 'end',
  widthMode = 'ideal',
  availableWidthPx,
  compact = false,
  minVisible,
  sharedState,
  sharedStatus,
  sharedCountText,
  sharedPath,
  sharedBusy = false,
  groupMode = false,
  onToggleShared,
  onToggleClient,
  onToggleAll,
  onOpenInstallTargets,
  projectTargets,
  onToggleProject,
  onPopoverHoverEnter,
  onPopoverHoverLeave,
  onPopoverOpenChange,
  className,
}: AgentIconStripProps) {
  const { t } = useI18n();
  const portalContainer = useContext(DialogPortalContainerContext);

  const stripRef = useRef<HTMLDivElement | null>(null);
  const allBtnRef = useRef<HTMLButtonElement | null>(null);
  const projectBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [measuredWidthPx, setMeasuredWidthPx] = useState<number>(0);
  const [measuredAllWidthPx, setMeasuredAllWidthPx] = useState<number>(
    showAllButton ? AGENT_STRIP_ALL_BUTTON_DEFAULT_PX : 0,
  );
  const [measuredProjectBtnWidthPx, setMeasuredProjectBtnWidthPx] = useState<number>(0);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [projectPopoverState, setProjectPopoverState] = useState({ open: false, pinned: false });
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [popoverLayout, setPopoverLayout] = useState<AgentStripPopoverLayout>({
    left: VIEWPORT_PADDING_PX,
    top: VIEWPORT_PADDING_PX,
    width: POPOVER_WIDTH_PX,
    maxHeight: POPOVER_ESTIMATED_HEIGHT_PX,
    transformOrigin: 'top right',
    bridgeRect: { left: 0, top: 0, width: 0, height: 0 },
  });

  const handleProjectPopoverOpenChange = useCallback((nextOpen: boolean, nextPinned = false) => {
    const resolvedPinned = nextOpen && nextPinned;
    setProjectPopoverState((prev) =>
      prev.open === nextOpen && prev.pinned === resolvedPinned
        ? prev
        : { open: nextOpen, pinned: resolvedPinned },
    );
  }, []);

  const anyPopoverOpen = popoverOpen || projectPopoverState.open;
  const anyPopoverPinned = (popoverOpen && pinnedOpen) || projectPopoverState.pinned;
  const onPopoverOpenChangeRef = useRef(onPopoverOpenChange);
  onPopoverOpenChangeRef.current = onPopoverOpenChange;

  useEffect(() => {
    onPopoverOpenChangeRef.current?.(anyPopoverOpen, anyPopoverPinned);
  }, [anyPopoverOpen, anyPopoverPinned]);

  useEffect(() => {
    return () => {
      onPopoverOpenChangeRef.current?.(false, false);
    };
  }, []);

  const clearPendingClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingClose(), [clearPendingClose]);

  const showSharedSlot = sharedState !== undefined;
  const showProjectSlot = projectTargets !== undefined;
  const projectActiveCount = projectTargets
    ? projectTargets.filter((item) => item.status !== 'not_installed').length
    : 0;
  const allLabel = t('skills.common.all');
  const projectsLabel = t('skills.strip.projectsTrigger');

  const measureControlButtons = useCallback(
    (maxBoundPx = 220) => {
      if (!showAllButton) {
        setMeasuredAllWidthPx((prev) => (prev === 0 ? prev : 0));
      } else if (allBtnRef.current) {
        const btnWidth = Math.ceil(allBtnRef.current.getBoundingClientRect().width);
        if (btnWidth > 0 && btnWidth < maxBoundPx) {
          setMeasuredAllWidthPx((prev) => (prev === btnWidth ? prev : btnWidth));
        }
      }
      if (!showProjectSlot) {
        setMeasuredProjectBtnWidthPx((prev) => (prev === 0 ? prev : 0));
      } else if (projectBtnRef.current) {
        const btnWidth = Math.ceil(projectBtnRef.current.getBoundingClientRect().width);
        if (btnWidth > 0 && btnWidth < maxBoundPx) {
          setMeasuredProjectBtnWidthPx((prev) => (prev === btnWidth ? prev : btnWidth));
        }
      }
    },
    [showAllButton, showProjectSlot],
  );

  const measureStripWidths = useCallback(
    (nextWidth: number) => {
      setMeasuredWidthPx((prev) => (prev === nextWidth ? prev : nextWidth));
      measureControlButtons(Math.min(220, nextWidth));
    },
    [measureControlButtons],
  );

  useObservedWidth(stripRef, availableWidthPx !== undefined, measureStripWidths);

  useLayoutEffect(() => {
    void allLabel;
    void projectsLabel;
    void projectActiveCount;
    void compact;
    measureControlButtons(220);
  }, [allLabel, compact, measureControlButtons, projectActiveCount, projectsLabel]);

  const iconWidthPx = compact ? AGENT_STRIP_COMPACT_ICON_SIZE_PX : AGENT_STRIP_ICON_SIZE_PX;
  const leadingExtraWidthPx = showSharedSlot
    ? compact
      ? AGENT_STRIP_COMPACT_SHARED_SLOT_WIDTH_PX
      : AGENT_STRIP_SHARED_SLOT_WIDTH_PX
    : 0;
  const trailingExtraWidthPx = showProjectSlot
    ? measuredProjectBtnWidthPx > 0
      ? measuredProjectBtnWidthPx + AGENT_STRIP_PROJECT_DIVIDER_OVERHEAD_PX
      : AGENT_STRIP_PROJECT_SLOT_WIDTH_PX
    : 0;
  const effectiveMinVisible =
    minVisible ??
    (compact || showProjectSlot ? AGENT_STRIP_COMPACT_MIN_VISIBLE : AGENT_STRIP_MIN_VISIBLE);
  const safetyMarginPx = compact || showProjectSlot ? AGENT_STRIP_SAFETY_MARGIN_PX : 0;
  const effectiveWidthPx = availableWidthPx ?? measuredWidthPx;
  const visibleCount =
    availableWidthPx === undefined && measuredWidthPx <= 0
      ? Math.min(targets.length, AGENT_STRIP_MAX_VISIBLE)
      : computeAgentStripVisibleCount({
          containerWidthPx: effectiveWidthPx,
          totalTargets: targets.length,
          allButtonWidthPx: showAllButton ? measuredAllWidthPx : 0,
          leadingExtraWidthPx,
          trailingExtraWidthPx,
          iconWidthPx,
          safetyMarginPx,
          minVisible: effectiveMinVisible,
          maxVisible: AGENT_STRIP_MAX_VISIBLE,
        });

  const visibleTargets = targets.slice(0, visibleCount);
  const overflowTargets = targets.slice(visibleCount);

  useEffect(() => {
    if (overflowTargets.length === 0 && popoverOpen) {
      setPopoverOpen(false);
      setPinnedOpen(false);
    }
  }, [overflowTargets.length, popoverOpen]);

  const updatePopoverPosition = useCallback(() => {
    const trigger = moreBtnRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewport = {
      width: Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280,
      height:
        Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 800,
    };
    setPopoverLayout(computeAgentStripPopoverLayout(rect, viewport));
  }, []);

  useWindowReposition(popoverOpen, updatePopoverPosition);

  const closePopover = useCallback(() => {
    clearPendingClose();
    setPopoverOpen(false);
    setPinnedOpen(false);
  }, [clearPendingClose]);

  useDismiss(popoverOpen, closePopover, popoverRef, {
    ignore: (target) => Boolean(moreBtnRef.current?.contains(target)),
  });

  const openPopoverOnHover = useCallback(() => {
    clearPendingClose();
    onPopoverHoverEnter?.();
    if (!popoverOpen) {
      updatePopoverPosition();
    }
    setPopoverOpen(true);
  }, [clearPendingClose, onPopoverHoverEnter, popoverOpen, updatePopoverPosition]);

  const scheduleHoverClose = useCallback(() => {
    if (pinnedOpen) return;
    onPopoverHoverLeave?.();
    clearPendingClose();
    closeTimerRef.current = setTimeout(() => {
      setPopoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearPendingClose, onPopoverHoverLeave, pinnedOpen]);

  const stopIfNeeded = (event: React.MouseEvent | React.KeyboardEvent) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
  };

  const stopActivationKey = (event: React.KeyboardEvent) => {
    if (stopPropagation && (event.key === 'Enter' || event.key === ' ')) {
      event.stopPropagation();
    }
  };

  const getClientTooltip = (target: SkillAgentStripTarget): string => {
    if (target.status === 'partial') {
      return t('skills.strip.groupClientPartialTooltip', {
        name: target.name,
        count: target.partialCountText ?? '',
      });
    }
    if (groupMode) {
      if (target.status === 'installed') {
        return t('skills.strip.groupClientFullTooltip', { name: target.name });
      }
      if (target.status === 'not_installed') {
        return t('skills.strip.groupClientOffTooltip', { name: target.name });
      }
    }
    if (target.status === 'installed') {
      return target.delivery === 'copy'
        ? t('skills.strip.copyInstalledTip' as MessageKey, { name: target.name })
        : t('skills.strip.installedLinkTip', { name: target.name });
    }
    if (target.status === 'via_shared') {
      return t('skills.strip.viaUniversalTip' as MessageKey, { name: target.name });
    }
    return t(STATIC_TOOLTIP_KEY[target.status], { name: target.name });
  };

  const getSharedTooltip = (): string => {
    const displayPath = sharedPath?.trim() || DEFAULT_SHARED_PATH_DISPLAY;
    if (sharedState === 'partial') {
      return t('skills.strip.sharedPartialTooltip', { count: sharedCountText ?? '' });
    }
    if (sharedState === 'on') {
      if (sharedStatus === 'broken') return t('skills.sharedDir.brokenTip', { path: displayPath });
      if (sharedStatus === 'stale') return t('skills.sharedDir.staleTip', { path: displayPath });
      return t('skills.sharedDir.installedTip', { path: displayPath });
    }
    return t('skills.sharedDir.installTip', { path: displayPath });
  };

  const hasScopeMetadata = targets.some(
    (item) =>
      item.detected !== undefined ||
      item.isCustom !== undefined ||
      item.hasPathOverride !== undefined,
  );
  const actionableTargets = hasScopeMetadata
    ? targets.filter(
        (item) =>
          Boolean(item.detected || item.isCustom || item.hasPathOverride) ||
          isStripTargetActive(item.status),
      )
    : targets;
  const allActive =
    actionableTargets.length > 0 &&
    actionableTargets.every((item) => isStripTargetActive(item.status));

  const hoverHandlers = {
    onPointerEnter: openPopoverOnHover,
    onMouseEnter: openPopoverOnHover,
    onPointerLeave: scheduleHoverClose,
    onMouseLeave: scheduleHoverClose,
  };

  const isTargetDisabled = (target: SkillAgentStripTarget) =>
    disabled || Boolean(target.disabled) || !onToggleClient;

  const idealWidthPx = computeAgentStripIdealWidthPx({
    totalTargets: targets.length,
    allButtonWidthPx: showAllButton ? measuredAllWidthPx : 0,
    leadingExtraWidthPx,
    trailingExtraWidthPx,
    iconWidthPx,
    maxVisible: AGENT_STRIP_MAX_VISIBLE,
  });

  if (targets.length === 0 && !showSharedSlot && !showProjectSlot) {
    return null;
  }

  const btnHeightClass = compact ? 'h-[22px]' : 'h-6';
  const iconBtnSizeClass = compact ? 'h-[22px] w-[22px]' : 'h-6 w-6';

  const sharedBtnDisabled = disabled || sharedBusy || !onToggleShared;
  const sharedDotClass =
    sharedState === 'on' && sharedStatus === 'broken'
      ? 'bg-destructive'
      : sharedState === 'on' && sharedStatus === 'stale'
        ? 'bg-amber-500'
        : null;
  const allTooltipKey: MessageKey =
    groupMode && !allActive
      ? 'skills.strip.groupAllTooltip'
      : allActive
        ? 'skills.strip.toggleAllRemoveTip'
        : 'skills.strip.toggleAllTip';

  return (
    <div
      ref={stripRef}
      data-agent-icon-strip="true"
      data-visible-count={visibleTargets.length}
      data-overflow-count={overflowTargets.length}
      style={
        widthMode === 'ideal' && idealWidthPx > 0
          ? { width: `${idealWidthPx}px`, maxWidth: '100%' }
          : undefined
      }
      className={cn(
        'flex min-w-0 flex-nowrap items-center gap-1',
        widthMode === 'fill' ? 'w-full' : 'shrink',
        align === 'end' ? 'justify-end' : 'justify-start',
        className,
      )}
    >
      {showAllButton ? (
        <Tooltip content={t(allTooltipKey)} side="top" sideOffset={6} delay={0}>
          <button
            ref={allBtnRef}
            type="button"
            aria-pressed={allActive}
            disabled={disabled || !onToggleAll}
            data-strip-all="true"
            onClick={(event) => {
              stopIfNeeded(event);
              if (disabled || !onToggleAll) return;
              onToggleAll(allActive);
            }}
            onKeyDown={stopActivationKey}
            className={cn(
              STRIP_BTN_BASE,
              btnHeightClass,
              compact ? 'px-1.5' : 'px-2',
              'text-[0.6875rem] font-medium leading-none',
              allActive
                ? 'border-foreground/25 bg-foreground text-background hover:opacity-90'
                : 'border-border-strong bg-card text-ink-2 hover:bg-surface-hover hover:text-foreground',
              disabled || !onToggleAll ? 'cursor-default opacity-55' : 'cursor-pointer',
            )}
          >
            {t('skills.common.all')}
          </button>
        </Tooltip>
      ) : null}

      {showSharedSlot ? (
        <>
          <Tooltip content={getSharedTooltip()} side="top" sideOffset={6} delay={0}>
            <button
              type="button"
              aria-label={getSharedTooltip()}
              aria-pressed={sharedState === 'partial' ? 'mixed' : sharedState === 'on'}
              disabled={sharedBtnDisabled}
              data-strip-shared="true"
              data-shared-state={sharedState}
              data-shared-status={
                sharedState === 'partial'
                  ? 'partial'
                  : (sharedStatus ?? (sharedState === 'on' ? 'installed' : 'not_installed'))
              }
              onClick={(event) => {
                stopIfNeeded(event);
                if (sharedBtnDisabled) return;
                onToggleShared?.();
              }}
              onKeyDown={stopActivationKey}
              className={cn(
                STRIP_BTN_BASE,
                iconBtnSizeClass,
                'relative',
                SHARED_BTN_STYLE[sharedState],
                sharedBusy && 'animate-pulse',
                sharedBtnDisabled ? 'cursor-default opacity-60' : 'group/strip-btn cursor-pointer',
              )}
            >
              <UniversalDirIcon
                size={15}
                className={cn(
                  'transition-opacity duration-100',
                  sharedState === 'partial' && 'opacity-75 group-hover/strip-btn:opacity-100',
                  sharedState === 'off' && 'opacity-35 group-hover/strip-btn:opacity-90',
                )}
              />
              {sharedDotClass ? (
                <span
                  aria-hidden="true"
                  data-shared-dot={sharedStatus}
                  className={cn(
                    'pointer-events-none absolute -top-0.5 -right-0.5 size-[6px] rounded-full ring-[1.5px] ring-card',
                    sharedDotClass,
                  )}
                />
              ) : null}
            </button>
          </Tooltip>
          {visibleTargets.length > 0 ? (
            <span
              aria-hidden="true"
              data-strip-shared-divider="true"
              className={cn('h-[13px] w-px shrink-0 bg-border', !compact && 'mx-0.5')}
            />
          ) : null}
        </>
      ) : null}

      {visibleTargets.map((target) => {
        const tone = getStripGlyphTone(target.status);
        const dotClass = STRIP_STATUS_VISUAL[target.status].dot ?? null;
        const btnDisabled = isTargetDisabled(target);
        const active = isStripTargetActive(target.status);

        return (
          <Tooltip
            key={target.id}
            content={getClientTooltip(target)}
            side="top"
            sideOffset={6}
            delay={0}
          >
            <button
              type="button"
              aria-label={getClientTooltip(target)}
              aria-pressed={target.status === 'partial' ? 'mixed' : active}
              disabled={btnDisabled}
              data-strip-client-id={target.id}
              data-client-status={target.status}
              onClick={(event) => {
                stopIfNeeded(event);
                if (btnDisabled) return;
                onToggleClient?.(target);
              }}
              onKeyDown={stopActivationKey}
              className={cn(
                STRIP_BTN_BASE,
                iconBtnSizeClass,
                'relative',
                STRIP_STATUS_VISUAL[target.status].btn,
                btnDisabled ? 'cursor-default opacity-60' : 'group/strip-btn cursor-pointer',
              )}
            >
              {renderStripClientGlyph(target, tone, false, !btnDisabled)}
              {dotClass ? (
                <span
                  aria-hidden="true"
                  data-status-dot={target.status}
                  className={cn(
                    'pointer-events-none absolute -top-0.5 -right-0.5 size-[6px] rounded-full ring-[1.5px] ring-card',
                    dotClass,
                  )}
                />
              ) : null}
            </button>
          </Tooltip>
        );
      })}

      {overflowTargets.length > 0 ? (
        <Tooltip
          content={t('skills.strip.moreBtnTip', { count: overflowTargets.length })}
          side="top"
          sideOffset={6}
          delay={0}
          disabled={popoverOpen}
        >
          <button
            ref={moreBtnRef}
            type="button"
            aria-expanded={popoverOpen}
            aria-haspopup="dialog"
            aria-label={t('skills.strip.moreBtnTip', { count: overflowTargets.length })}
            data-strip-more-count={overflowTargets.length}
            {...hoverHandlers}
            onClick={(event) => {
              stopIfNeeded(event);
              if (popoverOpen && pinnedOpen) {
                closePopover();
              } else {
                openPopoverOnHover();
                setPinnedOpen(true);
              }
            }}
            onKeyDown={stopActivationKey}
            className={cn(
              STRIP_BTN_BASE,
              btnHeightClass,
              'px-1.5 font-mono text-[0.6875rem] font-medium tabular-nums cursor-pointer',
              popoverOpen
                ? 'border-foreground/35 bg-surface-hover text-foreground'
                : 'border-border-strong bg-card-subtle text-ink-2 hover:bg-surface-hover hover:text-foreground',
            )}
          >
            +{overflowTargets.length}
          </button>
        </Tooltip>
      ) : null}

      {showProjectSlot ? (
        <AgentStripProjectControl
          projects={projectTargets}
          compact={compact}
          triggerRef={projectBtnRef}
          disabled={disabled}
          stopPropagation={stopPropagation}
          onToggleProject={onToggleProject}
          onPopoverHoverEnter={onPopoverHoverEnter}
          onPopoverHoverLeave={onPopoverHoverLeave}
          onPopoverOpenChange={handleProjectPopoverOpenChange}
        />
      ) : null}

      <AgentStripOverflowPopover
        open={popoverOpen}
        overflowTargets={overflowTargets}
        layout={popoverLayout}
        portalContainer={portalContainer}
        popoverRef={popoverRef}
        disabled={disabled}
        hoverHandlers={hoverHandlers}
        onStopPropagation={stopIfNeeded}
        onToggleClient={onToggleClient}
        onOpenInstallTargets={onOpenInstallTargets}
        onClosePopover={closePopover}
      />
    </div>
  );
}
