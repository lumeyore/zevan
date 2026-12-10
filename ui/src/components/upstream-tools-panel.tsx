import {
  ArrowsClockwise,
  CaretRight,
  Check,
  Lightning,
  MagnifyingGlass,
  Play,
  SlidersHorizontal,
  Trash,
  X,
} from '@phosphor-icons/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tooltip } from '@/components/motion/tooltip';
import {
  PinnedDirectBadge,
  PinToolRowButton,
  useGlobalPinToggle,
} from '@/components/pin-tool-controls';
import {
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  ToolSchemaParamsList,
} from '@/components/tool-schema-params';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type {
  ProjectScope,
  ServiceOverridesListResponse,
  UpstreamDetail,
  UpstreamToolItem,
} from '@/lib/api';
import { useCacheProtectionState } from '@/lib/cache-protection';
import {
  formatOverrideSourceLabel,
  formatTokensK,
  formatTokensTooltip,
  TOOL_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { formatPinToolId, isToolAlwaysLoad } from '@/lib/pinned-tools-api';
import {
  countToolFilterBuckets,
  evaluateZeroCallTrimEligibility,
  filterAndSortUpstreamTools,
  type ToolFilterMode,
  type ToolSortMode,
} from '@/lib/tool-trim';
import { cn } from '@/lib/utils';

export { resolveToolAnnotationBadges, type ToolAnnotationBadge };

interface UpstreamToolRowProps {
  tool: UpstreamToolItem;
  isEnabled: boolean;
  isExpanded: boolean;
  isTesting: boolean;
  serviceDisabled: boolean;
  showPinState?: boolean;
  pinBusy?: boolean;
  onToggleExpand: (toolName: string) => void;
  onOpenOverride: (tool: UpstreamToolItem) => void;
  onOpenPlayground: (tool: UpstreamToolItem) => void;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onTogglePin?: (toolName: string, nextPinned: boolean) => void;
}

/** Render a single tool row with expandable description and input schema */
const UpstreamToolRow = memo(function UpstreamToolRow({
  tool,
  isEnabled,
  isExpanded,
  isTesting,
  serviceDisabled,
  showPinState = false,
  pinBusy = false,
  onToggleExpand,
  onOpenOverride,
  onOpenPlayground,
  onToggleTool,
  onTogglePin,
}: UpstreamToolRowProps) {
  const { t, plural } = useI18n();
  const isProjectDisabled = Boolean(tool.projectDisabled);
  const isEffectivelyActive = isEnabled && !isProjectDisabled;
  const hasOverride = Boolean(tool.overrideSource && tool.overrideSource !== 'upstream');
  const toolTokens = tool.estimatedTokens ?? 0;
  const isHighTokenTool = isEffectivelyActive && toolTokens >= TOOL_TOKEN_WARN_THRESHOLD;
  const displayDescription = (tool.effectiveDescription ?? tool.description ?? '').trim();

  const testBtn = (
    <button
      type="button"
      disabled={serviceDisabled}
      onClick={(e) => {
        e.stopPropagation();
        onOpenPlayground(tool);
      }}
      className={cn(
        'inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium transition-colors disabled:opacity-40 cursor-pointer select-none',
        isTesting
          ? 'bg-primary text-primary-foreground'
          : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
      )}
    >
      <Play weight="fill" className="size-2.5 translate-x-[0.5px]" />
      <span>{t('upstreams.tools.testBtn')}</span>
    </button>
  );

  return (
    <div
      className={cn(
        'group/tool transition-colors',
        isTesting
          ? 'bg-indigo-500/[0.06] dark:bg-indigo-400/[0.08]'
          : !isEnabled && 'bg-card-subtle/40',
      )}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onClick={() => onToggleExpand(tool.originalName)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleExpand(tool.originalName);
          }
        }}
        className="flex items-center justify-between gap-4 px-3.5 py-3 transition-colors hover:bg-card-subtle/70 focus-visible:outline-none focus-visible:bg-card-subtle cursor-pointer"
      >
        <div
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2.5 transition-opacity',
            !isEffectivelyActive && 'opacity-50',
          )}
        >
          <CaretRight
            weight="bold"
            className={cn(
              'size-3 shrink-0 text-ink-3 transition-transform duration-150',
              isExpanded && 'rotate-90 text-foreground',
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-mono text-[0.78125rem] font-semibold text-foreground">
                {tool.originalName}
              </span>
              {showPinState && tool.pinned && <PinnedDirectBadge />}
              {isProjectDisabled && (
                <span
                  title={t('upstreams.tools.projectDisabledTip')}
                  className="inline-flex shrink-0 items-center rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300 select-none"
                >
                  {t('upstreams.tools.projectDisabledBadge')}
                </span>
              )}
              {resolveToolAnnotationBadges(tool.annotations).map((badge) => (
                <span key={badge.key} title={badge.title} className={badge.className}>
                  {badge.label}
                </span>
              ))}
              {hasOverride && (
                <span
                  title={
                    tool.effectiveName
                      ? t('upstreams.tools.overrideWithExposed', {
                          source: formatOverrideSourceLabel(tool.overrideSource),
                          name: tool.effectiveName,
                        })
                      : formatOverrideSourceLabel(tool.overrideSource)
                  }
                  className="inline-flex shrink-0 items-center rounded-[5px] border border-sky-500/30 bg-sky-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-sky-700 dark:border-sky-400/30 dark:bg-sky-400/15 dark:text-sky-300 select-none"
                >
                  {t('upstreams.tools.customizedBadge')}
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.6875rem] tabular-nums text-ink-3">
              <span
                title={formatTokensTooltip(toolTokens)}
                className={cn(
                  'font-mono',
                  isHighTokenTool && 'font-medium text-amber-700 dark:text-amber-300',
                )}
              >
                {formatTokensK(toolTokens)}
              </span>
              {tool.calls7d > 0 && (
                <>
                  <span aria-hidden="true" className="text-ink-3/60">
                    ·
                  </span>
                  <span>
                    {plural(
                      tool.calls7d,
                      {
                        one: t('upstreams.tools.calls7dOne'),
                        other: t('upstreams.tools.calls7dOther'),
                      },
                      { count: tool.calls7d },
                    )}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
        <div
          className="flex shrink-0 items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {showPinState && onTogglePin && (
            <PinToolRowButton
              pinned={Boolean(tool.pinned)}
              busy={pinBusy}
              onClick={() => onTogglePin(tool.originalName, !tool.pinned)}
            />
          )}
          <button
            type="button"
            title={
              hasOverride
                ? formatOverrideSourceLabel(tool.overrideSource)
                : t('upstreams.tools.customizeToolTip')
            }
            onClick={(e) => {
              e.stopPropagation();
              onOpenOverride(tool);
            }}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium transition-colors cursor-pointer select-none',
              hasOverride
                ? 'bg-sky-500/[0.08] text-sky-700 hover:bg-sky-500/[0.14] dark:text-sky-300'
                : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
            )}
          >
            {hasOverride ? (
              <span aria-hidden="true" className="size-[5px] shrink-0 rounded-full bg-sky-500" />
            ) : (
              <SlidersHorizontal className="size-3" />
            )}
            <span>{t('terms.customize')}</span>
          </button>
          {serviceDisabled ? (
            <Tooltip content={t('upstreams.tools.disabledTestTip')} side="top" sideOffset={6}>
              <span className="inline-flex">{testBtn}</span>
            </Tooltip>
          ) : (
            testBtn
          )}
          <DesktopSwitch
            checked={isEnabled}
            onCheckedChange={(checked) => onToggleTool(tool.originalName, checked)}
            ariaLabel={t('upstreams.tools.toggleAria', { name: tool.originalName })}
          />
        </div>
      </div>

      {isExpanded && (
        <div className="space-y-3 border-t border-border/60 bg-card-subtle/50 px-3.5 py-3.5 pl-9">
          {displayDescription && (
            <p className="text-[0.75rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
              {displayDescription}
            </p>
          )}

          {hasOverride && tool.effectiveName && (
            <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-ink-2">
              <span className="text-ink-3">{t('upstreams.tools.currentExposedName')}</span>
              <code className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-foreground">
                {tool.effectiveName}
              </code>
            </div>
          )}

          <ToolSchemaParamsList inputSchema={tool.inputSchema} />
        </div>
      )}
    </div>
  );
});

