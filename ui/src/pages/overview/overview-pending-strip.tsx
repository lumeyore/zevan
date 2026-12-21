import { ArrowRight, Plus, X, XCircle } from '@phosphor-icons/react';
import { Tooltip } from '@/components/motion/tooltip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { UpstreamFailureTooltipContent } from '@/components/upstream-status-badge';
import type {
  FailedInstanceItem,
  RejectedSummary,
  UpstreamStatus,
  UpstreamSummary,
} from '@/lib/api';
import { formatConnectionError, formatTime, getUpstreamStatusMeta } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  getFailedInstanceKey,
  getReloadErrorKey,
  getUnregisteredProjectKey,
} from '@/lib/overview-dismissals';
import { cn } from '@/lib/utils';

export interface OverviewPendingStripProps {
  compatibilityNotices: readonly string[];
  reloadErrors: readonly string[];
  unregisteredProjects: readonly RejectedSummary[];
  failedInstances: readonly FailedInstanceItem[];
  upstreams: readonly UpstreamSummary[];
  ignoringProjectId: string | null;
  onDismissPending: (pendingKey: string) => void;
  onOpenRegisterProject: (projectId: string) => void;
  onIgnoreProject: (projectId: string) => Promise<void>;
  onOpenUpstream: (scope: string, name: string) => void;
}

/** Render pending gateway warnings, unregistered project prompts, and failed instances */
export function OverviewPendingStrip({
  compatibilityNotices,
  reloadErrors,
  unregisteredProjects,
  failedInstances,
  upstreams,
  ignoringProjectId,
  onDismissPending,
  onOpenRegisterProject,
  onIgnoreProject,
  onOpenUpstream,
}: OverviewPendingStripProps) {
  const { t } = useI18n();

  const renderDismissButton = (pendingKey: string, tone: 'default' | 'destructive' = 'default') => {
    const label = t('overview.page.dismissNotice');
    return (
      <Tooltip content={label} side="top" sideOffset={6}>
        <button
          type="button"
          aria-label={label}
          onClick={() => onDismissPending(pendingKey)}
          className={cn(
            'press inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
            tone === 'destructive'
              ? 'text-destructive/75 hover:bg-destructive/12 hover:text-destructive'
              : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
          )}
        >
          <X className="size-3.5" />
        </button>
      </Tooltip>
    );
  };

  return (
    <section className="divide-y divide-border overflow-hidden rounded-[10px] border border-amber-500/25 bg-white shadow-none dark:bg-card">
      {compatibilityNotices.map((notice) => (
        <div
          key={`compat-${notice}`}
          className="flex items-center gap-2 bg-amber-500/8 px-4 py-2.5 text-[0.75rem] text-foreground"
        >
          <Badge variant="warning" dot className="shrink-0">
            {t('overview.page.readOnlyBadge')}
          </Badge>
          <span className="min-w-0 truncate">{notice}</span>
        </div>
      ))}

      {reloadErrors.map((err) => {
        const reloadText = t('overview.page.reloadErrorText', { error: err });
        return (
          <div
            key={`re-${err}`}
            className="flex items-center justify-between gap-3 bg-destructive/5 px-4 py-2.5 text-[0.75rem] text-destructive"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <XCircle weight="fill" className="size-4 shrink-0" />
              <Tooltip
                content={<div className="break-all font-mono text-[0.6875rem]">{reloadText}</div>}
                side="bottom"
                align="start"
                sideOffset={6}
              >
                <span className="min-w-0 truncate cursor-help">{reloadText}</span>
              </Tooltip>
            </div>
            {renderDismissButton(getReloadErrorKey(err), 'destructive')}
          </div>
        );
      })}

      {unregisteredProjects.map((item) => (
        <div
          key={`up-${item.detail}`}
          className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Badge variant="warning" dot className="shrink-0">
              {t('overview.page.unregisteredProjectBadge')}
            </Badge>
            <span className="truncate font-semibold text-foreground">{item.detail}</span>
            <Badge variant="secondary" className="shrink-0 tabular-nums">
              {t('overview.page.hitCount', { count: item.count })}
            </Badge>
            <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
              {t('overview.page.lastSeenPrefix', { time: formatTime(item.lastTs) })}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="xs" onClick={() => onOpenRegisterProject(item.detail)}>
              <Plus weight="bold" className="size-3" />
              {t('overview.page.quickAddBtn')}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={ignoringProjectId === item.detail}
              onClick={() => void onIgnoreProject(item.detail)}
            >
              {t('overview.page.ignoreBtn')}
            </Button>
            {renderDismissButton(getUnregisteredProjectKey(item.detail))}
          </div>
        </div>
      ))}

      {failedInstances.map((f) => {
        const statusKey: UpstreamStatus = f.kind === 'exited' ? 'exited' : 'failed';
        const matched =
          upstreams.find((u) => u.scope === f.scope && u.name === f.name) ??
          upstreams.find((u) => u.name === f.name);
        const transport = f.transport ?? matched?.transport;
        const failMeta = getUpstreamStatusMeta(statusKey, transport, matched?.managed);
        const failInfo = formatConnectionError(f.message);
        return (
          <div
            key={`fl-${f.scope}-${f.name}`}
            className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant={failMeta.variant} dot className="shrink-0">
                {failMeta.label}
              </Badge>
              <span className="shrink-0 font-semibold text-foreground">{f.name}</span>
              <Tooltip
                content={<UpstreamFailureTooltipContent failure={f} />}
                side="bottom"
                align="start"
                sideOffset={6}
              >
                <span className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-3 cursor-help">
                  {failInfo.summary}
                </span>
              </Tooltip>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => onOpenUpstream(matched?.scope || f.scope || 'global', f.name)}
              >
                {t('overview.page.inspectDetailsBtn')} <ArrowRight className="size-3" />
              </Button>
              {renderDismissButton(getFailedInstanceKey(f.scope, f.name))}
            </div>
          </div>
        );
      })}
    </section>
  );
}
