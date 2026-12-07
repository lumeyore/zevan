import {
  CaretRight,
  Lightning,
  MagnifyingGlass,
  Play,
  Plus,
  SlidersHorizontal,
} from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { DesktopSwitch } from '@/components/desktop-switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { ProjectInstructionsCard } from '@/components/project-form-dialogs';
import { resolveToolAnnotationBadges, ToolSchemaParamsList } from '@/components/tool-schema-params';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { UpstreamIcon } from '@/components/upstream-icon';
import type { PreviewToolItem, ViewPreview } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import {
  formatOverrideSourceLabel,
  formatTokensK,
  formatTokensTooltip,
  TOOL_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import type { GroupedPreviewToolSet, ProjectExclusiveServicesSummary } from '@/lib/project-helpers';
import { cn } from '@/lib/utils';

export interface ProjectToolsTabProps {
  projectId: string;
  preview: ViewPreview | null;
  previewAgent: string;
  previewAgentOptions: Array<{ value: string; label: string }>;
  previewSearch: string;
  groupedPreviewTools: GroupedPreviewToolSet[];
  collapsedGroups: Record<string, boolean>;
  expandedPreviewTools: Record<string, boolean>;
  togglingToolKeys: Record<string, boolean>;
  totalEnabledTools: number;
  totalEnabledPreviewTokens: number;
  knownProjectUpstreams: Set<string>;
  exclusiveSummary: ProjectExclusiveServicesSummary;
  projectUpstreamCount: number;
  hasEnabledUpstreams: boolean;
  batchTestingUnprobed: boolean;
  reduceMotion: boolean;
  testingToolKey?: string | null;
  disabledUpstreams?: ReadonlySet<string>;
  onPreviewAgentChange: (nextAgent: string) => void;
  onPreviewSearchChange: (nextSearch: string) => void;
  onToggleGroup: (upstream: string) => void;
  onToggleExpandTool: (exposedName: string) => void;
  onToggleProjectTool: (toolKey: string, exposedName: string, nextEnabled: boolean) => void;
  onOpenOverride?: (tool: PreviewToolItem) => void;
  onOpenPlayground?: (tool: PreviewToolItem) => void;
  onBatchTestUnprobed: (names: string[]) => void;
  onOpenAddUpstream: () => void;
}

/** 渲染项目详情「暴露工具」页签内容 */
export function ProjectToolsTab({
  projectId,
  preview,
  previewAgent,
  previewAgentOptions,
  previewSearch,
  groupedPreviewTools,
  collapsedGroups,
  expandedPreviewTools,
  togglingToolKeys,
  totalEnabledTools,
  totalEnabledPreviewTokens,
  knownProjectUpstreams,
  exclusiveSummary,
  projectUpstreamCount,
  hasEnabledUpstreams,
  batchTestingUnprobed,
  reduceMotion,
  testingToolKey = null,
  disabledUpstreams,
  onPreviewAgentChange,
  onPreviewSearchChange,
  onToggleGroup,
  onToggleExpandTool,
  onToggleProjectTool,
  onOpenOverride,
  onOpenPlayground,
  onBatchTestUnprobed,
  onOpenAddUpstream,
}: ProjectToolsTabProps) {
  return (
    <>
      {((preview && preview.tools.length > 0) ||
        previewAgent !== 'all' ||
        previewSearch.trim().length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {preview && preview.tools.length > 0 && (
              <>
                <span className="text-[0.75rem] font-medium tabular-nums text-ink-2">
                  {totalEnabledTools} / {preview.tools.length} 启用
                </span>
                <span
                  title={formatTokensTooltip(totalEnabledPreviewTokens, '当前预览已启用工具约')}
                  className="rounded-[5px] border border-border bg-card-subtle px-2 py-0.5 font-mono text-[0.6875rem] font-medium tabular-nums text-ink-2"
                >
                  {formatTokensK(totalEnabledPreviewTokens)}
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Select value={previewAgent} onValueChange={onPreviewAgentChange}>
              <SelectTrigger
                aria-label="切换客户端预览视角"
                className="h-8 min-w-[11.5rem] rounded-[8px] bg-card px-2.5 text-[0.75rem]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72 overflow-y-auto">
                <SelectItem value="all">全部（不限客户端）</SelectItem>
                {previewAgentOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="relative">
              <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
              <Input
                value={previewSearch}
                onChange={(e) => onPreviewSearchChange(e.target.value)}
                placeholder="搜索工具或 MCP…"
                className="w-56 pl-8"
              />
            </div>
          </div>
        </div>
      )}

      {preview?.instructions?.trim() && (
        <ProjectInstructionsCard
          key={projectId}
          instructions={preview.instructions}
          knownUpstreams={knownProjectUpstreams}
        />
      )}

      {groupedPreviewTools.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-12 text-center">
          {(preview?.tools.length ?? 0) === 0 ? (
            exclusiveSummary.unprobedNames.length > 0 ? (
              <>
                <p className="text-[0.8125rem] font-medium text-foreground">
                  {exclusiveSummary.unprobedNames.length} 项服务待连接，连接后可查看暴露工具
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={batchTestingUnprobed}
                  onClick={() => onBatchTestUnprobed(exclusiveSummary.unprobedNames)}
                >
                  <Lightning weight="regular" className="size-3.5" />
                  {batchTestingUnprobed
                    ? '批量测试中…'
                    : `测试待连接 (${exclusiveSummary.unprobedNames.length})`}
                </Button>
              </>
            ) : projectUpstreamCount === 0 ? (
              <>
                <p className="text-[0.78125rem] text-ink-3">暂无专属服务，添加并连接后可查看工具</p>
                <Button type="button" size="xs" onClick={onOpenAddUpstream}>
                  <Plus weight="bold" className="size-3" />
                  添加专属服务
                </Button>
              </>
            ) : !hasEnabledUpstreams ? (
              <p className="text-[0.78125rem] text-ink-3">专属服务已停用，启用后可查看工具</p>
            ) : (
              <p className="text-[0.78125rem] text-ink-3">暂无暴露工具</p>
            )
          ) : (
            <>
              <p className="text-[0.78125rem] text-ink-3">无匹配工具</p>
              {previewSearch.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onPreviewSearchChange('')}
                >
                  清空搜索
                </Button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {groupedPreviewTools.map((group) => {
            const isOpen = !collapsedGroups[group.upstream];
            return (
              <div
                key={group.upstream}
                className="overflow-hidden rounded-[10px] border border-border bg-card"
              >
                <button
                  type="button"
                  onClick={() => onToggleGroup(group.upstream)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-card-subtle/75 cursor-pointer select-none"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CaretRight
                      weight="bold"
                      className={cn(
                        'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
                        isOpen && 'rotate-90 text-foreground',
                      )}
                    />
                    <UpstreamIcon icon={group.icon} size="xs" />
                    <span className="truncate text-[0.8125rem] font-semibold text-foreground">
                      {group.upstream}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      title={formatTokensTooltip(group.enabledTokens)}
                      className="font-mono text-[0.6875rem] tabular-nums text-ink-3"
                    >
                      {formatTokensK(group.enabledTokens)}
                    </span>
                    <span className="rounded-[5px] bg-secondary/80 px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-ink-2">
                      {group.enabledCount} / {group.totalCount}
                    </span>
                  </div>
                </button>

                <AnimatePresence initial={false}>
                  {isOpen && (
                    <motion.div
                      initial={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
                      transition={
                        reduceMotion ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT }
                      }
                      className="overflow-hidden border-t border-border"
                    >
                      <div className="divide-y divide-border">
                        {group.tools.map((t) => {
                          const toolKey = t.toolKey || `${t.upstream}::${t.originalName}`;
                          const scopedToolKey = `${t.definedIn}/${t.upstream}::${t.originalName}`;
                          const isEnabled = t.enabled !== false;
                          const isExpanded = Boolean(expandedPreviewTools[t.exposedName]);
                          const isTesting = testingToolKey === scopedToolKey;
                          const serviceDisabled = Boolean(
                            disabledUpstreams?.has(`${t.definedIn}/${t.upstream}`),
                          );
                          const hasOverride = Boolean(
                            t.overrideSource && t.overrideSource !== 'upstream',
                          );
                          const displayDescription = (
                            t.effectiveDescription ??
                            t.description ??
                            ''
                          ).trim();
                          const toolTokens = t.estimatedTokens ?? 0;
                          const isHighTokenTool =
                            isEnabled && toolTokens >= TOOL_TOKEN_WARN_THRESHOLD;
                          const overrideLabel = formatOverrideSourceLabel(t.overrideSource);

                          const testBtn = (
                            <button
                              type="button"
                              disabled={serviceDisabled}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenPlayground?.(t);
                              }}
                              className={cn(
                                'inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-40 cursor-pointer select-none',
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
                              key={t.exposedName}
                              className={cn(
                                'transition-colors',
                                isTesting
                                  ? 'bg-indigo-500/[0.06] dark:bg-indigo-400/[0.08]'
                                  : !isEnabled && 'bg-card-subtle/35',
                              )}
                            >
                              <div
                                role="button"
                                tabIndex={0}
                                aria-expanded={isExpanded}
                                onClick={() => onToggleExpandTool(t.exposedName)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    onToggleExpandTool(t.exposedName);
                                  }
                                }}
                                className="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-card-subtle/70 focus-visible:outline-none focus-visible:bg-card-subtle cursor-pointer"
                              >
                                <div
                                  className={cn(
                                    'flex min-w-0 flex-1 items-center gap-2.5 transition-opacity',
                                    !isEnabled && 'opacity-50',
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
                                      {resolveToolAnnotationBadges(t.annotations).map((badge) => (
                                        <span
                                          key={badge.key}
                                          title={badge.title}
                                          className={badge.className}
                                        >
                                          {badge.label}
                                        </span>
                                      ))}
                                      {hasOverride && (
                                        <span
                                          title={
                                            t.effectiveName
                                              ? `${overrideLabel} · 暴露名 ${t.effectiveName}`
                                              : overrideLabel
                                          }
                                          className="inline-flex shrink-0 items-center rounded-[5px] border border-sky-500/30 bg-sky-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-sky-700 dark:border-sky-400/30 dark:bg-sky-400/15 dark:text-sky-300 select-none"
                                        >
                                          {overrideLabel}
                                        </span>
                                      )}
                                      {t.effectiveName && t.effectiveName !== t.exposedName && (
                                        <code className="truncate rounded-[4px] border border-border bg-card-subtle px-1 py-0 font-mono text-[0.65625rem] text-ink-3">
                                          {t.effectiveName}
                                        </code>
                                      )}
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.6875rem] tabular-nums text-ink-3">
                                      <span
                                        title={formatTokensTooltip(toolTokens)}
                                        className={cn(
                                          'font-mono',
                                          isHighTokenTool &&
                                            'font-medium text-amber-700 dark:text-amber-300',
                                        )}
                                      >
                                        {formatTokensK(toolTokens)}
                                      </span>
                                      <span aria-hidden="true" className="text-ink-3/60">
                                        ·
                                      </span>
                                      <span className="truncate">{t.upstream}</span>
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
                                    title={hasOverride ? overrideLabel : '自定义工具定义'}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenOverride?.(t);
                                    }}
                                    className={cn(
                                      'inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none',
                                      hasOverride
                                        ? 'bg-sky-500/[0.08] text-sky-700 hover:bg-sky-500/[0.14] dark:text-sky-300'
                                        : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
                                    )}
                                  >
                                    {hasOverride ? (
                                      <span
                                        aria-hidden="true"
                                        className="size-[5px] shrink-0 rounded-full bg-sky-500"
                                      />
                                    ) : (
                                      <SlidersHorizontal className="size-3" />
                                    )}
                                    <span>自定义</span>
                                  </button>
                                  {serviceDisabled ? (
                                    <Tooltip
                                      content="当前服务已停用，请先启用服务后再试运行工具"
                                      side="top"
                                      sideOffset={6}
                                    >
                                      <span className="inline-flex">{testBtn}</span>
                                    </Tooltip>
                                  ) : (
                                    testBtn
                                  )}
                                  <DesktopSwitch
                                    checked={isEnabled}
                                    disabled={Boolean(togglingToolKeys[toolKey])}
                                    onCheckedChange={(checked) =>
                                      onToggleProjectTool(toolKey, t.exposedName, checked)
                                    }
                                    ariaLabel={`切换项目工具 ${t.originalName}`}
                                  />
                                </div>
                              </div>

                              {isExpanded && (
                                <div className="space-y-3 border-t border-border/60 bg-card-subtle/50 px-4 py-3.5 pl-9.5 text-[0.75rem]">
                                  {displayDescription ? (
                                    <p className="leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
                                      {displayDescription}
                                    </p>
                                  ) : (
                                    <p className="text-ink-3">上游未提供工具描述</p>
                                  )}
                                  {t.effectiveName && (
                                    <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-ink-3">
                                      <span>暴露名</span>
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
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