export interface UpstreamToolsPanelProps {
  detail?: Pick<
    UpstreamDetail,
    'name' | 'projectScope' | 'tools' | 'catalogFetchedAt' | 'definition'
  >;
  upstreamName?: string;
  projectScope?: ProjectScope;
  tools?: UpstreamToolItem[];
  catalogFetchedAt?: number | null;
  checkedTools: Record<string, boolean>;
  expandedTools: Record<string, boolean>;
  toolSearch: string;
  toolSyncState: 'idle' | 'saving' | 'saved';
  hasPendingToolSave: boolean;
  serviceOverrides: ServiceOverridesListResponse | null;
  testingToolName: string | null;
  serviceDisabled?: boolean;
  onToolSearchChange: (value: string) => void;
  onToggleExpand: (toolName: string) => void;
  onOpenOverride: (tool: UpstreamToolItem) => void;
  onOpenPlayground: (tool: UpstreamToolItem) => void;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onBulkToggleTools: (enableAll: boolean) => void;
  onDisableTools: (toolNames: string[]) => void;
  onRequestCleanOrphaned: () => void;
  onTestConnection: () => void;
  onPinnedChanged?: () => void;
}

/** Resolve localized sort mode label */
function getSortLabel(mode: ToolSortMode): string {
  if (mode === 'tokens_desc') return translate('upstreams.tools.sortTokens');
  if (mode === 'calls_desc') return translate('upstreams.tools.sortCalls');
  return translate('upstreams.tools.sortDefault');
}

