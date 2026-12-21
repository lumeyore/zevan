import { CaretLeft, CaretRight } from '@phosphor-icons/react';
import type React from 'react';
import { ClientAvatar } from '@/components/client-icon';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { CallRecord } from '@/lib/api';
import {
  formatCallCombinedToolName,
  formatCallTimeCompact,
  getCallStatusLabel,
  isBuiltinGatewayUpstream,
  PAGE_SIZE_OPTIONS,
  resolveCallDurationClassName,
  STATUS_DOT_CLASSES,
  STATUS_VARIANTS,
} from '@/lib/call-helpers';
import { formatDuration, formatDurationExactMs, formatTime } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectTagStyle } from '@/lib/palette';
import { cn } from '@/lib/utils';

const CALLS_TH_CLS = 'truncate whitespace-nowrap py-2 font-semibold';

/** Render upstream name or localized built-in gateway badge */
function renderCallUpstreamLabel(upstream: string | null | undefined, builtinLabel: string) {
  const clean = (upstream || '').trim();
  if (!clean) return <span className="text-[0.75rem] text-ink-3">—</span>;
  if (isBuiltinGatewayUpstream(clean)) {
    return (
      <span className="inline-flex max-w-full items-center truncate rounded-[6px] border border-indigo-500/25 bg-indigo-500/10 px-1.5 py-0.5 text-[0.6875rem] font-medium leading-snug text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-500/15 dark:text-indigo-300 select-none">
        {builtinLabel}
      </span>
    );
  }
  return <span className="truncate font-medium text-foreground">{clean}</span>;
}

export interface CallsTableCardProps {
  items: readonly CallRecord[];
  loading: boolean;
  total: number;
  safePage: number;
  totalPages: number;
  pageSize: number;
  rangeStart: number;
  rangeEnd: number;
  paginationTokens: readonly (number | string)[];
  selectedCallId: number | null;
  isSplitInspectorActive: boolean;
  isDark: boolean;
  hasActiveFilters?: boolean;
  projectColorMap: ReadonlyMap<string, string | null | undefined>;
  onSelectRecord: (record: CallRecord) => void;
  onQuickAddClientFilter: (e: React.MouseEvent, rawClient: string) => void;
  onResetFilters?: () => void;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextValue: string) => void;
}

