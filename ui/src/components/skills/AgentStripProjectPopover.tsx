import { Check, FolderSimple, Minus } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Tooltip } from '@/components/motion/tooltip';
import { DialogPortalContainerContext } from '@/components/ui/overlays';
import { EASE_OUT } from '@/lib/ease';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import { cn } from '@/lib/utils';
import { type AgentStripPopoverLayout, STRIP_STATUS_VISUAL } from './AgentStripOverflowPopover';
import type { SkillStripProjectTarget } from './types';

const PROJECT_POPOVER_WIDTH_PX = 248;
const PROJECT_POPOVER_GAP_PX = 6;
const PROJECT_POPOVER_MAX_HEIGHT_PX = 264;
const VIEWPORT_PADDING_PX = 8;
const HOVER_CLOSE_DELAY_MS = 150;
const HOVER_CARD_ENTER = { duration: 0.13, ease: EASE_OUT } as const;
const HOVER_CARD_EXIT = { duration: 0.095, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

function computeProjectPopoverLayout(
  triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  viewport: { width: number; height: number },
): AgentStripPopoverLayout {
  const width = Math.min(
    PROJECT_POPOVER_WIDTH_PX,
    Math.max(180, viewport.width - VIEWPORT_PADDING_PX * 2),
  );
  const rawLeft = triggerRect.right - width;
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewport.width - width - VIEWPORT_PADDING_PX);
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rawLeft, maxLeft));

  const spaceBelow =
    viewport.height - triggerRect.bottom - PROJECT_POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
  const spaceAbove = triggerRect.top - PROJECT_POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
  const openAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
  const avail = openAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(120, Math.min(PROJECT_POPOVER_MAX_HEIGHT_PX, avail));
  const top = openAbove
    ? Math.max(VIEWPORT_PADDING_PX, triggerRect.top - PROJECT_POPOVER_GAP_PX - maxHeight)
    : Math.min(
        Math.max(VIEWPORT_PADDING_PX, triggerRect.bottom + PROJECT_POPOVER_GAP_PX),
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
      top: openAbove ? triggerRect.top - PROJECT_POPOVER_GAP_PX - 2 : triggerRect.bottom - 2,
      width: Math.max(width, triggerRect.width),
      height: PROJECT_POPOVER_GAP_PX + 6,
    },
  };
}

export interface AgentStripProjectControlProps {
  projects: readonly SkillStripProjectTarget[];
  compact?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  disabled?: boolean;
  stopPropagation?: boolean;
  onToggleProject?: (project: SkillStripProjectTarget) => void;
  onPopoverHoverEnter?: () => void;
  onPopoverHoverLeave?: () => void;
  onPopoverOpenChange?: (open: boolean, pinned?: boolean) => void;
}

