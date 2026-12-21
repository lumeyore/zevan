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
import {
  PinnedDirectBadge,
  PinToolRowButton,
  PinToolsTrigger,
} from '@/components/pin-tool-controls';
import { resolveToolAnnotationBadges, ToolSchemaParamsList } from '@/components/tool-schema-params';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { UpstreamIcon } from '@/components/upstream-icon';
import type { PreviewToolItem, ViewPreview } from '@/lib/api';
import { useCacheProtectionState } from '@/lib/cache-protection';
import { EASE_OUT } from '@/lib/ease';
import {
  formatOverrideSourceLabel,
  formatTokensK,
  formatTokensTooltip,
  TOOL_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { formatPinToolId, isToolAlwaysLoad } from '@/lib/pinned-tools-api';
import type { GroupedPreviewToolSet, ProjectExclusiveServicesSummary } from '@/lib/project-helpers';
import { cn } from '@/lib/utils';

export interface ProjectToolsTabProps {
  projectId: string;
  projectName?: string;
  projectPinnedTools?: readonly string[];
  pinningToolIds?: Readonly<Record<string, boolean>>;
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
  onTogglePinTool?: (toolId: string, originalName: string, nextPinned: boolean) => void;
  onPinnedToolsSaved?: () => void;
  onOpenOverride?: (tool: PreviewToolItem) => void;
  onOpenPlayground?: (tool: PreviewToolItem) => void;
  onBatchTestUnprobed: (names: string[]) => void;
  onOpenAddUpstream: () => void;
}

/** Render the "Exposed Tools" tab in project detail view */
export function ProjectToolsTab({
  projectId,
  projectName,
  projectPinnedTools,
  pinningToolIds,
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
  onTogglePinTool,
  onPinnedToolsSaved,
  onOpenOverride,
  onOpenPlayground,
  onBatchTestUnprobed,
  onOpenAddUpstream,
}: ProjectToolsTabProps) {
  const { t: tr, plural } = useI18n();
  const { onDemandToolDiscovery, onDemandToolThreshold } = useCacheProtectionState();
  const effectiveFoldingActive = preview?.foldingActive ?? onDemandToolDiscovery;
  const effectiveProjectPins = projectPinnedTools ?? preview?.pinnedTools ?? [];
  const projectPinnedSet = new Set(effectiveProjectPins);
  const previewTokensBase = formatTokensTooltip(
    totalEnabledPreviewTokens,
    tr('projects.tools.previewTokensPrefix'),
  );
  const previewTokensTitle = effectiveFoldingActive
    ? `${previewTokensBase}\n${tr('contextTokens.onDemandHint')}`
    : previewTokensBase;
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
                  {tr('projects.tools.enabledRatio', {
                    enabled: totalEnabledTools,
                    total: preview.tools.length,
                  })}
                </span>
                <span
                  title={previewTokensTitle}
                  className="rounded-[5px] border border-border bg-card-subtle px-2 py-0.5 font-mono text-[0.6875rem] font-medium tabular-nums text-ink-2"
                >
                  {formatTokensK(totalEnabledPreviewTokens)}
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onDemandToolDiscovery && (
              <PinToolsTrigger
                project={projectId}
                projectName={projectName}
                pinnedCount={effectiveProjectPins.length}
                onSaved={() => onPinnedToolsSaved?.()}
              />
            )}
            <Select value={previewAgent} onValueChange={onPreviewAgentChange}>
              <SelectTrigger
                aria-label={tr('projects.tools.agentSelectAria')}
                className="h-7.5 min-w-[11.5rem] rounded-lg px-2.5 text-[13px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72 overflow-y-auto">
                <SelectItem value="all">{tr('projects.tools.agentAll')}</SelectItem>
                {previewAgentOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="relative">
              <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
              <Input
                value={previewSearch}
                onChange={(e) => onPreviewSearchChange(e.target.value)}
                placeholder={tr('projects.tools.searchPlaceholder')}
                className="h-7.5 w-56 pl-8"
              />
            </div>
          </div>
        </div>
      )}

      {groupedPreviewTools.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-12 text-center">
          {(preview?.tools.length ?? 0) === 0 ? (
            exclusiveSummary.unprobedNames.length > 0 ? (
              <>
                <p className="text-[0.8125rem] font-medium text-foreground">
                  {plural(exclusiveSummary.unprobedNames.length, {
                    one: tr('projects.tools.unprobedHintOne'),
                    other: tr('projects.tools.unprobedHintOther'),
                  })}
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
                    ? tr('projects.services.batchTesting')
                    : tr('projects.services.testUnprobed', {
                        count: exclusiveSummary.unprobedNames.length,
                      })}
                </Button>
              </>
            ) : projectUpstreamCount === 0 ? (
              <>
                <p className="text-[0.78125rem] text-ink-3">
                  {tr('projects.tools.emptyNoServices')}
                </p>
                <Button type="button" size="xs" onClick={onOpenAddUpstream}>
                  <Plus weight="bold" className="size-3" />
                  {tr('projects.services.add')}
                </Button>
              </>
            ) : !hasEnabledUpstreams ? (
              <p className="text-[0.78125rem] text-ink-3">
                {tr('projects.tools.emptyAllDisabled')}
              </p>
            ) : (
              <p className="text-[0.78125rem] text-ink-3">{tr('projects.tools.emptyNoTools')}</p>
            )
          ) : (
            <>
              <p className="text-[0.78125rem] text-ink-3">{tr('projects.tools.emptyNoMatch')}</p>
              {previewSearch.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onPreviewSearchChange('')}
                >
                  {tr('projects.tools.clearSearch')}
                </Button>
              )}
            </>
          )}
        </div>
      ) : (
        <div
          data-project-tools-list="true"
          className="zv-canvas-surface flex flex-col bg-[var(--zv-canvas)]"
        >
          {groupedPreviewTools.map((group) => {
            const isOpen = !collapsedGroups[group.upstream];
            const groupFoldable =
              effectiveFoldingActive &&
              (group.foldableToolCount ?? group.enabledCount) > onDemandToolThreshold;
            return (
              <section key={group.upstream} className="mb-0.5">
                <button
                  type="button"
                  onClick={() => onToggleGroup(group.upstream)}
                  className="group flex h-[30px] w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] border-0 bg-transparent px-1.5 text-left hover:bg-[#f5f5f7] dark:hover:bg-white/[0.05] select-none"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CaretRight
                      weight="bold"
                      className={cn(
                        'size-3.5 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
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
                      className="overflow-hidden"
                    >
                      <div data-l2-strip-list="true" className="flex flex-col gap-1.5 pt-1.5 pb-3">
                        {group.tools.map((t) => {
                          const toolKey = t.toolKey || `${t.upstream}::${t.originalName}`;
                          const pinToolId = formatPinToolId(t.upstream, t.originalName);
                          const projectPinned = projectPinnedSet.has(pinToolId);
                          const globalPinnedOnly = Boolean(t.globalPinned && !projectPinned);
                          const isPinned = Boolean(projectPinned || t.globalPinned || t.pinned);
                          const showRowPin = groupFoldable && !isToolAlwaysLoad(t);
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
                                'inline-flex h-[26px] items-center gap-1 rounded-[6px] border-0 bg-transparent px-2 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-40 cursor-pointer select-none',
                                isTesting
                                  ? 'bg-primary text-primary-foreground'
                                  : 'text-ink-2 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]',
                              )}
                            >
                              <Play weight="fill" className="size-2.5 translate-x-[0.5px]" />
                              <span>{tr('projects.tools.test')}</span>
                            </button>
                          );

                          return (
                            <div
                              key={t.exposedName}
                              data-tool-strip={t.originalName}
                              className={cn(
                                'zv-panel overflow-hidden rounded-[8px] transition-[border-color] duration-150',
                                isTesting
                                  ? 'border-indigo-500/40 bg-indigo-500/[0.06] dark:border-indigo-400/40 dark:bg-indigo-400/[0.08]'
                                  : !isEnabled
                                    ? 'bg-white/75 dark:bg-card/75'
                                    : 'zv-card-interactive',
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
                                className="flex min-h-[44px] cursor-pointer items-center justify-between gap-2.5 px-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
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
                                      'size-3 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
                                      isExpanded && 'rotate-90 text-foreground',
                                    )}
                                  />
                                  <div
                                    data-tool-name-wrap={t.originalName}
                                    className="inline-flex max-w-[200px] shrink-0 items-center gap-1.5"
                                  >
                                    <span className="truncate text-[13px] font-[550] tracking-[-0.01em] text-foreground">
                                      {t.originalName}
                                    </span>
                                    {showRowPin && isPinned && (
                                      <PinnedDirectBadge globalOnly={globalPinnedOnly} />
                                    )}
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
                                            ? tr('projects.tools.overrideExposedTitle', {
                                                label: overrideLabel,
                                                name: t.effectiveName,
                                              })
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
                                  {displayDescription ? (
                                    <span
                                      data-tool-row-description={t.originalName}
                                      title={displayDescription}
                                      className="min-w-0 flex-1 truncate text-[12px] text-ink-3"
                                    >
                                      {displayDescription}
                                    </span>
                                  ) : (
                                    <span aria-hidden="true" className="min-w-0 flex-1" />
                                  )}
                                </div>
                                <div
                                  className="flex shrink-0 items-center gap-1.5"
                                  onClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => e.stopPropagation()}
                                >
                                  <span
                                    title={formatTokensTooltip(toolTokens)}
                                    className={cn(
                                      'mr-1 shrink-0 font-mono text-[11px] tabular-nums text-ink-3',
                                      isHighTokenTool &&
                                        'font-medium text-amber-700 dark:text-amber-300',
                                    )}
                                  >
                                    {formatTokensK(toolTokens)}
                                  </span>
                                  {showRowPin && onTogglePinTool && (
                                    <PinToolRowButton
                                      pinned={projectPinned}
                                      globalPinnedOnly={globalPinnedOnly}
                                      busy={Boolean(pinningToolIds?.[pinToolId])}
                                      onClick={() =>
                                        onTogglePinTool(pinToolId, t.originalName, !projectPinned)
                                      }
                                    />
                                  )}
                                  <button
                                    type="button"
                                    title={
                                      hasOverride
                                        ? overrideLabel
                                        : tr('projects.tools.customizeTooltip')
                                    }
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenOverride?.(t);
                                    }}
                                    className={cn(
                                      'inline-flex h-[26px] items-center gap-1 rounded-[6px] border-0 px-2 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none',
                                      hasOverride
                                        ? 'bg-sky-500/[0.08] text-sky-700 hover:bg-sky-500/[0.14] dark:text-sky-300'
                                        : 'bg-transparent text-ink-2 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]',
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
                                    <span>{tr('terms.customize')}</span>
                                  </button>
                                  {serviceDisabled ? (
                                    <Tooltip
                                      content={tr('projects.tools.disabledRunTip')}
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
                                    ariaLabel={tr('projects.tools.toggleAria', {
                                      name: t.originalName,
                                    })}
                                  />
                                </div>
                              </div>

                              <AnimatePresence initial={false}>
                                {isExpanded && (
                                  <motion.div
                                    key="schema"
                                    initial={reduceMotion ? false : { opacity: 0, height: 0 }}
                                    animate={{
                                      opacity: 1,
                                      height: 'auto',
                                      transition: reduceMotion
                                        ? { duration: 0 }
                                        : { duration: 0.15, ease: EASE_OUT },
                                    }}
                                    exit={
                                      reduceMotion
                                        ? undefined
                                        : {
                                            opacity: 0,
                                            height: 0,
                                            transition: { duration: 0.15, ease: EASE_OUT },
                                          }
                                    }
                                    className="overflow-hidden"
                                  >
                                    <div
                                      data-tool-expanded={t.originalName}
                                      className="space-y-3 border-t border-border/50 bg-card-subtle/40 px-3.5 py-3 pl-8 text-[0.75rem]"
                                    >
                                      {displayDescription ? (
                                        <p className="leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
                                          {displayDescription}
                                        </p>
                                      ) : (
                                        <p className="text-ink-3">
                                          {tr('projects.tools.noDescription')}
                                        </p>
                                      )}
                                      {t.effectiveName && (
                                        <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-ink-3">
                                          <span>{tr('projects.tools.exposedNameLabel')}</span>
                                          <code className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-foreground">
                                            {t.effectiveName}
                                          </code>
                                        </div>
                                      )}
                                      <ToolSchemaParamsList inputSchema={t.inputSchema} />
                                    </div>
                                  </motion.div>
                                )}
                              </AnimatePresence>
                            </div>
                          );
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