/** Pure-white hairline paginated call audit table card with non-clipping duration column */
export function CallsTableCard({
  items,
  loading,
  total,
  safePage,
  totalPages,
  pageSize,
  rangeStart,
  rangeEnd,
  paginationTokens,
  selectedCallId,
  isSplitInspectorActive,
  isDark,
  hasActiveFilters = false,
  projectColorMap,
  onSelectRecord,
  onQuickAddClientFilter,
  onResetFilters,
  onPageChange,
  onPageSizeChange,
}: CallsTableCardProps) {
  const { t } = useI18n();

  return (
    <section className="zv-panel min-w-0 overflow-hidden rounded-[10px]">
      <div className="overflow-x-auto rounded-t-[10px]">
        <table
          className={cn(
            'w-full table-fixed border-collapse text-left',
            !isSplitInspectorActive && 'min-w-[820px]',
          )}
        >
          <thead>
            <tr className="border-b border-border bg-card-subtle/70 text-[0.71875rem] font-semibold text-ink-3 select-none">
              {(
                [
                  [
                    t('calls.table.colTime'),
                    cn('pl-2.5 pr-2', isSplitInspectorActive ? 'w-[5rem]' : 'w-[9.5rem]'),
                  ],
                  [
                    t('calls.table.colProject'),
                    cn('px-2', isSplitInspectorActive ? 'w-[64px]' : 'w-[78px]'),
                  ],
                  [
                    isSplitInspectorActive
                      ? t('calls.table.colClientShort')
                      : t('calls.table.colClient'),
                    cn('px-2', isSplitInspectorActive ? 'w-[44px]' : 'w-[144px]'),
                  ],
                  ...(!isSplitInspectorActive
                    ? [[t('calls.table.colService'), 'w-[98px] px-2'] as const]
                    : []),
                  [
                    isSplitInspectorActive
                      ? t('calls.table.colServiceTool')
                      : t('calls.table.colTool'),
                    'px-2',
                  ],
                  [
                    t('calls.table.colDuration'),
                    cn(
                      'shrink-0 whitespace-nowrap text-right',
                      isSplitInspectorActive ? 'w-[100px] pl-2 pr-3' : 'w-[92px] px-2.5',
                    ),
                  ],
                  ...(!isSplitInspectorActive
                    ? ([
                        [t('calls.table.colStatus'), 'w-[102px] px-2'],
                        [t('calls.table.colError'), 'w-[10%] pl-2 pr-2.5'],
                      ] as const)
                    : []),
                ] as const
              ).map(([label, cls]) => (
                <th
                  key={label}
                  data-calls-col={label === t('calls.table.colDuration') ? 'duration' : undefined}
                  className={cn(CALLS_TH_CLS, cls)}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>

          <tbody
            className={cn(
              'divide-y divide-border transition-opacity',
              loading && items.length > 0 && 'opacity-65',
            )}
          >
            {items.length === 0 ? (
              <tr>
                <td
                  colSpan={isSplitInspectorActive ? 5 : 8}
                  className="py-12 text-center text-[0.78125rem] text-ink-3"
                >
                  {loading ? (
                    t('calls.table.loading')
                  ) : hasActiveFilters ? (
                    <div
                      data-calls-empty="filtered"
                      className="flex flex-col items-center justify-center gap-2.5"
                    >
                      <span>{t('calls.table.emptyFiltered')}</span>
                      {onResetFilters ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          data-calls-empty-reset="true"
                          onClick={onResetFilters}
                          className="h-7 rounded-[7px] px-2.5 text-xs"
                        >
                          {t('calls.table.resetFilters')}
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <div
                      data-calls-empty="initial"
                      className="flex flex-col items-center justify-center gap-1"
                    >
                      <span className="font-medium text-ink-2">{t('calls.table.empty')}</span>
                      <span className="text-[0.71875rem] text-ink-3">
                        {t('calls.table.emptyHint')}
                      </span>
                    </div>
                  )}
                </td>
              </tr>
            ) : (
              items.map((c) => {
                const isSelected = selectedCallId === c.id;
                const toolLabel = isSplitInspectorActive
                  ? formatCallCombinedToolName(c.upstream, c.tool)
                  : c.tool;
                const fullTimeText = formatTime(c.ts);
                const dotClass = STATUS_DOT_CLASSES[c.status] || 'bg-ink-3';
                const statusLabel = getCallStatusLabel(c.status);
                const exactMs = formatDurationExactMs(c.durationMs);
                const durationTitle = isSplitInspectorActive
                  ? exactMs
                    ? `${statusLabel} · ${exactMs}`
                    : statusLabel
                  : exactMs;

                return (
                  <tr
                    key={c.id}
                    tabIndex={0}
                    onClick={() => onSelectRecord(c)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectRecord(c);
                      }
                    }}
                    className={cn(
                      'text-[0.78125rem] transition-colors cursor-pointer outline-none',
                      isSelected
                        ? 'bg-indigo-500/[0.08] dark:bg-indigo-400/[0.12]'
                        : 'hover:bg-surface-hover/70 focus-visible:bg-surface-hover',
                    )}
                  >
                    <td
                      title={fullTimeText}
                      className="overflow-hidden truncate py-2 pl-2.5 pr-2 align-middle font-mono text-[0.71875rem] tabular-nums text-ink-2 whitespace-nowrap"
                    >
                      {isSplitInspectorActive ? formatCallTimeCompact(c.ts) : fullTimeText}
                    </td>

                    <td className="px-2 py-2 align-middle">
                      <div className="min-w-0">
                        {c.project ? (
                          (() => {
                            const tagStyle = resolveProjectTagStyle(
                              projectColorMap.get(c.project),
                              isDark,
                            );
                            return (
                              <span
                                title={c.project}
                                className="inline-flex max-w-full items-center gap-1 rounded-[5px] border px-1.5 py-[1px] text-[0.6875rem] font-medium"
                                style={{
                                  backgroundColor: tagStyle.backgroundColor,
                                  borderColor: tagStyle.borderColor,
                                  color: tagStyle.color,
                                }}
                              >
                                <span
                                  className="size-1.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: tagStyle.hex }}
                                />
                                <span className="truncate">{c.project}</span>
                              </span>
                            );
                          })()
                        ) : (
                          <span className="inline-block max-w-full truncate rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-medium text-ink-2">
                            {t('common.global')}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-2 py-2 align-middle">
                      <div className="min-w-0">
                        {c.agent ? (
                          isSplitInspectorActive ? (
                            <Tooltip
                              content={t('calls.table.clientClickFilterTip', {
                                agent: c.agent,
                              })}
                              side="top"
                              sideOffset={6}
                            >
                              <button
                                type="button"
                                aria-label={t('calls.table.clientAddFilterAria', {
                                  agent: c.agent,
                                })}
                                onClick={(e) =>
                                  onQuickAddClientFilter(e, c.clientKind || c.agent || '')
                                }
                                className="inline-flex size-6 items-center justify-center rounded-[6px] bg-secondary/80 transition-colors hover:bg-secondary cursor-pointer"
                              >
                                <ClientAvatar
                                  name={c.agent}
                                  clientKind={c.clientKind}
                                  isDark={isDark}
                                  size="xs"
                                />
                              </button>
                            </Tooltip>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) =>
                                onQuickAddClientFilter(e, c.clientKind || c.agent || '')
                              }
                              className="inline-flex max-w-full items-center gap-1 rounded-[6px] bg-secondary/80 py-[2px] pr-1.5 pl-[3px] text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-secondary cursor-pointer"
                              title={t('calls.table.clientAddFilterAria', { agent: c.agent })}
                            >
                              <ClientAvatar
                                name={c.agent}
                                clientKind={c.clientKind}
                                isDark={isDark}
                                size="xs"
                              />
                              <span className="truncate">{c.agent}</span>
                            </button>
                          )
                        ) : (
                          <span className="text-[0.75rem] text-ink-3">—</span>
                        )}
                      </div>
                    </td>

                    {!isSplitInspectorActive && (
                      <td title={c.upstream || undefined} className="px-2 py-2 align-middle">
                        <div className="flex min-w-0 items-center">
                          {renderCallUpstreamLabel(c.upstream, t('common.builtinGateway'))}
                        </div>
                      </td>
                    )}

                    <td className="px-2 py-2 align-middle">
                      <div
                        title={toolLabel}
                        className={cn(
                          'truncate font-mono text-[0.71875rem]',
                          c.status === 'blocked' ? 'text-ink-3' : 'text-foreground/95',
                        )}
                      >
                        {toolLabel}
                      </div>
                    </td>

                    <td
                      data-calls-duration-cell="true"
                      title={durationTitle}
                      className={cn(
                        'shrink-0 py-2 align-middle text-right font-mono text-[0.71875rem] tabular-nums whitespace-nowrap',
                        isSplitInspectorActive ? 'pl-2 pr-3' : 'px-2.5',
                        resolveCallDurationClassName(c.status),
                      )}
                    >
                      {isSplitInspectorActive ? (
                        <span className="inline-flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                          <span
                            aria-hidden="true"
                            className={cn('size-[6px] shrink-0 rounded-full', dotClass)}
                          />
                          <span>{formatDuration(c.durationMs)}</span>
                        </span>
                      ) : (
                        formatDuration(c.durationMs)
                      )}
                    </td>

                    {!isSplitInspectorActive && (
                      <>
                        <td className="px-2 py-2 align-middle">
                          <Badge
                            variant={STATUS_VARIANTS[c.status] || 'secondary'}
                            dot
                            className="max-w-full"
                          >
                            <span className="min-w-0 truncate">{statusLabel}</span>
                          </Badge>
                        </td>
                        <td className="py-2 pl-2 pr-2.5 align-middle">
                          <div
                            title={c.error || undefined}
                            className="truncate font-mono text-[0.71875rem] text-ink-3"
                          >
                            {c.error || '—'}
                          </div>
                        </td>
                      </>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Table footer pagination bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-b-[10px] border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
        <div className="flex items-center gap-2 text-xs tabular-nums text-ink-3">
          {total > 0 ? (
            <span>
              {t('calls.table.paginationSummary', {
                total,
                start: rangeStart,
                end: rangeEnd,
                page: safePage,
                totalPages,
              })}
            </span>
          ) : (
            <span>{t('calls.table.paginationEmpty')}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={String(pageSize)} disabled={loading} onValueChange={onPageSizeChange}>
            <SelectTrigger className="h-7 min-w-[104px] w-auto whitespace-nowrap rounded-lg px-2 text-xs tabular-nums">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="min-w-[7.5rem]">
              {PAGE_SIZE_OPTIONS.map((size) => (
                <SelectItem key={size} value={String(size)} className="h-7 text-xs tabular-nums">
                  {t('calls.table.perPage', { size })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <nav
            aria-label={t('calls.table.paginationAria')}
            className="flex shrink-0 flex-nowrap items-center gap-1"
          >
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={loading || safePage <= 1}
              onClick={() => onPageChange(safePage - 1)}
              className="h-7 shrink-0 whitespace-nowrap rounded-lg px-2 text-xs"
            >
              <CaretLeft className="size-3.5" />
              {t('calls.table.prevPage')}
            </Button>

            {paginationTokens.map((token) =>
              typeof token === 'number' ? (
                <button
                  key={token}
                  type="button"
                  disabled={loading}
                  aria-label={t('calls.table.pageAria', { page: token })}
                  aria-current={token === safePage ? 'page' : undefined}
                  onClick={() => onPageChange(token)}
                  className={cn(
                    'press inline-flex h-7 min-w-7 items-center justify-center rounded-[7px] border px-1.5 text-xs tabular-nums cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45',
                    token === safePage
                      ? 'border-transparent bg-primary font-medium text-primary-foreground'
                      : 'zv-control-flat',
                  )}
                >
                  {token}
                </button>
              ) : (
                <span
                  key={token}
                  aria-hidden="true"
                  className="inline-flex h-7 min-w-6 items-center justify-center px-1 text-xs text-ink-3 select-none"
                >
                  …
                </span>
              ),
            )}

            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={loading || safePage >= totalPages}
              onClick={() => onPageChange(safePage + 1)}
              className="h-7 shrink-0 whitespace-nowrap rounded-lg px-2 text-xs"
            >
              {t('calls.table.nextPage')}
              <CaretRight className="size-3.5" />
            </Button>
          </nav>
        </div>
      </div>
    </section>
  );
}