const NEXT_SORT_MODE: Record<ToolSortMode, ToolSortMode> = {
  default: 'tokens_desc',
  tokens_desc: 'calls_desc',
  calls_desc: 'default',
};

const TOOL_VIRTUALIZE_THRESHOLD = 50;

/** Render service detail tool filters, trimming controls, and virtualized tool list */
export function UpstreamToolsPanel({
  detail,
  upstreamName: upstreamNameProp,
  projectScope: projectScopeProp,
  tools: toolsProp,
  catalogFetchedAt: catalogFetchedAtProp,
  checkedTools,
  expandedTools,
  toolSearch,
  toolSyncState,
  hasPendingToolSave,
  serviceOverrides,
  testingToolName,
  serviceDisabled: serviceDisabledProp,
  onToolSearchChange,
  onToggleExpand,
  onOpenOverride,
  onOpenPlayground,
  onToggleTool,
  onBulkToggleTools,
  onDisableTools,
  onRequestCleanOrphaned,
  onTestConnection,
  onPinnedChanged,
}: UpstreamToolsPanelProps) {
  const upstreamName = upstreamNameProp ?? detail?.name;
  const projectScope = projectScopeProp ?? detail?.projectScope;
  const tools = toolsProp ?? detail?.tools ?? [];
  const catalogFetchedAt = catalogFetchedAtProp ?? detail?.catalogFetchedAt;
  const serviceDisabled = serviceDisabledProp ?? detail?.definition.enabled === false;
  const { t, plural } = useI18n();
  const { onDemandToolDiscovery, onDemandToolThreshold } = useCacheProtectionState();
  const { pinningTools, toggleGlobalPin } = useGlobalPinToggle(onPinnedChanged);
  const foldableToolsCount = useMemo(
    () =>
      tools.filter((tool) => Boolean(checkedTools[tool.originalName]) && !isToolAlwaysLoad(tool))
        .length,
    [tools, checkedTools],
  );
  const canShowGlobalPins =
    Boolean(upstreamName) &&
    onDemandToolDiscovery &&
    projectScope?.mode === 'all' &&
    foldableToolsCount > onDemandToolThreshold;
  const handleTogglePin = useCallback(
    (toolName: string, nextPinned: boolean) => {
      if (!upstreamName) return;
      void toggleGlobalPin(upstreamName, toolName, nextPinned);
    },
    [upstreamName, toggleGlobalPin],
  );
  const rowOnTogglePin = canShowGlobalPins ? handleTogglePin : undefined;
  const [filterMode, setFilterMode] = useState<ToolFilterMode>('all');
  const [sortMode, setSortMode] = useState<ToolSortMode>('default');
  const [confirmTrimOpen, setConfirmTrimOpen] = useState(false);
  const virtualScrollRef = useRef<HTMLDivElement | null>(null);

  const buckets = useMemo(() => countToolFilterBuckets(tools, checkedTools), [tools, checkedTools]);
  const zeroCallTrim = useMemo(
    () =>
      evaluateZeroCallTrimEligibility({
        tools,
        catalogFetchedAt,
        enabledMap: checkedTools,
      }),
    [tools, catalogFetchedAt, checkedTools],
  );

  // Pass raw tool object reference alongside primitive isEnabled to keep UpstreamToolRow React.memo hits high
  const unusedEnabledMap = filterMode === 'unused' ? checkedTools : undefined;
  const filteredTools = useMemo(
    () =>
      filterAndSortUpstreamTools(tools, {
        query: toolSearch,
        filter: filterMode,
        sort: sortMode,
        enabledMap: unusedEnabledMap,
      }),
    [tools, toolSearch, filterMode, sortMode, unusedEnabledMap],
  );

  const shouldVirtualize = filteredTools.length > TOOL_VIRTUALIZE_THRESHOLD;
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? filteredTools.length : 0,
    getScrollElement: () => virtualScrollRef.current,
    estimateSize: () => 62,
    overscan: 8,
    getItemKey: (index) => filteredTools[index]?.originalName ?? index,
  });

  const totalToolsCount = tools.length;
  const enabledToolsCount = useMemo(
    () => tools.filter((t) => Boolean(checkedTools[t.originalName])).length,
    [tools, checkedTools],
  );

  if (totalToolsCount === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-[9px] border border-border bg-card-subtle/40 py-12 text-center">
        <div className="text-[0.78125rem] text-ink-3">
          {serviceDisabled
            ? t('upstreams.tools.emptyDisabled')
            : t('upstreams.tools.emptyUnprobed')}
        </div>
        {!serviceDisabled && (
          <Button type="button" variant="outline" size="xs" onClick={onTestConnection}>
            <Lightning weight="regular" className="size-3.5" />
            {t('upstreams.tools.testConnection')}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="relative min-w-[116px] max-w-[204px] flex-1">
          <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
          <Input
            value={toolSearch}
            onChange={(e) => onToolSearchChange(e.target.value)}
            placeholder={t('upstreams.tools.searchPlaceholder')}
            aria-label={t('upstreams.tools.searchAria')}
            className={cn('h-7.5 w-full bg-card pl-7.5 text-[0.75rem]', toolSearch && 'pr-7')}
          />
          {toolSearch && (
            <button
              type="button"
              aria-label={t('upstreams.tools.clearSearchAria')}
              onClick={() => onToolSearchChange('')}
              className="absolute right-1.5 top-1.5 inline-flex size-4.5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-[7px]"
            >
              <X className="size-3" />
            </button>
          )}
        </div>

        <div
          role="tablist"
          aria-label={t('upstreams.tools.filterAria')}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.6875rem]"
        >
          {(
            [
              { value: 'all', label: t('upstreams.tools.filterAll'), count: buckets.all },
              { value: 'heavy', label: t('upstreams.tools.filterHeavy'), count: buckets.heavy },
              {
                value: 'unused',
                label: t('upstreams.tools.filterUnused'),
                count: buckets.unused,
              },
            ] as const
          ).map((seg) => {
            const active = filterMode === seg.value;
            return (
              <button
                key={seg.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilterMode(seg.value)}
                className={cn(
                  'whitespace-nowrap rounded-[5px] border px-1.5 py-0.5 tabular-nums transition-colors cursor-pointer',
                  active
                    ? 'border-border/70 bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)] dark:border-white/[0.12] dark:bg-[#242730] dark:text-[#f4f5f7]'
                    : 'border-transparent text-ink-2 hover:text-foreground',
                )}
              >
                {seg.label}
                {seg.value !== 'all' && seg.count > 0 && (
                  <span className="ml-1 text-ink-3">{seg.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setSortMode((prev) => NEXT_SORT_MODE[prev])}
          className={cn(
            'inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[7px] border px-1.5 text-[0.6875rem] font-medium transition-colors cursor-pointer',
            sortMode !== 'default'
              ? 'border-border-strong bg-card text-foreground'
              : 'border-border bg-card text-ink-2 hover:border-border-strong hover:text-foreground',
          )}
        >
          {getSortLabel(sortMode)}
        </button>

        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
          {toolSyncState === 'saving' && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border border-border bg-card px-2 py-0.5 text-[0.6875rem] font-medium text-ink-2">
              <ArrowsClockwise className="size-3 animate-spin" />
              {t('upstreams.tools.syncing')}
            </span>
          )}
          {toolSyncState === 'saved' && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] bg-status-soft px-2 py-0.5 text-[0.6875rem] font-medium text-status-ink">
              <Check weight="bold" className="size-3" />
              {t('upstreams.tools.autoSaved')}
            </span>
          )}
          {zeroCallTrim.eligible ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setConfirmTrimOpen(true)}
              className="h-7 whitespace-nowrap rounded-[6px] px-1.5 text-[0.6875rem] tabular-nums"
            >
              {t('upstreams.tools.disableUnused', { count: zeroCallTrim.zeroCallTools.length })}
            </Button>
          ) : (
            filterMode === 'unused' &&
            zeroCallTrim.hasUnusedPendingGate && (
              <span className="inline-flex items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled
                  className="h-7 whitespace-nowrap rounded-[6px] px-1.5 text-[0.6875rem] tabular-nums"
                >
                  {t('upstreams.tools.disableUnused', { count: zeroCallTrim.zeroCallTools.length })}
                </Button>
                <InfoTooltip
                  ariaLabel={t('upstreams.tools.coldStartTipAria')}
                  side="top"
                  className="mr-1 after:-inset-y-2 after:-inset-x-1.5"
                  content={t('upstreams.tools.coldStartTip')}
                />
              </span>
            )
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={enabledToolsCount === totalToolsCount && !hasPendingToolSave}
            onClick={() => onBulkToggleTools(true)}
            className="h-7 whitespace-nowrap rounded-[6px] px-1.5 text-[0.6875rem]"
          >
            {t('upstreams.tools.enableAll')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={enabledToolsCount === 0 && !hasPendingToolSave}
            onClick={() => onBulkToggleTools(false)}
            className="h-7 whitespace-nowrap rounded-[6px] px-1.5 text-[0.6875rem]"
          >
            {t('upstreams.tools.disableAll')}
          </Button>
        </div>
      </div>

      {serviceOverrides && serviceOverrides.orphanedCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-[0.71875rem] text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/[0.10] dark:text-amber-300">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            {plural(
              serviceOverrides.orphanedCount,
              {
                one: t('upstreams.tools.orphanedBannerOne'),
                other: t('upstreams.tools.orphanedBannerOther'),
              },
              { count: serviceOverrides.orphanedCount },
            )}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onRequestCleanOrphaned}
            className="h-6 rounded-[6px] border-amber-500/35 bg-card px-2 text-[0.6875rem] text-amber-900 hover:bg-surface-hover dark:text-amber-200"
          >
            <Trash className="size-3" />
            {t('upstreams.tools.cleanOrphanedBtn')}
          </Button>
        </div>
      )}

      <div className="overflow-hidden rounded-[9px] border border-border bg-card">
        {filteredTools.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <div className="text-[0.75rem] text-ink-3">{t('upstreams.tools.noMatches')}</div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                onToolSearchChange('');
                setFilterMode('all');
                setSortMode('default');
              }}
              className="rounded-[6px]"
            >
              {t('upstreams.tools.resetFilters')}
            </Button>
          </div>
        ) : shouldVirtualize ? (
          <div ref={virtualScrollRef} className="max-h-[68vh] overflow-y-auto">
            <div
              className="relative w-full"
              style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
            >
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const t = filteredTools[vRow.index];
                if (!t) return null;
                return (
                  <div
                    key={vRow.key}
                    data-index={vRow.index}
                    ref={rowVirtualizer.measureElement}
                    className={cn(
                      'absolute top-0 left-0 w-full',
                      vRow.index > 0 && 'border-t border-border',
                    )}
                    style={{ transform: `translateY(${vRow.start}px)` }}
                  >
                    <UpstreamToolRow
                      tool={t}
                      isEnabled={Boolean(checkedTools[t.originalName])}
                      isExpanded={Boolean(expandedTools[t.originalName])}
                      isTesting={testingToolName === t.originalName}
                      serviceDisabled={serviceDisabled}
                      showPinState={canShowGlobalPins && !isToolAlwaysLoad(t)}
                      pinBusy={Boolean(
                        upstreamName && pinningTools[formatPinToolId(upstreamName, t.originalName)],
                      )}
                      onToggleExpand={onToggleExpand}
                      onOpenOverride={onOpenOverride}
                      onOpenPlayground={onOpenPlayground}
                      onToggleTool={onToggleTool}
                      onTogglePin={rowOnTogglePin}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {filteredTools.map((t) => (
              <UpstreamToolRow
                key={t.originalName}
                tool={t}
                isEnabled={Boolean(checkedTools[t.originalName])}
                isExpanded={Boolean(expandedTools[t.originalName])}
                isTesting={testingToolName === t.originalName}
                serviceDisabled={serviceDisabled}
                showPinState={canShowGlobalPins && !isToolAlwaysLoad(t)}
                pinBusy={Boolean(
                  upstreamName && pinningTools[formatPinToolId(upstreamName, t.originalName)],
                )}
                onToggleExpand={onToggleExpand}
                onOpenOverride={onOpenOverride}
                onOpenPlayground={onOpenPlayground}
                onToggleTool={onToggleTool}
                onTogglePin={rowOnTogglePin}
              />
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmTrimOpen}
        onOpenChange={setConfirmTrimOpen}
        title={plural(
          zeroCallTrim.zeroCallTools.length,
          {
            one: t('upstreams.tools.confirmTrimTitleOne'),
            other: t('upstreams.tools.confirmTrimTitleOther'),
          },
          { count: zeroCallTrim.zeroCallTools.length },
        )}
        description={t('upstreams.tools.confirmTrimDesc', {
          kept: zeroCallTrim.keptCount,
          disabled: zeroCallTrim.zeroCallTools.length,
          from: formatTokensK(zeroCallTrim.currentTokens),
          to: formatTokensK(zeroCallTrim.afterTokens),
          saved: formatTokensK(zeroCallTrim.savedTokens),
        })}
        confirmText={t('upstreams.tools.confirmDisableBtn')}
        destructive={false}
        onConfirm={() => {
          onDisableTools(zeroCallTrim.zeroCallTools);
          setConfirmTrimOpen(false);
        }}
      />
    </div>
  );
}
