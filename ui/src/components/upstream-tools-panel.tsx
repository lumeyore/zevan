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
import { memo, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tooltip } from '@/components/motion/tooltip';
import {
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  ToolSchemaParamsList,
} from '@/components/tool-schema-params';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ServiceOverridesListResponse, UpstreamToolItem } from '@/lib/api';
import {
  formatOverrideSourceLabel,
  formatTokensK,
  formatTokensTooltip,
  TOOL_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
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
  onToggleExpand: (toolName: string) => void;
  onOpenOverride: (tool: UpstreamToolItem) => void;
  onOpenPlayground: (tool: UpstreamToolItem) => void;
  onToggleTool: (toolName: string, checked: boolean) => void;
}

/** 渲染单个工具行及展开后的完整描述与入参 Schema 面板 */
const UpstreamToolRow = memo(function UpstreamToolRow({
  tool: t,
  isEnabled,
  isExpanded,
  isTesting,
  serviceDisabled,
  onToggleExpand,
  onOpenOverride,
  onOpenPlayground,
  onToggleTool,
}: UpstreamToolRowProps) {
  const isProjectDisabled = Boolean(t.projectDisabled);
  const isEffectivelyActive = isEnabled && !isProjectDisabled;
  const hasOverride = Boolean(t.overrideSource && t.overrideSource !== 'upstream');
  const toolTokens = t.estimatedTokens ?? 0;
  const isHighTokenTool = isEffectivelyActive && toolTokens >= TOOL_TOKEN_WARN_THRESHOLD;
  const displayDescription = (t.effectiveDescription ?? t.description ?? '').trim();

  const testBtn = (
    <button
      type="button"
      disabled={serviceDisabled}
      onClick={(e) => {
        e.stopPropagation();
        onOpenPlayground(t);
      }}
      className={cn(
        'inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium transition-colors disabled:opacity-40 cursor-pointer select-none',
        isTesting
          ? 'bg-primary text-primary-foreground'
          : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
      )}
    >
      <Play weight="fill" className="size-2.5 translate-x-[0.5px]" />
      <span>测试</span>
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
        onClick={() => onToggleExpand(t.originalName)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleExpand(t.originalName);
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
                {t.originalName}
              </span>
              {isProjectDisabled && (
                <span
                  title="已在项目管理中禁用该工具，不计入该项目暴露工具与上下文估算"
                  className="inline-flex shrink-0 items-center rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300 select-none"
                >
                  项目已禁用
                </span>
              )}
              {resolveToolAnnotationBadges(t.annotations).map((badge) => (
                <span key={badge.key} title={badge.title} className={badge.className}>
                  {badge.label}
                </span>
              ))}
              {hasOverride && (
                <span
                  title={
                    t.effectiveName
                      ? `${formatOverrideSourceLabel(t.overrideSource)} · 暴露名 ${t.effectiveName}`
                      : formatOverrideSourceLabel(t.overrideSource)
                  }
                  className="inline-flex shrink-0 items-center rounded-[5px] border border-sky-500/30 bg-sky-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-sky-700 dark:border-sky-400/30 dark:bg-sky-400/15 dark:text-sky-300 select-none"
                >
                  已自定义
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
              <span aria-hidden="true" className="text-ink-3/60">
                ·
              </span>
              <span>7天 {t.calls7d} 次</span>
            </div>
          </div>
        </div>
        <div
          className="flex shrink-0 items-center gap-1.5"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            title={hasOverride ? formatOverrideSourceLabel(t.overrideSource) : '自定义工具定义'}
            onClick={(e) => {
              e.stopPropagation();
              onOpenOverride(t);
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
            <span>自定义</span>
          </button>
          {serviceDisabled ? (
            <Tooltip content="当前服务已停用，请先启用服务后再试运行工具" side="top" sideOffset={6}>
              <span className="inline-flex">{testBtn}</span>
            </Tooltip>
          ) : (
            testBtn
          )}
          <DesktopSwitch
            checked={isEnabled}
            onCheckedChange={(checked) => onToggleTool(t.originalName, checked)}
            ariaLabel={`切换工具 ${t.originalName} 启用状态`}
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

          {hasOverride && t.effectiveName && (
            <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-ink-2">
              <span className="text-ink-3">当前暴露名</span>
              <code className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-foreground">
                {t.effectiveName}
              </code>
            </div>
          )}

          <ToolSchemaParamsList inputSchema={t.inputSchema} />
        </div>
      )}
    </div>
  );
});

export interface UpstreamToolsPanelProps {
  tools: UpstreamToolItem[];
  catalogFetchedAt?: number | null;
  checkedTools: Record<string, boolean>;
  expandedTools: Record<string, boolean>;
  toolSearch: string;
  toolSyncState: 'idle' | 'saving' | 'saved';
  hasPendingToolSave: boolean;
  serviceOverrides: ServiceOverridesListResponse | null;
  testingToolName: string | null;
  serviceDisabled: boolean;
  onToolSearchChange: (value: string) => void;
  onToggleExpand: (toolName: string) => void;
  onOpenOverride: (tool: UpstreamToolItem) => void;
  onOpenPlayground: (tool: UpstreamToolItem) => void;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onBulkToggleTools: (enableAll: boolean) => void;
  onDisableTools: (toolNames: string[]) => void;
  onRequestCleanOrphaned: () => void;
  onTestConnection: () => void;
}

const SORT_LABELS: Record<ToolSortMode, string> = {
  default: '默认排序',
  tokens_desc: '按消耗 ↓',
  calls_desc: '按调用 ↓',
};

const NEXT_SORT_MODE: Record<ToolSortMode, ToolSortMode> = {
  default: 'tokens_desc',
  tokens_desc: 'calls_desc',
  calls_desc: 'default',
};

const TOOL_VIRTUALIZE_THRESHOLD = 50;

/** 渲染服务详情页的工具筛选、瘦身治理与虚拟化工具列表 */
export function UpstreamToolsPanel({
  tools,
  catalogFetchedAt,
  checkedTools,
  expandedTools,
  toolSearch,
  toolSyncState,
  hasPendingToolSave,
  serviceOverrides,
  testingToolName,
  serviceDisabled,
  onToolSearchChange,
  onToggleExpand,
  onOpenOverride,
  onOpenPlayground,
  onToggleTool,
  onBulkToggleTools,
  onDisableTools,
  onRequestCleanOrphaned,
  onTestConnection,
}: UpstreamToolsPanelProps) {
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

  // 透传原始 tool 对象引用，配合 isEnabled 原始值维持 UpstreamToolRow 的 React.memo 命中率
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
            ? '当前服务已停用，启用后可测试连接获取工具列表'
            : '尚未连接此服务，点击「测试连接」获取工具列表'}
        </div>
        {!serviceDisabled && (
          <Button type="button" variant="outline" size="xs" onClick={onTestConnection}>
            <Lightning weight="regular" className="size-3.5" />
            测试连接
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <div className="relative min-w-[9.5rem] w-40 @2xl:w-48">
            <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
            <Input
              value={toolSearch}
              onChange={(e) => onToolSearchChange(e.target.value)}
              placeholder="搜索工具名或描述…"
              aria-label="搜索工具"
              className={cn('h-7.5 w-full bg-card pl-7.5 text-[0.75rem]', toolSearch && 'pr-7')}
            />
            {toolSearch && (
              <button
                type="button"
                aria-label="清空工具搜索"
                onClick={() => onToolSearchChange('')}
                className="absolute right-1.5 top-1.5 inline-flex size-4.5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-[7px]"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          <div
            role="tablist"
            aria-label="工具状态筛选"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.6875rem]"
          >
            {(
              [
                { value: 'all', label: '全部', count: buckets.all },
                { value: 'heavy', label: '高开销', count: buckets.heavy },
                { value: 'unused', label: '零调用', count: buckets.unused },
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
                    'rounded-[5px] border px-2 py-0.5 tabular-nums transition-colors cursor-pointer',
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
              'inline-flex h-7 shrink-0 items-center rounded-[7px] border px-2 text-[0.6875rem] font-medium transition-colors cursor-pointer',
              sortMode !== 'default'
                ? 'border-border-strong bg-card text-foreground'
                : 'border-border bg-card text-ink-2 hover:border-border-strong hover:text-foreground',
            )}
          >
            {SORT_LABELS[sortMode]}
          </button>
        </div>

        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
          {toolSyncState === 'saving' && (
            <span className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-card px-2 py-0.5 text-[0.6875rem] font-medium text-ink-2">
              <ArrowsClockwise className="size-3 animate-spin" />
              同步中…
            </span>
          )}
          {toolSyncState === 'saved' && (
            <span className="inline-flex items-center gap-1 rounded-[6px] bg-status-soft px-2 py-0.5 text-[0.6875rem] font-medium text-status-ink">
              <Check weight="bold" className="size-3" />
              已自动保存
            </span>
          )}
          {zeroCallTrim.eligible ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setConfirmTrimOpen(true)}
              className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
            >
              停用零调用 ({zeroCallTrim.zeroCallTools.length})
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
                  className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
                >
                  停用零调用 ({zeroCallTrim.zeroCallTools.length})
                </Button>
                <InfoTooltip
                  ariaLabel="停用零调用冷启动保护说明"
                  side="top"
                  className="mr-1 after:-inset-y-2 after:-inset-x-1.5"
                  content="积累 10 次以上调用或运行满 24 小时后可一键停用零调用工具"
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
            className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
          >
            全部启用
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={enabledToolsCount === 0 && !hasPendingToolSave}
            onClick={() => onBulkToggleTools(false)}
            className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
          >
            全部停用
          </Button>
        </div>
      </div>

      {serviceOverrides && serviceOverrides.orphanedCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-[0.71875rem] text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/[0.10] dark:text-amber-300">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            检测到 {serviceOverrides.orphanedCount} 条已失效的工具自定义配置
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onRequestCleanOrphaned}
            className="h-6 rounded-[6px] border-amber-500/35 bg-card px-2 text-[0.6875rem] text-amber-900 hover:bg-surface-hover dark:text-amber-200"
          >
            <Trash className="size-3" />
            清理失效自定义
          </Button>
        </div>
      )}

      <div className="overflow-hidden rounded-[9px] border border-border bg-card">
        {filteredTools.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <div className="text-[0.75rem] text-ink-3">当前筛选条件下无匹配工具</div>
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
              重置筛选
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
                      onToggleExpand={onToggleExpand}
                      onOpenOverride={onOpenOverride}
                      onOpenPlayground={onOpenPlayground}
                      onToggleTool={onToggleTool}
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
                onToggleExpand={onToggleExpand}
                onOpenOverride={onOpenOverride}
                onOpenPlayground={onOpenPlayground}
                onToggleTool={onToggleTool}
              />
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmTrimOpen}
        onOpenChange={setConfirmTrimOpen}
        title={`停用 ${zeroCallTrim.zeroCallTools.length} 个零调用工具`}
        description={`将保留 ${zeroCallTrim.keptCount} 个近 7 天活跃工具，停用 ${zeroCallTrim.zeroCallTools.length} 个零调用工具；该服务上下文占用预计从 ${formatTokensK(zeroCallTrim.currentTokens)} 降至 ${formatTokensK(zeroCallTrim.afterTokens)}（节省 ${formatTokensK(zeroCallTrim.savedTokens)}）。`}
        confirmText="确认停用"
        destructive={false}
        onConfirm={() => {
          onDisableTools(zeroCallTrim.zeroCallTools);
          setConfirmTrimOpen(false);
        }}
      />
    </div>
  );
}
