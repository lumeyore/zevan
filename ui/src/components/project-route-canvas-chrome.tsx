import { ArrowCounterClockwise, Plus } from '@phosphor-icons/react';
import type { RefObject } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import { Button } from '@/components/ui/button';
import type { RecentCallSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export function ProjectRouteEmptyState({ onAddUpstream }: { onAddUpstream?: () => void }) {
  const { t } = useI18n();
  return (
    <div
      data-testid="project-route-empty"
      className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-14 text-center"
    >
      <p className="text-[0.84375rem] font-semibold text-foreground">
        {t('projects.route.emptyTitle')}
      </p>
      <p className="max-w-[26rem] text-[0.75rem] leading-relaxed text-ink-3">
        {t('projects.route.emptyDesc')}
      </p>
      {onAddUpstream && (
        <Button type="button" size="sm" onClick={onAddUpstream}>
          <Plus weight="bold" className="size-3.5" />
          {t('projects.services.add')}
        </Button>
      )}
    </div>
  );
}

export function ProjectRouteHeader({
  isDark,
  reducedMotion,
  boundCount,
  summaryRightText,
  hasEnabledServers,
  hasLatestCall,
  onPreviewOrReplay,
}: {
  isDark: boolean;
  reducedMotion: boolean;
  boundCount: number;
  summaryRightText: string;
  hasEnabledServers: boolean;
  hasLatestCall: boolean;
  onPreviewOrReplay: () => void;
}) {
  const { t } = useI18n();
  return (
    <header className="flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        {boundCount > 0 ? (
          <span
            className={cn(
              'inline-flex items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[0.65625rem] font-medium tabular-nums',
              isDark ? 'bg-[#10b981]/[0.14] text-[#34d399]' : 'bg-[#059669]/[0.11] text-[#047857]',
            )}
          >
            <span
              className={cn(
                'size-[6px] rounded-full bg-current',
                !reducedMotion && 'animate-pulse',
              )}
            />
            {t('projects.route.boundCount', { count: boundCount })}
          </span>
        ) : (
          <span className="text-[0.75rem] font-medium text-ink-3">
            {t('projects.route.noBoundSessions')}
          </span>
        )}
        <span className="text-[0.75rem] tabular-nums text-ink-3">{summaryRightText}</span>
      </div>

      <button
        type="button"
        disabled={!hasEnabledServers}
        onClick={onPreviewOrReplay}
        className={cn(
          'inline-flex min-h-[28px] items-center gap-1.5 rounded-[7px] border px-2.5 py-0.5 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
          isDark
            ? 'border-white/[0.11] bg-[#1b1d25] text-[#f3f4f6] hover:bg-[#232631]'
            : 'border-[#111214]/[0.11] bg-white text-[#111214] hover:bg-[#f4f4f5]',
        )}
      >
        <ArrowCounterClockwise className="size-3" />
        <span>
          {hasLatestCall ? t('projects.route.replayRecent') : t('projects.route.simulateRoute')}
        </span>
      </button>
    </header>
  );
}

export function ProjectRouteFooter({
  isDark,
  latestProjectCall,
  footLeftRef,
  defaultFootTitle,
  defaultFootText,
  otherProjectsCount,
  otherUpstreamsCount,
}: {
  isDark: boolean;
  latestProjectCall: RecentCallSummary | null;
  footLeftRef: RefObject<HTMLSpanElement | null>;
  defaultFootTitle: string | undefined;
  defaultFootText: string;
  otherProjectsCount: number;
  otherUpstreamsCount: number;
}) {
  const { t, plural } = useI18n();
  return (
    <footer className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-0.5 text-[0.6875rem] tabular-nums text-ink-2">
      <div className="flex min-h-[18px] min-w-0 max-w-full flex-1 items-center gap-1.5">
        {latestProjectCall && (
          <ClientAvatar
            name={latestProjectCall.clientName}
            clientKind={latestProjectCall.clientKind}
            isDark={isDark}
            size="xs"
          />
        )}
        <span
          ref={footLeftRef}
          title={defaultFootTitle}
          className={cn(
            'min-w-0 truncate font-mono text-[0.65625rem]',
            !latestProjectCall && 'text-ink-3',
          )}
        >
          <FlightTextSlot>{defaultFootText}</FlightTextSlot>
        </span>
      </div>
      {otherProjectsCount > 0 && (
        <span className="shrink-0 text-[0.625rem] text-ink-3">
          {t('projects.route.isolatedFooter', {
            projects: plural(otherProjectsCount, {
              one: t('projects.route.projectCountOne'),
              other: t('projects.route.projectCountOther'),
            }),
            services: plural(otherUpstreamsCount, {
              one: t('projects.route.isolatedServiceCountOne'),
              other: t('projects.route.isolatedServiceCountOther'),
            }),
          })}
        </span>
      )}
    </footer>
  );
}
