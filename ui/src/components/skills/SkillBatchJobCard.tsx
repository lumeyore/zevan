import {
  CaretDown,
  CaretUp,
  CheckCircle,
  CircleNotch,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EASE_OUT } from '@/lib/ease';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import {
  type SkillBatchJob,
  type SkillBatchJobKind,
  useOptionalSkillBatchJobs,
} from '@/lib/skill-batch-jobs';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';

const BATCH_CARD_OFFSET_VAR = '--zv-batch-card-offset';
export const BATCH_AUTO_DISMISS_INITIAL_MS = 2500;
export const BATCH_AUTO_DISMISS_RESUME_MS = 1500;

const DONE_VERB_KEYS: Record<SkillBatchJobKind, MessageKey> = {
  adopt: 'skills.batch.doneVerbAdopt',
  migrate: 'skills.batch.doneVerbMigrate',
  remove: 'skills.batch.doneVerbRemove',
  enable: 'skills.batch.doneVerbEnable',
  disable: 'skills.batch.doneVerbDisable',
  update: 'skills.batch.doneVerbUpdate',
  install: 'skills.batch.doneVerbInstall',
  uninstall: 'skills.batch.doneVerbUninstall',
  delete: 'skills.batch.doneVerbDelete',
};

const GROUP_BADGE_KEYS: Record<SkillBatchJobKind, MessageKey> = {
  adopt: 'skills.batch.groupBadgeAdopt',
  migrate: 'skills.batch.groupBadgeMigrate',
  remove: 'skills.batch.groupBadgeDisable',
  enable: 'skills.batch.groupBadgeEnable',
  disable: 'skills.batch.groupBadgeDisable',
  update: 'skills.batch.groupBadgeUpdate',
  install: 'skills.batch.groupBadgeEnable',
  uninstall: 'skills.batch.groupBadgeDisable',
  delete: 'skills.batch.groupBadgeDelete',
};

/** Formats concise inline micro-badge copy for section headers during queued/running batch jobs */
export function formatGroupBatchBadge(
  job: Pick<SkillBatchJob, 'kind' | 'status' | 'done' | 'total'>,
  t: TranslateFn,
): string {
  if (job.status === 'queued') {
    return t('skills.batch.groupBadgeQueued');
  }
  return t(GROUP_BADGE_KEYS[job.kind], { done: job.done, total: job.total });
}

