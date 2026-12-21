import { ArrowRight } from '@phosphor-icons/react';
import type React from 'react';
import { useMemo } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import type {
  ClientActivityResponse,
  OverviewEntryTokenSummary,
  ResolvedLanguage,
} from '@/lib/api';
import { formatTime } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { selectPluralTemplate } from '@/lib/locale-core';
import { getActiveLocale, translateForLocale } from '@/lib/locale-store';
import { resolveTokenColorHex } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { type ActivityState, presenceLabel, useVisibleMinute } from '@/lib/use-client-activity';
import { cn } from '@/lib/utils';

/** Match exact entry names and keep order independent of activity. */
export function buildOverviewClientRows(
  entryTokens: OverviewEntryTokenSummary[],
  snapshot?: ClientActivityResponse,
  locale = getActiveLocale(),
) {
  const calls = new Map(snapshot?.history.map((c) => [c.entry, c]));
  const live = new Map<string, ClientActivityResponse['live']>();
  for (const row of snapshot?.live ?? []) {
    if (!row.entry) continue;
    const group = live.get(row.entry.trim()) ?? [];
    group.push(row);
    live.set(row.entry.trim(), group);
  }
  return entryTokens
    .filter((e) => !e.isDefault)
    .map((e) => ({ ...e, call: calls.get(e.id), connections: live.get(e.id.trim()) ?? [] }))
    .sort((a, b) => a.name.localeCompare(b.name, locale));
}

/** Format a retained call time relative to the card clock. */
export function formatClientCallTime(
  ts?: number | null,
  nowSec?: number,
  locale?: ResolvedLanguage,
): string {
  const resolvedLocale = locale ?? getActiveLocale();
  if (!ts || !Number.isFinite(ts) || ts <= 0) {
    return translateForLocale('activity.none', undefined, resolvedLocale);
  }
  const current = nowSec ?? Math.floor(Date.now() / 1000);
  const diff = Math.max(0, current - ts);
  if (diff < 60) return translateForLocale('time.justNow', undefined, resolvedLocale);
  if (diff < 3600) {
    const count = Math.floor(diff / 60);
    return selectPluralTemplate(
      count,
      {
        one: translateForLocale('time.minutesAgoOne', { count }, resolvedLocale),
        other: translateForLocale('time.minutesAgoOther', { count }, resolvedLocale),
      },
      resolvedLocale,
    );
  }
  if (diff < 86400) {
    const count = Math.floor(diff / 3600);
    return selectPluralTemplate(
      count,
      {
        one: translateForLocale('time.hoursAgoOne', { count }, resolvedLocale),
        other: translateForLocale('time.hoursAgoOther', { count }, resolvedLocale),
      },
      resolvedLocale,
    );
  }

  const count = Math.floor(diff / 86400);
  return selectPluralTemplate(
    count,
    {
      one: translateForLocale('time.daysAgoOne', { count }, resolvedLocale),
      other: translateForLocale('time.daysAgoOther', { count }, resolvedLocale),
    },
    resolvedLocale,
  );
}

interface OverviewClientsCardProps {
  entryTokens: OverviewEntryTokenSummary[];
  activity: ActivityState;
  onNavigateTokens: () => void;
  className?: string;
}

/** Connected clients summary card at the bottom of the overview right column */
/** Render top-right navigation button for overview cards */
export function OverviewCardLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-3 transition-colors hover:text-foreground cursor-pointer"
    >
      <span>{label}</span>
      <ArrowRight className="size-3" />
    </button>
  );
}

