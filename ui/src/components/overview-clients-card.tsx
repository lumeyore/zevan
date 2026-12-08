import { ArrowRight } from '@phosphor-icons/react';
import type React from 'react';
import { useMemo } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { Button } from '@/components/ui/button';
import type { OverviewClientItem, OverviewEntryTokenSummary, ResolvedLanguage } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { selectPluralTemplate } from '@/lib/locale-core';
import { getActiveLocale, translateForLocale } from '@/lib/locale-store';
import { resolveTokenColorHex } from '@/lib/palette';
import { useTheme } from '@/lib/theme';

const MAX_VISIBLE_CLIENTS = 6;

export interface OverviewConnectedClientRow {
  // Token identifier
  id: string;
  // Client display name
  name: string;
  // Preset client type
  clientKind: string | null;
  // Redacted token suffix
  suffix: string;
  // Client color tag
  color: string;
  // Whether currently online
  online: boolean;
  // Last active Unix timestamp in seconds
  lastSeenAt: number | null;
}

/** Merge custom entry tokens with live client status, sorted by online state and recency */
export function buildOverviewClientRows(
  entryTokens: OverviewEntryTokenSummary[],
  activeClients: OverviewClientItem[],
  locale?: ResolvedLanguage,
): OverviewConnectedClientRow[] {
  const customTokens = entryTokens.filter((tok) => !tok.isDefault);
  const rows: OverviewConnectedClientRow[] = customTokens.map((tok) => {
    const idLower = tok.id.toLowerCase();
    const nameLower = tok.name.toLowerCase();
    const matched = activeClients.find(
      (c) =>
        c.tokenId?.toLowerCase() === idLower ||
        c.id.toLowerCase() === idLower ||
        c.name.toLowerCase() === nameLower ||
        (Boolean(tok.suffix) && c.tokenSuffix === tok.suffix),
    );
    return {
      id: tok.id,
      name: tok.name,
      clientKind: tok.clientKind ?? matched?.clientKind ?? null,
      suffix: tok.suffix || matched?.tokenSuffix || '',
      color: tok.color || matched?.color || '',
      online: Boolean(tok.online || matched?.online),
      lastSeenAt: matched?.lastSeenAt ?? null,
    };
  });

  const activeLocale = locale ?? getActiveLocale();
  rows.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const aSeen = a.lastSeenAt ?? 0;
    const bSeen = b.lastSeenAt ?? 0;
    if (aSeen !== bSeen) return bSeen - aSeen;
    return a.name.localeCompare(b.name, activeLocale);
  });

  return rows;
}

/** Format compact relative last-active label for an offline client in the active locale. */
export function formatClientLastSeenLabel(
  ts?: number | null,
  nowSec?: number,
  locale?: ResolvedLanguage,
): string {
  const resolvedLocale = locale ?? getActiveLocale();
  if (!ts || !Number.isFinite(ts) || ts <= 0) {
    return translateForLocale('time.connected', undefined, resolvedLocale);
  }
  const current = nowSec ?? Math.floor(Date.now() / 1000);
  const diff = Math.max(0, current - ts);
  if (diff < 60) return translateForLocale('time.activeJustNow', undefined, resolvedLocale);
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
  if (diff < 7 * 86400) {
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
  return formatTime(ts, resolvedLocale);
}

interface OverviewClientsCardProps {
  entryTokens: OverviewEntryTokenSummary[];
  activeClients: OverviewClientItem[];
  onNavigateTokens: () => void;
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
}: {
  title: string;
  count?: number;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[11px] border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-[15px] py-3">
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
  activeClients,
  onNavigateTokens,
}: OverviewClientsCardProps) {
  const { resolved } = useTheme();
  const { locale, t } = useI18n();
  const isDark = resolved === 'dark';

  const rows = useMemo(
    () => buildOverviewClientRows(entryTokens, activeClients, locale),
    [entryTokens, activeClients, locale],
  );
  const visibleRows = rows.slice(0, MAX_VISIBLE_CLIENTS);
  const hasMore = rows.length > MAX_VISIBLE_CLIENTS;

  return (
    <OverviewSectionCard
      title={t('overview.clients.title')}
      count={rows.length}
      right={
        <OverviewCardLink label={t('overview.clients.configureLink')} onClick={onNavigateTokens} />
      }
    >
      <div className="divide-y divide-border">
        {visibleRows.map((client) => {
          const colorHex = resolveTokenColorHex(client.color, client.name);
          const offlineStatus = formatClientLastSeenLabel(client.lastSeenAt);
          return (
            <button
              key={client.id}
              type="button"
              onClick={onNavigateTokens}
              className="flex w-full items-center justify-between gap-3 px-[15px] py-[10px] text-left transition-colors hover:bg-card-subtle cursor-pointer"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <ClientAvatar
                  name={client.name}
                  clientKind={client.clientKind}
                  colorHex={colorHex}
                  isDark={isDark}
                  size="sm"
                />
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[0.8125rem] font-normal text-foreground">
                    {client.name}
                  </span>
                  {client.suffix && (
                    <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-3">
                      {client.suffix}
                    </span>
                  )}
                </div>
              </div>

              {client.online ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.71875rem] font-medium text-emerald-700 dark:text-emerald-400">
                  <span className="size-[6px] shrink-0 rounded-full bg-emerald-500" />
                  <span>{t('overview.clients.online')}</span>
                </span>
              ) : (
                <span
                  title={
                    client.lastSeenAt
                      ? t('overview.clients.lastActiveTitle', {
                          time: formatTime(client.lastSeenAt),
                        })
                      : undefined
                  }
                  className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3"
                >
                  {offlineStatus}
                </span>
              )}
            </button>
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

        {hasMore && (
          <button
            type="button"
            onClick={onNavigateTokens}
            className="flex w-full items-center justify-center gap-1 px-[15px] py-2 text-[0.71875rem] font-medium text-ink-3 transition-colors hover:bg-card-subtle hover:text-foreground cursor-pointer"
          >
            <span>{t('overview.clients.viewAll', { count: rows.length })}</span>
            <ArrowRight className="size-3" />
          </button>
        )}
      </div>
    </OverviewSectionCard>
  );
}
