import { ArrowUpRight, Check, Minus } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { createPortal } from 'react-dom';
import { ClientIcon, type ClientIconId } from '@/components/client-icon';
import type { SkillAgentStripTarget, SkillClientInstallStatus } from '@/components/skills/types';
import { EASE_OUT } from '@/lib/ease';
import { resolveClientIconId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram } from '@/lib/palette';
import { cn } from '@/lib/utils';

const HOVER_CARD_ENTER = { duration: 0.13, ease: EASE_OUT } as const;
const HOVER_CARD_EXIT = { duration: 0.095, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

export interface AgentStripPopoverLayout {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  transformOrigin: string;
  bridgeRect: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export const STRIP_STATUS_VISUAL: Record<
  SkillClientInstallStatus,
  {
    dot?: string;
    btn: string;
    pill: string;
    label:
      | 'skills.strip.statusInstalled'
      | 'skills.strip.statusViaShared'
      | 'skills.strip.statusStale'
      | 'skills.strip.statusBroken'
      | 'skills.strip.statusNotInstalled';
  }
> = {
  installed: {
    btn: 'border-border-strong bg-card text-foreground hover:bg-surface-hover',
    pill: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    label: 'skills.strip.statusInstalled',
  },
  via_shared: {
    dot: 'bg-emerald-500',
    btn: 'border-dashed border-emerald-500/60 bg-emerald-500/[0.08] text-foreground hover:bg-emerald-500/[0.15] dark:border-emerald-400/55 dark:bg-emerald-500/[0.12] dark:hover:bg-emerald-500/[0.20]',
    pill: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    label: 'skills.strip.statusViaShared',
  },
  stale: {
    dot: 'bg-amber-500',
    btn: 'border-amber-500/45 bg-amber-500/[0.07] text-foreground hover:bg-amber-500/[0.14]',
    pill: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
    label: 'skills.strip.statusStale',
  },
  broken: {
    dot: 'bg-destructive',
    btn: 'border-destructive/45 bg-destructive/[0.07] text-foreground hover:bg-destructive/[0.14]',
    pill: 'bg-destructive/12 text-destructive',
    label: 'skills.strip.statusBroken',
  },
  partial: {
    btn: 'border-[1.5px] border-dashed border-ink-3/60 bg-card-subtle/50 text-ink-2 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
    pill: 'bg-secondary text-ink-2 tabular-nums',
    label: 'skills.strip.statusNotInstalled',
  },
  not_installed: {
    btn: 'border-border/80 bg-transparent text-ink-3 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
    pill: 'bg-secondary text-ink-3',
    label: 'skills.strip.statusNotInstalled',
  },
};

export function isStripTargetActive(status: SkillClientInstallStatus): boolean {
  return status === 'installed' || status === 'via_shared';
}

export function getStripGlyphTone(status: SkillClientInstallStatus): 'full' | 'partial' | 'muted' {
  if (status === 'not_installed') return 'muted';
  if (status === 'partial') return 'partial';
  return 'full';
}

function resolveTargetIconId(target: SkillAgentStripTarget): ClientIconId | null {
  return target.iconId ?? resolveClientIconId(target.clientKind ?? target.id, target.name);
}

/** Renders a client icon or fallback monogram at full, partial, or muted opacity */
export function renderStripClientGlyph(
  target: SkillAgentStripTarget,
  tone: 'full' | 'partial' | 'muted',
  compact = false,
  interactive = false,
) {
  const iconId = resolveTargetIconId(target);
  const sizeClass = compact ? 'size-3.5' : 'size-[15px]';
  if (iconId) {
    return (
      <span
        className={cn(
          'inline-flex items-center justify-center',
          tone === 'muted' &&
            (interactive
              ? 'opacity-30 grayscale transition-[opacity,filter] duration-100 group-hover/strip-btn:opacity-90 group-hover/strip-btn:grayscale-0'
              : 'opacity-30 grayscale'),
          tone === 'partial' &&
            (interactive
              ? 'opacity-55 transition-opacity duration-100 group-hover/strip-btn:opacity-95'
              : 'opacity-55'),
        )}
      >
        <ClientIcon id={iconId} className={sizeClass} />
      </span>
    );
  }
  return (
    <span
      className={cn(
        'inline-flex items-center justify-center font-semibold leading-none tracking-tight text-ink-2 select-none',
        compact ? 'text-[0.5625rem]' : 'text-[0.625rem]',
        tone === 'muted' &&
          (interactive
            ? 'opacity-35 transition-opacity duration-100 group-hover/strip-btn:opacity-100'
            : 'opacity-35'),
        tone === 'partial' &&
          (interactive
            ? 'opacity-55 transition-opacity duration-100 group-hover/strip-btn:opacity-95'
            : 'opacity-55'),
      )}
    >
      {buildNodeMonogram(target.name)}
    </span>
  );
}

interface AgentStripOverflowPopoverProps {
  open: boolean;
  overflowTargets: readonly SkillAgentStripTarget[];
  layout: AgentStripPopoverLayout;
  portalContainer: HTMLElement | null;
  popoverRef: React.RefObject<HTMLDivElement | null>;
  disabled: boolean;
  hoverHandlers: {
    onPointerEnter: () => void;
    onMouseEnter: () => void;
    onPointerLeave: () => void;
    onMouseLeave: () => void;
  };
  onStopPropagation: (event: React.MouseEvent | React.KeyboardEvent) => void;
  onToggleClient?: (target: SkillAgentStripTarget) => void;
  onOpenInstallTargets?: () => void;
  onClosePopover: () => void;
}

/** Floating portal popover listing overflow client targets with direct 1-click toggle */
export function AgentStripOverflowPopover({
  open,
  overflowTargets,
  layout,
  portalContainer,
  popoverRef,
  disabled,
  hoverHandlers,
  onStopPropagation,
  onToggleClient,
  onOpenInstallTargets,
  onClosePopover,
}: AgentStripOverflowPopoverProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  if (typeof document === 'undefined') {
    return null;
  }

  const mountHost = portalContainer ?? document.body;
  const isVisible = open && overflowTargets.length > 0;

  return createPortal(
    <>
      {isVisible ? (
        <div
          aria-hidden="true"
          data-strip-hover-bridge="true"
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
      <AnimatePresence>
        {isVisible ? (
          <motion.div
            key="agent-strip-overflow-popover"
            ref={popoverRef}
            role="dialog"
            aria-label={t('skills.strip.moreTitle', { count: overflowTargets.length })}
            data-strip-overflow-popover="true"
            initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            animate={{
              opacity: 1,
              scale: 1,
              transition: reduce ? ZERO_TRANSITION : HOVER_CARD_ENTER,
            }}
            exit={
              reduce
                ? { opacity: 0, transition: ZERO_TRANSITION }
                : { opacity: 0, scale: 0.97, transition: HOVER_CARD_EXIT }
            }
            onClick={onStopPropagation}
            onKeyDown={onStopPropagation}
            {...hoverHandlers}
            style={{
              position: 'fixed',
              left: layout.left,
              top: layout.top,
              width: layout.width,
              maxHeight: layout.maxHeight,
              transformOrigin: layout.transformOrigin,
              zIndex: 50,
            }}
            className="flex flex-col overflow-hidden rounded-[10px] border border-border-strong/90 bg-popover text-popover-foreground shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
              <span className="text-[0.71875rem] font-semibold text-foreground">
                {t('skills.strip.moreTitle', { count: overflowTargets.length })}
              </span>
              <span className="text-[0.65625rem] text-ink-3">{t('skills.strip.moreHint')}</span>
            </div>

            <div className="flex-1 overflow-y-auto p-1">
              {overflowTargets.map((target) => {
                const targetDisabled = disabled || Boolean(target.disabled) || !onToggleClient;
                const tone = getStripGlyphTone(target.status);
                const active = isStripTargetActive(target.status);
                const isPartial = target.status === 'partial';
                const statusLabel =
                  isPartial && target.partialCountText
                    ? target.partialCountText
                    : t(STRIP_STATUS_VISUAL[target.status].label);
                return (
                  <button
                    key={target.id}
                    type="button"
                    disabled={targetDisabled}
                    data-overflow-client-id={target.id}
                    data-overflow-client-status={target.status}
                    onClick={(event) => {
                      onStopPropagation(event);
                      if (targetDisabled) return;
                      onToggleClient?.(target);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                      targetDisabled
                        ? 'cursor-default opacity-60'
                        : 'cursor-pointer hover:bg-surface-hover',
                    )}
                  >
                    <span
                      className={cn(
                        'relative inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] border',
                        isPartial
                          ? 'border-dashed border-ink-3/60 bg-card-subtle/50'
                          : 'border-border/80 bg-card',
                      )}
                    >
                      {renderStripClientGlyph(target, tone, true)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium text-foreground">
                      {target.name}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-[5px] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none',
                        STRIP_STATUS_VISUAL[target.status].pill,
                      )}
                    >
                      {statusLabel}
                    </span>
                    <span className="inline-flex size-4 shrink-0 items-center justify-center text-ink-3">
                      {active ? (
                        <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Minus className={cn('size-3', isPartial ? 'text-ink-2' : 'opacity-45')} />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {onOpenInstallTargets ? (
              <div className="border-t border-border px-2 py-1.5">
                <button
                  type="button"
                  data-strip-install-targets="true"
                  onClick={(event) => {
                    onStopPropagation(event);
                    onClosePopover();
                    onOpenInstallTargets();
                  }}
                  className="flex w-full items-center justify-between rounded-[6px] px-2 py-1 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                >
                  <span>{t('skills.detail.tabTargets')}</span>
                  <ArrowUpRight className="size-3.5 shrink-0" />
                </button>
              </div>
            ) : null}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </>,
    mountHost,
  );
}