/** Bottom-center minimalist floating progress card for App-level background skill batch jobs */
export function SkillBatchJobCard() {
  const ctx = useOptionalSkillBatchJobs();
  const { t } = useI18n();
  const reduceMotion = useReducedMotion() ?? false;
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const pausedJobIdRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const visibleJob = ctx?.visibleJob ?? null;
  const queuedCount = ctx?.queuedCount ?? 0;
  const dismissJob = ctx?.dismissJob;
  const visibleJobId = visibleJob?.id ?? null;
  const visibleJobStatus = visibleJob?.status ?? null;
  const visibleJobFailed = visibleJob?.failed ?? 0;

  // Reset transient hover/details state once the floating card clears
  useEffect(() => {
    if (!visibleJobId) {
      setExpanded(false);
      setHovered(false);
      pausedJobIdRef.current = null;
    }
  }, [visibleJobId]);

  const canAutoDismiss =
    Boolean(dismissJob && visibleJobId) &&
    visibleJobStatus === 'done' &&
    visibleJobFailed === 0 &&
    queuedCount === 0;

  // Auto-dismiss cleanly completed jobs while pausing on hover or expanded details
  useEffect(() => {
    if (!canAutoDismiss || !visibleJobId || !dismissJob) return;
    if (hovered || expanded) {
      pausedJobIdRef.current = visibleJobId;
      return;
    }
    const delayMs =
      pausedJobIdRef.current === visibleJobId
        ? BATCH_AUTO_DISMISS_RESUME_MS
        : BATCH_AUTO_DISMISS_INITIAL_MS;
    const timer = window.setTimeout(() => {
      setExpanded(false);
      setHovered(false);
      pausedJobIdRef.current = null;
      dismissJob(visibleJobId);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [canAutoDismiss, dismissJob, expanded, hovered, visibleJobId]);

  // Coordinate bottom offset CSS variable so ToastHost never overlaps this card
  useLayoutEffect(() => {
    const rootStyle = document.documentElement.style;
    const node = cardRef.current;
    if (!visibleJob || !node) {
      rootStyle.removeProperty(BATCH_CARD_OFFSET_VAR);
      return;
    }
    const syncOffset = () => {
      const rect = node.getBoundingClientRect?.();
      const height = rect && rect.height > 0 ? Math.ceil(rect.height) : 88;
      rootStyle.setProperty(BATCH_CARD_OFFSET_VAR, `${height + 10}px`);
    };
    syncOffset();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncOffset);
      ro.observe(node);
    }
    return () => {
      ro?.disconnect();
      rootStyle.removeProperty(BATCH_CARD_OFFSET_VAR);
    };
  }, [visibleJob]);

  if (!ctx) return null;

  const isRunning = visibleJob
    ? visibleJob.status === 'running' || visibleJob.status === 'queued'
    : false;
  const hasIssues = visibleJob
    ? visibleJob.status === 'cancelled' || visibleJob.skipped > 0 || visibleJob.failed > 0
    : false;
  const percent =
    visibleJob && visibleJob.total > 0
      ? Math.min(100, Math.round((visibleJob.done / visibleJob.total) * 100))
      : 0;

  let headerText = '';
  if (visibleJob) {
    if (visibleJob.status === 'running') {
      headerText = t('skills.batch.runningProgress', {
        title: visibleJob.title,
        done: visibleJob.done,
        total: visibleJob.total,
      });
    } else if (visibleJob.status === 'queued') {
      headerText = t('skills.batch.queuedProgress', {
        title: visibleJob.title,
        total: visibleJob.total,
      });
    } else if (visibleJob.status === 'cancelled') {
      headerText = t('skills.batch.cancelledSummary', {
        succeeded: visibleJob.succeeded,
        total: visibleJob.total,
      });
    } else {
      const verb = t(DONE_VERB_KEYS[visibleJob.kind]);
      const parts = [t('skills.batch.doneTitleBase', { verb, succeeded: visibleJob.succeeded })];
      if (visibleJob.skipped > 0) {
        parts.push(t('skills.batch.doneSkippedPart', { count: visibleJob.skipped }));
      }
      if (visibleJob.failed > 0) {
        parts.push(t('skills.batch.doneFailedPart', { count: visibleJob.failed }));
      }
      headerText = parts.join('');
    }
  }

  const barToneCls = isRunning ? 'bg-foreground' : hasIssues ? 'bg-amber-500' : 'bg-emerald-500';

  const statusLabelForLog = (entryStatus: 'ok' | 'skipped' | 'failed'): string => {
    if (entryStatus === 'ok') {
      return t(
        visibleJob?.kind === 'adopt' ? 'skills.batch.statusAdopted' : 'skills.batch.statusOk',
      );
    }
    return t(
      entryStatus === 'skipped' ? 'skills.batch.statusSkipped' : 'skills.batch.statusFailed',
    );
  };

  return (
    <div className="pointer-events-none fixed bottom-5 left-1/2 z-[195] -translate-x-1/2">
      <AnimatePresence>
        {visibleJob ? (
          <motion.section
            key="skill-batch-job-card"
            ref={cardRef}
            aria-live="polite"
            data-skill-batch-card="true"
            data-batch-job-id={visibleJob.id}
            data-batch-job-status={visibleJob.status}
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.98 }}
            animate={reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={
              reduceMotion
                ? { opacity: 0, transition: { duration: 0 } }
                : { opacity: 0, y: 8, scale: 0.98, transition: { duration: 0.14, ease: EASE_OUT } }
            }
            transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            className="pointer-events-auto w-[360px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[9px] border border-border bg-card text-foreground shadow-[0_8px_24px_-4px_rgba(15,23,42,0.12),0_2px_6px_rgba(15,23,42,0.05)] dark:border-border-strong/80 dark:bg-popover dark:shadow-[0_10px_28px_-6px_rgba(0,0,0,0.52)]"
          >
            <div className="px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {isRunning ? (
                    <CircleNotch
                      aria-hidden="true"
                      className="size-4 shrink-0 animate-spin text-foreground"
                    />
                  ) : hasIssues ? (
                    <WarningCircle
                      aria-hidden="true"
                      weight="fill"
                      className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
                    />
                  ) : (
                    <CheckCircle
                      aria-hidden="true"
                      weight="fill"
                      className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                    />
                  )}
                  <span
                    data-batch-job-title="true"
                    className="truncate text-[0.78125rem] font-medium tabular-nums text-foreground"
                  >
                    {headerText}
                  </span>
                  {queuedCount > 0 ? (
                    <Badge
                      variant="secondary"
                      data-batch-queued-count={queuedCount}
                      className="shrink-0 rounded-[5px] px-1.5 py-0 text-[0.65625rem] tabular-nums"
                    >
                      +{queuedCount}
                    </Badge>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {visibleJob.done > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-batch-job-toggle-logs="true"
                      aria-expanded={expanded}
                      onClick={() => setExpanded((prev) => !prev)}
                      className="h-6 gap-1 px-1.5 text-[0.6875rem] text-ink-2 hover:text-foreground"
                    >
                      <span>
                        {expanded ? t('skills.batch.collapseBtn') : t('skills.batch.detailsBtn')}
                      </span>
                      {expanded ? (
                        <CaretDown aria-hidden="true" className="size-3" />
                      ) : (
                        <CaretUp aria-hidden="true" className="size-3" />
                      )}
                    </Button>
                  ) : null}

                  {isRunning ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-batch-job-cancel="true"
                      onClick={() => ctx.cancelJob(visibleJob.id)}
                      className="h-6 px-2 text-[0.6875rem]"
                    >
                      {t('skills.batch.cancelRemainingBtn')}
                    </Button>
                  ) : (
                    <button
                      type="button"
                      aria-label={t('skills.batch.closeAria')}
                      data-batch-job-dismiss="true"
                      onClick={() => {
                        setExpanded(false);
                        setHovered(false);
                        pausedJobIdRef.current = null;
                        ctx.dismissJob(visibleJob.id);
                      }}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-2 h-[3px] w-full overflow-hidden rounded-[2px] bg-secondary">
                <div
                  data-batch-job-progress={percent}
                  className={cn('h-full rounded-[2px] transition-[width] duration-150', barToneCls)}
                  style={{ width: `${percent}%` }}
                />
              </div>

              <div className="mt-1.5 flex items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
                <div className="min-w-0 flex-1 truncate">
                  {isRunning && visibleJob.currentName ? (
                    <span data-batch-job-current="true">
                      {t('skills.batch.currentPrefix')}
                      <span className="font-mono text-ink-2">{visibleJob.currentName}</span>
                    </span>
                  ) : (
                    <span data-batch-job-summary="true">
                      {t('skills.batch.processedRatio', {
                        done: visibleJob.done,
                        total: visibleJob.total,
                      })}
                      {visibleJob.targetLabel ? ` · ${visibleJob.targetLabel}` : ''}
                    </span>
                  )}
                </div>
                <span className="shrink-0 tabular-nums text-ink-3">{percent}%</span>
              </div>
            </div>

            {expanded && visibleJob.done > 0 ? (
              <div
                data-batch-job-logs="true"
                className="max-h-[140px] divide-y divide-border/70 overflow-y-auto border-t border-border bg-card-subtle/50 px-3.5 py-1"
              >
                {visibleJob.logs.map((entry) => (
                  <div
                    key={entry.id}
                    data-batch-log-item={entry.name}
                    className="flex items-start justify-between gap-2 py-1.5 text-[0.6875rem]"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-foreground">{entry.name}</span>
                      {entry.message ? (
                        <span className="block truncate text-[0.65625rem] text-ink-3">
                          {entry.message}
                        </span>
                      ) : null}
                    </div>
                    <Badge
                      variant={
                        entry.status === 'ok'
                          ? 'success'
                          : entry.status === 'skipped'
                            ? 'warning'
                            : 'danger'
                      }
                      className="shrink-0 rounded-[5px] px-1.5 py-0 text-[0.625rem]"
                    >
                      {statusLabelForLog(entry.status)}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : null}
          </motion.section>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