/** Compact project trigger and floating popover inside AgentIconStrip for 1-click project toggles */
export function AgentStripProjectControl({
  projects,
  compact = false,
  triggerRef: externalTriggerRef,
  disabled = false,
  stopPropagation = true,
  onToggleProject,
  onPopoverHoverEnter,
  onPopoverHoverLeave,
  onPopoverOpenChange,
}: AgentStripProjectControlProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalContainer = useContext(DialogPortalContainerContext);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerNode = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (externalTriggerRef) {
        (externalTriggerRef as React.MutableRefObject<HTMLButtonElement | null>).current = node;
      }
    },
    [externalTriggerRef],
  );
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [layout, setLayout] = useState<AgentStripPopoverLayout | null>(null);

  const clearPendingClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingClose(), [clearPendingClose]);

  const onPopoverOpenChangeRef = useRef(onPopoverOpenChange);
  onPopoverOpenChangeRef.current = onPopoverOpenChange;

  useEffect(() => {
    onPopoverOpenChangeRef.current?.(open, open && pinnedOpen);
  }, [open, pinnedOpen]);

  useEffect(() => {
    return () => {
      onPopoverOpenChangeRef.current?.(false, false);
    };
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewport = {
      width: Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280,
      height:
        Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 800,
    };
    setLayout(computeProjectPopoverLayout(rect, viewport));
  }, []);

  useWindowReposition(open, updatePosition);

  const closePopover = useCallback(() => {
    clearPendingClose();
    setOpen(false);
    setPinnedOpen(false);
  }, [clearPendingClose]);

  useDismiss(open, closePopover, popoverRef, {
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  const handleEnter = useCallback(() => {
    clearPendingClose();
    onPopoverHoverEnter?.();
    if (!open) updatePosition();
    setOpen(true);
  }, [clearPendingClose, onPopoverHoverEnter, open, updatePosition]);

  const handleLeave = useCallback(() => {
    if (pinnedOpen) return;
    onPopoverHoverLeave?.();
    clearPendingClose();
    closeTimerRef.current = setTimeout(() => {
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearPendingClose, onPopoverHoverLeave, pinnedOpen]);

  const stopIfNeeded = (event: React.MouseEvent | React.KeyboardEvent) => {
    if (stopPropagation) event.stopPropagation();
  };

  const activeCount = projects.filter(
    (item) =>
      item.status === 'installed' ||
      item.status === 'partial' ||
      item.status === 'stale' ||
      item.status === 'broken',
  ).length;

  const hoverHandlers = {
    onPointerEnter: handleEnter,
    onMouseEnter: handleEnter,
    onPointerLeave: handleLeave,
    onMouseLeave: handleLeave,
  };

  const mountHost = portalContainer ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <>
      <span
        aria-hidden="true"
        data-strip-project-divider="true"
        className={cn('h-[13px] w-px shrink-0 bg-border', !compact && 'mx-0.5')}
      />
      <Tooltip
        content={t('skills.strip.projectsTriggerTip')}
        side="top"
        sideOffset={6}
        delay={0}
        disabled={open}
      >
        <button
          ref={setTriggerNode}
          type="button"
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={t('skills.strip.projectsTriggerTip')}
          data-strip-projects-trigger="true"
          data-strip-projects-active-count={activeCount}
          {...hoverHandlers}
          onClick={(event) => {
            stopIfNeeded(event);
            if (open && pinnedOpen) {
              closePopover();
            } else {
              handleEnter();
              setPinnedOpen(true);
            }
          }}
          onKeyDown={(event) => {
            if (stopPropagation && (event.key === 'Enter' || event.key === ' ')) {
              event.stopPropagation();
            }
          }}
          className={cn(
            'inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[6px] border px-1.5 text-[0.6875rem] font-medium leading-none transition-colors select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
            compact ? 'h-[22px]' : 'h-6',
            open
              ? 'border-foreground/35 bg-surface-hover text-foreground'
              : activeCount > 0
                ? 'border-border-strong bg-card text-foreground hover:bg-surface-hover'
                : 'border-border-strong bg-card-subtle text-ink-2 hover:bg-surface-hover hover:text-foreground',
          )}
        >
          <FolderSimple aria-hidden="true" className="size-3 shrink-0" />
          <span>{t('skills.strip.projectsTrigger')}</span>
          {activeCount > 0 ? (
            <span
              data-strip-projects-count="true"
              className="tabular-nums text-[0.65625rem] text-ink-3"
            >
              {activeCount}
            </span>
          ) : null}
        </button>
      </Tooltip>

      {mountHost
        ? createPortal(
            <>
              {open && layout ? (
                <div
                  aria-hidden="true"
                  data-strip-project-hover-bridge="true"
                  {...hoverHandlers}
                  style={{
                    position: 'fixed',
                    left: layout.bridgeRect.left,
                    top: layout.bridgeRect.top,
                    width: layout.bridgeRect.width,
                    height: layout.bridgeRect.height,
                    zIndex: 49,
                  }}
                />
              ) : null}
              <AnimatePresence
                onExitComplete={() => {
                  if (!openRef.current) setLayout(null);
                }}
              >
                {open ? (
                  <motion.div
                    key="agent-strip-project-popover"
                    ref={popoverRef}
                    role="dialog"
                    aria-label={t('skills.strip.projectsTitle', { count: projects.length })}
                    data-strip-project-popover="true"
                    initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
                    animate={
                      layout
                        ? {
                            opacity: 1,
                            scale: 1,
                            transition: reduce ? ZERO_TRANSITION : HOVER_CARD_ENTER,
                          }
                        : reduce
                          ? { opacity: 0 }
                          : { opacity: 0, scale: 0.97 }
                    }
                    exit={
                      reduce
                        ? { opacity: 0, transition: ZERO_TRANSITION }
                        : { opacity: 0, scale: 0.97, transition: HOVER_CARD_EXIT }
                    }
                    onClick={stopIfNeeded}
                    onKeyDown={stopIfNeeded}
                    {...hoverHandlers}
                    style={{
                      position: 'fixed',
                      left: layout ? layout.left : 0,
                      top: layout ? layout.top : 0,
                      width: layout ? layout.width : PROJECT_POPOVER_WIDTH_PX,
                      maxHeight: layout ? layout.maxHeight : PROJECT_POPOVER_MAX_HEIGHT_PX,
                      visibility: layout ? 'visible' : 'hidden',
                      transformOrigin: layout?.transformOrigin ?? 'top right',
                      zIndex: 50,
                    }}
                    className="flex flex-col overflow-hidden rounded-[10px] border border-border-strong/90 bg-popover text-popover-foreground shadow-xl"
                  >
                    <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
                      <span className="text-[0.71875rem] font-semibold text-foreground">
                        {t('skills.strip.projectsTitle', { count: projects.length })}
                      </span>
                      <span className="text-[0.65625rem] text-ink-3">
                        {t('skills.strip.projectsHint')}
                      </span>
                    </div>

                    <div className="flex-1 overflow-y-auto p-1">
                      {projects.length === 0 ? (
                        <div
                          data-strip-projects-empty="true"
                          className="px-2.5 py-4 text-center text-[0.71875rem] text-ink-3"
                        >
                          {t('skills.strip.projectsEmpty')}
                        </div>
                      ) : (
                        projects.map((project) => {
                          const rowDisabled =
                            disabled || Boolean(project.disabled) || !onToggleProject;
                          const isActive =
                            project.status === 'installed' ||
                            project.status === 'stale' ||
                            project.status === 'broken';
                          const isPartial = project.status === 'partial';
                          const dotColor = resolveProjectColorHex(project.color);
                          const statusLabel =
                            isPartial && project.partialCountText
                              ? project.partialCountText
                              : t(STRIP_STATUS_VISUAL[project.status].label);

                          return (
                            <button
                              key={project.id}
                              type="button"
                              disabled={rowDisabled}
                              data-strip-project-id={project.id}
                              data-strip-project-status={project.status}
                              onClick={(event) => {
                                stopIfNeeded(event);
                                if (rowDisabled) return;
                                onToggleProject?.(project);
                              }}
                              className={cn(
                                'flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                                rowDisabled
                                  ? 'cursor-default opacity-60'
                                  : 'cursor-pointer hover:bg-surface-hover',
                              )}
                            >
                              <span
                                aria-hidden="true"
                                className="size-[6px] shrink-0 rounded-full"
                                style={{ backgroundColor: dotColor }}
                              />
                              <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium text-foreground">
                                {project.name}
                              </span>
                              <span
                                className={cn(
                                  'shrink-0 rounded-[5px] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none',
                                  STRIP_STATUS_VISUAL[project.status].pill,
                                )}
                              >
                                {statusLabel}
                              </span>
                              <span className="inline-flex size-4 shrink-0 items-center justify-center text-ink-3">
                                {isActive ? (
                                  <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
                                ) : (
                                  <Minus
                                    className={cn(
                                      'size-3',
                                      isPartial ? 'text-ink-2' : 'opacity-45',
                                    )}
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </>,
            mountHost,
          )
        : null}
    </>
  );
}