/** Render unified card container for the three overview columns */
export function OverviewSectionCard({
  title,
  count,
  right,
  children,
  className,
}: {
  title: string;
  count?: number;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('zv-surface-card flex flex-col overflow-hidden', className)}>
      <div className="flex shrink-0 items-center justify-between border-b border-border px-[15px] py-3">
        <div className="flex items-center gap-2">
          <span className="text-[0.78125rem] font-semibold text-foreground">{title}</span>
          {count !== undefined && count > 0 && (
            <span className="text-[0.71875rem] tabular-nums text-ink-3">{count}</span>
          )}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

export function OverviewClientsCard({
  entryTokens,
  activity,
  onNavigateTokens,
  className,
}: OverviewClientsCardProps) {
  const { resolved } = useTheme();
  const { locale, t } = useI18n();
  const isDark = resolved === 'dark';

  const now = useVisibleMinute();
  const rows = useMemo(
    () => buildOverviewClientRows(entryTokens, activity.snapshot, locale),
    [entryTokens, activity.snapshot, locale],
  );
  return (
    <OverviewSectionCard
      title={t('overview.clients.title')}
      count={rows.length}
      className={className}
      right={
        <OverviewCardLink label={t('overview.clients.configureLink')} onClick={onNavigateTokens} />
      }
    >
      <div className="divide-y divide-border max-h-[18rem] overflow-y-auto">
        {rows.map((client) => {
          const { call, connections } = client;
          const pending = activity.pending || !call;
          const result = call?.result;
          const outcome =
            result === 'ok'
              ? t('calls.status.tabOk')
              : result === 'failed'
                ? t('calls.status.failed')
                : result === 'tool_error'
                  ? t('calls.status.toolError')
                  : result === 'cancelled'
                    ? t('calls.status.cancelled')
                    : t('activity.unknown');
          const time = call?.lastCallAt;
          const label = time
            ? t('activity.recent', { time: formatClientCallTime(time, now, locale) })
            : call
              ? t('activity.none')
              : t('activity.pending');
          const sources = [
            ...new Set(
              connections.map(
                (row) =>
                  presenceLabel(row, t) +
                  ' · ' +
                  (row.source ? t('activity.source', { name: row.source }) : t('activity.unknown')),
              ),
            ),
          ];
          const details = [
            client.name,
            pending
              ? t('activity.pending')
              : sources.length
                ? sources.join('\n')
                : t('activity.idle'),
            call ? t('activity.agent', { name: call.agent }) : '',
            time ? `${formatTime(time, locale)} · ${outcome}` : label,
            time
              ? call?.source
                ? t('activity.source', { name: call.source })
                : t('activity.unknown')
              : '',
          ]
            .filter(Boolean)
            .join('\n');
          return (
            <Tooltip
              key={client.id}
              content={
                <span className="whitespace-pre-line break-words tabular-nums">{details}</span>
              }
              side="top"
            >
              <button
                type="button"
                aria-label={details}
                onClick={onNavigateTokens}
                className="flex w-full items-center gap-2.5 px-[15px] py-[10px] text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
              >
                <span className="relative shrink-0">
                  <ClientAvatar
                    name={client.name}
                    clientKind={client.clientKind}
                    colorHex={resolveTokenColorHex(client.color, client.name)}
                    isDark={isDark}
                    size="sm"
                  />
                  {!pending && connections.length > 0 && (
                    <span className="absolute bottom-0 right-0 size-[6px] rounded-full bg-[#19c5b1] ring-2 ring-[var(--row-surface)]" />
                  )}
                </span>
                <span className="min-w-0 flex-1 flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="truncate text-[0.8125rem] font-normal text-foreground">
                    {client.name}
                  </span>
                  <span className="text-[0.71875rem] tabular-nums text-ink-3">
                    {pending ? t('activity.pending') : label}
                  </span>
                </span>
              </button>
            </Tooltip>
          );
        })}
        {rows.length === 0 && (
          <div className="flex items-center justify-between px-[15px] py-3.5 text-[0.75rem] text-ink-3">
            <span>{t('overview.clients.empty')}</span>
            <Button size="xs" variant="outline" onClick={onNavigateTokens}>
              {t('overview.clients.goConfigure')}
            </Button>
          </div>
        )}
      </div>
    </OverviewSectionCard>
  );
}
