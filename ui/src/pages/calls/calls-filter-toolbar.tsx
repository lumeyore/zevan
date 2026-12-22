import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  MagnifyingGlass,
  Trash,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { DesktopSwitch } from '@/components/desktop-switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import type { MultiFilterOption } from '@/components/multi-filter-combobox';
import { Button } from '@/components/ui/button';
import type { CallStatusCounts } from '@/lib/api';
import { DEFAULT_RANGE_SEC } from '@/lib/call-helpers';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  CALLS_TOOLBAR_TRIGGER_BASE_CLS,
  CallsMultiFilterDropdown,
  CallsStatusDropdown,
  getCallsTriggerStateClass,
} from './calls-filter-dropdowns';

const TOOLBAR_MICRO_TRANSITION = { duration: 0.12, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

export interface CallsFilterToolbarProps {
  selectedProjects: string[];
  selectedClients: string[];
  selectedUpstreams: string[];
  projectOptions: MultiFilterOption[];
  clientOptions: MultiFilterOption[];
  upstreamOptions: MultiFilterOption[];
  keyword: string;
  status: string;
  statusCounts: CallStatusCounts | null;
  rangeSec: string;
  autoRefresh: boolean;
  loading: boolean;
  total: number;
  clearing: boolean;
  hasActiveFilters: boolean;
  onProjectsChange: (next: string[]) => void;
  onClientsChange: (next: string[]) => void;
  onUpstreamsChange: (next: string[]) => void;
  onKeywordChange: (next: string) => void;
  onKeywordSubmit: () => void;
  onClearKeyword: () => void;
  onStatusChange: (next: string) => void;
  onRangeChange: (next: string) => void;
  onResetFilters: () => void;
  onAutoRefreshChange: (checked: boolean) => void;
  onManualRefresh: () => void;
  onOpenClearDialog: () => void;
}

/** Single-row borderless canvas-blended Logs filter toolbar with semantic tag pills & icon-only client strip */
export function CallsFilterToolbar({
  selectedProjects,
  selectedClients,
  selectedUpstreams,
  projectOptions,
  clientOptions,
  upstreamOptions,
  keyword,
  status,
  statusCounts,
  rangeSec,
  autoRefresh,
  loading,
  total,
  clearing,
  hasActiveFilters,
  onProjectsChange,
  onClientsChange,
  onUpstreamsChange,
  onKeywordChange,
  onKeywordSubmit,
  onClearKeyword,
  onStatusChange,
  onRangeChange,
  onResetFilters,
  onAutoRefreshChange,
  onManualRefresh,
  onOpenClearDialog,
}: CallsFilterToolbarProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const isCustomRange = rangeSec !== DEFAULT_RANGE_SEC;
  const microMotionProps = reduce
    ? {
        initial: { opacity: 0 },
        animate: { opacity: 1, transition: ZERO_TRANSITION },
        exit: { opacity: 0, transition: ZERO_TRANSITION },
      }
    : {
        initial: { opacity: 0, scale: 0.94 },
        animate: { opacity: 1, scale: 1, transition: TOOLBAR_MICRO_TRANSITION },
        exit: { opacity: 0, scale: 0.94, transition: TOOLBAR_MICRO_TRANSITION },
      };

  return (
    <div
      data-calls-toolbar-wrap="true"
      className="shrink-0 bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5"
    >
      <div data-calls-toolbar="true" className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {/* 1. Search input first */}
          <div className="relative w-[196px] min-w-[152px] xl:w-[224px]">
            <MagnifyingGlass
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
            />
            <input
              type="text"
              value={keyword}
              data-calls-search="true"
              onChange={(e) => onKeywordChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  onKeywordSubmit();
                }
              }}
              placeholder={t('calls.filter.searchPlaceholder')}
              aria-label={t('calls.filter.searchAria')}
              className="zv-search-input h-7.5"
            />
            {keyword ? (
              <button
                type="button"
                aria-label={t('calls.filter.clearSearchAria')}
                onClick={onClearKeyword}
                className="zv-ghost-icon-btn absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent text-ink-3 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>

          {/* 2. Semantic status tag-pill dropdown */}
          <CallsStatusDropdown
            status={status}
            statusCounts={statusCounts}
            onStatusChange={onStatusChange}
          />

          {/* 3. Colored project multi-select tag-pill dropdown */}
          <CallsMultiFilterDropdown
            variant="project"
            values={selectedProjects}
            options={projectOptions}
            onChange={onProjectsChange}
          />

          {/* 4. Client multi-select dropdown (icon + name in menu, icon-only strip on trigger) */}
          <CallsMultiFilterDropdown
            variant="client"
            values={selectedClients}
            options={clientOptions}
            onChange={onClientsChange}
          />

          {/* 5. Monospace service multi-select tag-pill dropdown */}
          <CallsMultiFilterDropdown
            variant="upstream"
            values={selectedUpstreams}
            options={upstreamOptions}
            onChange={onUpstreamsChange}
          />

          {/* 6. Time range dropdown */}
          <div data-calls-range-select="true" className="shrink-0">
            <Select value={rangeSec} onValueChange={onRangeChange}>
              <SelectTrigger
                className={cn(
                  CALLS_TOOLBAR_TRIGGER_BASE_CLS,
                  getCallsTriggerStateClass(isCustomRange),
                  'w-auto min-w-[96px]',
                )}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="3600" className="h-7 text-[13px]">
                  {t('calls.filter.range1h')}
                </SelectItem>
                <SelectItem value="86400" className="h-7 text-[13px]">
                  {t('calls.filter.range24h')}
                </SelectItem>
                <SelectItem value="604800" className="h-7 text-[13px]">
                  {t('calls.filter.range7d')}
                </SelectItem>
                <SelectItem value="2592000" className="h-7 text-[13px]">
                  {t('calls.filter.range30d')}
                </SelectItem>
                <SelectItem value="0" className="h-7 text-[13px]">
                  {t('calls.filter.rangeAll')}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* 7. Conditional ghost reset button */}
          <AnimatePresence initial={false}>
            {hasActiveFilters ? (
              <motion.div
                key="calls-reset-btn"
                {...microMotionProps}
                className="inline-flex shrink-0"
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={loading}
                  data-calls-reset-btn="true"
                  onClick={onResetFilters}
                  className="h-7.5 shrink-0 rounded-lg px-2 text-[13px] text-[#475569] hover:text-[#0f172a] dark:text-ink-2 dark:hover:text-foreground"
                >
                  <ArrowCounterClockwise className="size-3.5" />
                  {t('calls.filter.reset')}
                </Button>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>

        {/* Right group: Auto-refresh switch + conditional manual refresh + divider + ghost-danger clear */}
        <div className="flex shrink-0 items-center gap-2">
          <div className="flex items-center gap-1.5">
            <DesktopSwitch
              checked={autoRefresh}
              onCheckedChange={onAutoRefreshChange}
              ariaLabel={t('calls.filter.autoRefreshAria')}
            />
            <span className="text-[0.75rem] font-medium text-ink-2 select-none">
              {t('calls.filter.autoRefreshLabel')}
            </span>
          </div>

          <AnimatePresence initial={false}>
            {!autoRefresh ? (
              <motion.div
                key="calls-refresh-btn"
                {...microMotionProps}
                className="inline-flex shrink-0"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loading}
                  aria-label={t('calls.filter.refresh')}
                  title={t('calls.filter.refresh')}
                  data-calls-refresh-btn="true"
                  onClick={onManualRefresh}
                  className="size-7.5 rounded-lg px-0"
                >
                  <ArrowsClockwise className={cn('size-3.5', loading && 'animate-spin')} />
                </Button>
              </motion.div>
            ) : null}
          </AnimatePresence>

          <span className="h-3.5 w-px bg-border" aria-hidden="true" />
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={total === 0 || clearing}
            data-calls-clear-btn="true"
            onClick={onOpenClearDialog}
            className="h-7.5 rounded-lg px-2 text-[13px] text-destructive/85 hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash className="size-3.5" />
            {t('calls.filter.clearLogs')}
          </Button>
        </div>
      </div>
    </div>
  );
}
