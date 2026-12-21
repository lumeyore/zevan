import { CaretRight, Info, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type RefObject, useRef, useState } from 'react';
import { ProjectTagChips, type ProjectTagMetaMap } from '@/components/project-tag-chips';
import { getPopoverMotionProps } from '@/components/ui/overlays';
import type { UpstreamSummary } from '@/lib/api';
import { formatTokensK, formatTokensTooltip, SERVICE_TOKEN_WARN_THRESHOLD } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { resolveUpstreamBoundProjects } from '@/lib/project-scope';
import { getHealthDotClass, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export type OverviewProjectMetaMap = ProjectTagMetaMap;

export interface OverviewContextUsagePopoverProps {
  globalEnabledTokens: number;
  projectEnabledTokens: number;
  enabledGlobalCount: number;
  enabledProjectCount: number;
  enabledGlobalRanked: UpstreamSummary[];
  enabledProjectRanked: UpstreamSummary[];
  unboundCount: number;
  zeroTokenUpstreams: UpstreamSummary[];
  maxGlobalTokens: number;
  maxProjectTokens: number;
  projectMetaMap: OverviewProjectMetaMap;
  onDemandToolDiscovery?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  externalTriggerRef?: RefObject<HTMLElement | null>;
  formatUnboundCount: (count: number) => string;
  onOpenUpstream: (scope: string, name: string) => void;
}

/** Render the overview context usage summary trigger and Global / Project breakdown popover */
export function OverviewContextUsagePopover({
  globalEnabledTokens,
  projectEnabledTokens,
  enabledGlobalCount,
  enabledProjectCount,
  enabledGlobalRanked,
  enabledProjectRanked,
  unboundCount,
  zeroTokenUpstreams,
  maxGlobalTokens,
  maxProjectTokens,
  projectMetaMap,
  onDemandToolDiscovery = false,
  open: controlledOpen,
  onOpenChange,
  externalTriggerRef,
  formatUnboundCount,
  onOpenUpstream,
}: OverviewContextUsagePopoverProps) {
  const reduce = useReducedMotion();
  const { t } = useI18n();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(open) : next;
    if (controlledOpen === undefined) setInternalOpen(resolved);
    onOpenChange?.(resolved);
  };
  const [showZeroTokenRows, setShowZeroTokenRows] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  // Coordinate outside presses and Escape through the shared overlay layer stack
  useDismiss(open, () => setOpen(false), popoverRef, {
    ignore: (target) => Boolean(externalTriggerRef?.current?.contains(target)),
  });

  const summaryTooltip =
    projectEnabledTokens > 0
      ? t('overview.page.tokenSummaryWithProjects', {
          global: formatTokensK(globalEnabledTokens),
          project: formatTokensK(projectEnabledTokens),
        })
      : t('overview.page.tokenSummaryGlobalOnly', { global: formatTokensK(globalEnabledTokens) });

  const renderTokenRow = (u: UpstreamSummary, maxTokens: number, isTier0: boolean) => {
    const tk = u.estimatedTokens ?? 0;
    const pct = Math.min(100, Math.round((tk / maxTokens) * 100));
    const isHigh = isTier0 && tk >= SERVICE_TOKEN_WARN_THRESHOLD;
    const health = resolveUpstreamHealth(u);
    const boundPids = isTier0 ? [] : resolveUpstreamBoundProjects(u);
    return (
      <button
        key={`${isTier0 ? 'global' : 'project'}/${u.name}`}
        type="button"
        onClick={() => {
          setOpen(false);
          onOpenUpstream(u.scope || 'global', u.name);
        }}
        className="group flex w-full flex-col gap-1 rounded-[6px] px-1 py-0.5 text-left transition-colors hover:bg-surface-hover/70 cursor-pointer"
      >
        <div className="flex items-center justify-between gap-2 text-[0.75rem]">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className={cn('size-[6px] shrink-0 rounded-full', getHealthDotClass(health))} />
            <span
              className={cn(
                'truncate',
                isTier0
                  ? 'font-medium text-foreground'
                  : 'font-normal text-ink-2 group-hover:text-foreground',
              )}
            >
              {u.title || u.name}
            </span>
          </span>
          <span
            title={formatTokensTooltip(tk)}
            className={cn(
              'shrink-0 font-mono text-[0.71875rem] tabular-nums',
              isHigh
                ? 'font-medium text-amber-700 dark:text-amber-300'
                : isTier0
                  ? 'text-ink-2'
                  : 'text-ink-3',
            )}
          >
            {formatTokensK(tk)}
          </span>
        </div>
        {boundPids.length > 0 && (
          <ProjectTagChips
            projectIds={boundPids}
            projectMetaMap={projectMetaMap}
            className="mt-0"
          />
        )}
        <div className="h-[3px] w-full overflow-hidden rounded-[3px] bg-secondary">
          <div
            className={cn(
              'h-full rounded-[3px]',
              isHigh ? 'bg-amber-500/85' : isTier0 ? 'bg-foreground' : 'bg-ink-3/40',
            )}
            style={{ width: `${Math.max(4, pct)}%` }}
          />
        </div>
      </button>
    );
  };

  return (
    <div ref={popoverRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title={summaryTooltip}
        className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-border bg-card px-2 text-[0.6875rem] font-medium whitespace-nowrap text-foreground transition-colors hover:bg-surface-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none"
      >
        <span className="font-mono tabular-nums">{formatTokensK(globalEnabledTokens)}</span>
        <Info className="size-3 shrink-0 text-ink-3" />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            key="overview-token-popover"
            role="dialog"
            aria-label={t('overview.page.contextPopoverTitle')}
            {...getPopoverMotionProps(reduce)}
            className="absolute left-0 top-[calc(100%+6px)] z-40 w-[min(92vw,336px)] origin-top-left rounded-[10px] border border-border-strong bg-popover p-3.5 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)]"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="text-[0.78125rem] font-semibold text-foreground">
                {t('overview.page.contextPopoverTitle')}
              </span>
              <button
                type="button"
                aria-label={t('overview.page.contextPopoverCloseAria')}
                onClick={() => setOpen(false)}
                className="relative inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1.5"
              >
                <X className="size-3" />
              </button>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
                <span className="font-medium tabular-nums text-ink-2">
                  {`${t('overview.tokens.tier0Global')} (${enabledGlobalCount})`}
                </span>
                <span
                  title={formatTokensTooltip(
                    globalEnabledTokens,
                    t('overview.page.globalResidentTooltipPrefix'),
                  )}
                  className="shrink-0 font-mono font-semibold tabular-nums text-foreground"
                >
                  {formatTokensK(globalEnabledTokens)}
                </span>
              </div>

              {enabledGlobalRanked.length === 0 ? (
                <div className="py-2 text-center text-[0.71875rem] text-ink-3">
                  {t('overview.page.noTokenUsage')}
                </div>
              ) : (
                <div className="max-h-[208px] space-y-1.5 overflow-y-auto pr-0.5">
                  {enabledGlobalRanked.map((u) => renderTokenRow(u, maxGlobalTokens, true))}
                </div>
              )}
            </div>

            {enabledProjectRanked.length > 0 && (
              <div className="mt-2.5 border-t border-border pt-2.5">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
                  <span className="font-medium tabular-nums text-ink-3">
                    {`${t('overview.tokens.tier1Project')} (${enabledProjectCount})`}
                  </span>
                  <span
                    title={formatTokensTooltip(
                      projectEnabledTokens,
                      t('overview.page.projectOnDemandTooltipPrefix'),
                    )}
                    className="shrink-0 font-mono font-medium tabular-nums text-ink-2"
                  >
                    {formatTokensK(projectEnabledTokens)}
                  </span>
                </div>
                <div className="max-h-[136px] space-y-1.5 overflow-y-auto pr-0.5">
                  {enabledProjectRanked.map((u) => renderTokenRow(u, maxProjectTokens, false))}
                </div>
              </div>
            )}

            {unboundCount > 0 && (
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border pt-2 text-[0.6875rem] text-ink-3">
                <span>{t('overview.tokens.unboundExcluded')}</span>
                <span className="shrink-0 rounded-[5px] border border-dashed border-border-strong bg-card-subtle/60 px-1.5 py-[1px] text-[0.65625rem] tabular-nums">
                  {formatUnboundCount(unboundCount)}
                </span>
              </div>
            )}

            {zeroTokenUpstreams.length > 0 && (
              <div className="mt-2.5 border-t border-border pt-2">
                <button
                  type="button"
                  onClick={() => setShowZeroTokenRows((v) => !v)}
                  className="inline-flex items-center gap-1 px-1 text-[0.6875rem] text-ink-3 transition-colors hover:text-foreground cursor-pointer"
                >
                  <CaretRight
                    weight="bold"
                    className={cn(
                      'size-2.5 transition-transform',
                      showZeroTokenRows && 'rotate-90',
                    )}
                  />
                  <span>
                    {showZeroTokenRows
                      ? t('overview.page.zeroTokensCollapse', { count: zeroTokenUpstreams.length })
                      : t('overview.page.zeroTokensExpand', { count: zeroTokenUpstreams.length })}
                  </span>
                </button>
                {showZeroTokenRows && (
                  <div className="mt-1 max-h-[120px] space-y-1 overflow-y-auto pl-2">
                    {zeroTokenUpstreams.map((u) => {
                      const health = resolveUpstreamHealth(u);
                      return (
                        <button
                          key={`zero-${u.name}`}
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenUpstream(u.scope || 'global', u.name);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-[5px] px-1.5 py-1 text-left text-[0.71875rem] text-ink-3 transition-colors hover:bg-surface-hover/70 hover:text-foreground cursor-pointer"
                        >
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span
                              className={cn(
                                'size-[6px] shrink-0 rounded-full',
                                getHealthDotClass(health),
                              )}
                            />
                            <span className="truncate">{u.title || u.name}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[0.6875rem]">
                            {health === 'unprobed'
                              ? t('status.unprobed')
                              : health === 'offline'
                                ? t('status.offline')
                                : '~0k'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {onDemandToolDiscovery && (
              <p className="mt-2.5 border-t border-border pt-2 text-[0.6875rem] leading-relaxed text-ink-3">
                {t('contextTokens.onDemandHint')}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
