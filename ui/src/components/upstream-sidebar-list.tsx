import {
  ArrowsClockwise,
  CaretDown,
  Copy,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Plus,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { ProjectTagChips } from '@/components/project-tag-chips';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getPopoverMotionProps } from '@/components/ui/overlays';
import { UpstreamIcon } from '@/components/upstream-icon';
import { UpstreamVisibilityBadge } from '@/components/upstream-status-badge';
import type { ProjectSummary, UpstreamSummary } from '@/lib/api';
import {
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveUpstreamBoundProjects } from '@/lib/project-scope';
import { copyWithToast } from '@/lib/toast';
import {
  type ScopedOfflineSummary,
  UNBOUND_FILTER_CHIP,
  type UpstreamScopeGroup,
  type UpstreamSidebarTab,
} from '@/lib/upstream-groups';
import {
  getUpstreamStatusMeta,
  resolveUpstreamHealth,
  type UpstreamHealthCounts,
} from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export interface UpstreamSidebarListProps {
  items: UpstreamSummary[];
  filtered: UpstreamSummary[];
  groupedFiltered: UpstreamScopeGroup[];
  activeSummary: UpstreamSummary | null;
  selectedRowKey: string | null;
  projects: ReadonlyArray<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  scopeTab: UpstreamSidebarTab;
  selectedProjectChips: readonly string[];
  managedFilter: 'all' | 'managed' | 'unmanaged';
  managedUpstreamCount: number;
  globalUpstreamCount: number;
  projectUpstreamCount: number;
  unboundUpstreamCount: number;
  query: string;
  offlineScopeSummary: ScopedOfflineSummary;
  recheckingOffline: boolean;
  healthSummary: UpstreamHealthCounts;
  onScopeTabChange: (next: UpstreamSidebarTab) => void;
  onToggleProjectChip: (chip: string) => void;
  onClearProjectChips: () => void;
  onManagedFilterChange: (next: 'all' | 'managed' | 'unmanaged') => void;
  onQueryChange: (next: string) => void;
  onResetFilters: () => void;
  onAddService: () => void;
  onRecheckOffline: () => void;
  onSelectItem: (item: UpstreamSummary, groupKey: string) => void;
  onEditItem: (scope: string, name: string) => void;
  onTestItem: (scope: string, name: string) => void;
}

const CHIP_BASE_CLASS =
  'inline-flex h-[24px] max-w-full items-center rounded-[6px] px-2 text-[0.6875rem] leading-none transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35';

const CHIP_ACTIVE_CLASS =
  'border-[1.5px] border-[#27272A] bg-white font-semibold text-foreground shadow-[0_1px_3px_rgba(17,18,20,0.10)] dark:border-[#D4D4D8] dark:bg-[#1F222B] dark:shadow-[0_1px_4px_rgba(0,0,0,0.38)]';

const CHIP_UNSELECTED_CLASS =
  'border border-transparent bg-[#F1F2F5] font-medium text-ink-2 hover:bg-[#E7E9EE] hover:text-foreground dark:bg-[#191B21] dark:hover:bg-[#22252E]';

const CHIP_UNBOUND_UNSELECTED_CLASS =
  'border border-dashed border-border-strong bg-transparent font-medium text-ink-3 hover:border-foreground/40 hover:text-foreground tabular-nums';

/** Render left-pane service filter controls, Scheme B chip bar, collapsible grouped list, and footer health summary */
export function UpstreamSidebarList({
  items,
  filtered,
  groupedFiltered,
  activeSummary,
  selectedRowKey,
  projects,
  scopeTab,
  selectedProjectChips,
  managedFilter,
  managedUpstreamCount,
  globalUpstreamCount,
  projectUpstreamCount,
  unboundUpstreamCount,
  query,
  offlineScopeSummary,
  recheckingOffline,
  healthSummary,
  onScopeTabChange,
  onToggleProjectChip,
  onClearProjectChips,
  onManagedFilterChange,
  onQueryChange,
  onResetFilters,
  onAddService,
  onRecheckOffline,
  onSelectItem,
  onEditItem,
  onTestItem,
}: UpstreamSidebarListProps) {
  const { t, plural } = useI18n();
  const reduce = useReducedMotion();
  const [managedMenuOpen, setManagedMenuOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const managedMenuRef = useRef<HTMLDivElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const rowRefsRef = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    if (!managedMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (managedMenuRef.current && !managedMenuRef.current.contains(e.target as Node)) {
        setManagedMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setManagedMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [managedMenuOpen]);

  // Resolve exactly one highlighted row key so multi-project shared services highlight cleanly
  const effectiveSelectedRowKey = useMemo(() => {
    if (selectedRowKey) {
      for (const group of groupedFiltered) {
        for (const item of group.items) {
          if (`${group.key}/${item.name}` === selectedRowKey) {
            return selectedRowKey;
          }
        }
      }
    }
    if (!activeSummary) return null;
    for (const group of groupedFiltered) {
      for (const item of group.items) {
        if (item.name === activeSummary.name) {
          return `${group.key}/${item.name}`;
        }
      }
    }
    return null;
  }, [groupedFiltered, selectedRowKey, activeSummary]);

  // Keep the active upstream row scrolled into view across selection and filter view changes
  useEffect(() => {
    void scopeTab;
    void selectedProjectChips;
    void managedFilter;
    void query;
    if (!effectiveSelectedRowKey) return;
    const targetEl =
      rowRefsRef.current.get(effectiveSelectedRowKey) ??
      (typeof listContainerRef.current?.querySelector === 'function'
        ? listContainerRef.current.querySelector('[data-upstream-selected="true"]')
        : null);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'nearest' });
    }
  }, [effectiveSelectedRowKey, scopeTab, selectedProjectChips, managedFilter, query]);

  const toggleGroupCollapsed = (collapseId: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [collapseId]: !prev[collapseId],
    }));
  };

  const allProjectsActive = selectedProjectChips.length === 0;
  const unboundChipActive = selectedProjectChips.includes(UNBOUND_FILTER_CHIP);
  const projectMetaMap = useMemo(() => {
    const map = new Map<string, { name: string; color?: string | null }>();
    for (const p of projects) {
      map.set(p.id, { name: p.name, color: p.color });
    }
    return map;
  }, [projects]);

  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-border bg-card-subtle/35 md:w-[17rem] md:border-r md:border-b-0">
      <div className="shrink-0 space-y-2 border-b border-border px-3 py-2.5 select-none">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[0.78125rem]">
            <span className="font-semibold text-foreground">
              {t('upstreams.page.sidebarTitle')}
            </span>
            <span className="inline-flex items-center rounded-[6px] border border-border bg-card px-1.5 py-[1px] text-[0.6875rem] font-medium tabular-nums text-ink-2">
              {filtered.length}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <div ref={managedMenuRef} className="relative">
              <button
                type="button"
                aria-expanded={managedMenuOpen}
                aria-haspopup="menu"
                onClick={() => setManagedMenuOpen((v) => !v)}
                className={cn(
                  'inline-flex h-6.5 items-center gap-1 rounded-[7px] border px-2 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none',
                  managedFilter !== 'all'
                    ? 'border-border-strong bg-card text-foreground'
                    : 'border-border bg-card/80 text-ink-2 hover:border-border-strong hover:text-foreground',
                )}
              >
                <span>
                  {managedFilter === 'managed'
                    ? t('upstreams.page.sourceManaged')
                    : managedFilter === 'unmanaged'
                      ? t('upstreams.page.sourceUnmanaged')
                      : t('upstreams.page.sourceAll')}
                </span>
                <CaretDown
                  weight="bold"
                  className={cn(
                    'size-2.5 text-ink-3 transition-transform',
                    managedMenuOpen && 'rotate-180',
                  )}
                />
              </button>
              <AnimatePresence>
                {managedMenuOpen && (
                  <motion.div
                    key="managed-filter-menu"
                    role="menu"
                    aria-label={t('upstreams.page.sourceFilterAria')}
                    {...getPopoverMotionProps(reduce)}
                    className="absolute right-0 top-[calc(100%+4px)] z-40 min-w-[132px] w-max max-w-[15rem] origin-top-right rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_10px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.65)]"
                  >
                    {(
                      [
                        { value: 'all', label: t('upstreams.page.sourceAll'), count: items.length },
                        {
                          value: 'managed',
                          label: t('upstreams.page.sourceManaged'),
                          count: managedUpstreamCount,
                        },
                        {
                          value: 'unmanaged',
                          label: t('upstreams.page.sourceUnmanaged'),
                          count: items.length - managedUpstreamCount,
                        },
                      ] as const
                    ).map((opt) => {
                      const active = managedFilter === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onManagedFilterChange(opt.value);
                            setManagedMenuOpen(false);
                          }}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-[0.71875rem] transition-colors focus-visible:outline-none focus-visible:bg-surface-hover cursor-pointer',
                            active
                              ? 'bg-card-subtle font-semibold text-foreground'
                              : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
                          )}
                        >
                          <span className="whitespace-nowrap">{opt.label}</span>
                          <span className="tabular-nums text-ink-3">{opt.count}</span>
                        </button>
                      );
                    })}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <Button
              size="xs"
              onClick={onAddService}
              className="h-6.5 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
            >
              <Plus weight="bold" className="size-3" />
              {t('upstreams.page.addShort')}
            </Button>
          </div>
        </div>

        <div className="relative">
          <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('upstreams.page.searchPlaceholder')}
            className="h-7.5 w-full rounded-[7px] bg-card pl-8 text-[0.75rem]"
          />
        </div>

        {/* Fixed 3-tab scope filter to preserve 8-language single-row fit */}
        <div
          role="tablist"
          aria-label={t('upstreams.page.scopeFilterAria')}
          className="flex items-center gap-0.5 rounded-[8px] border border-border bg-card p-0.5 text-[0.71875rem]"
        >
          {(
            [
              ['all', t('upstreams.page.scopeAll'), items.length],
              ['global', t('common.global'), globalUpstreamCount],
              ['project', t('upstreams.page.scopeProject'), projectUpstreamCount],
            ] as const
          ).map(([value, label, count]) => {
            const active = scopeTab === value;
            return (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={active}
                title={`${label} (${count})`}
                onClick={() => onScopeTabChange(value)}
                className={cn(
                  'min-w-0 flex-auto truncate whitespace-nowrap rounded-[6px] px-1.5 py-1 text-center transition-colors cursor-pointer tabular-nums',
                  active
                    ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                    : 'font-medium text-ink-2 hover:text-foreground',
                )}
              >
                {label} ({count})
              </button>
            );
          })}
        </div>

        {/* Project tab multi-select Scheme B chip bar */}
        {scopeTab === 'project' && (
          <div
            data-testid="project-filter-chip-bar"
            className="flex flex-wrap items-center gap-1.5 pt-0.5"
          >
            <button
              type="button"
              aria-pressed={allProjectsActive}
              data-project-chip="all"
              onClick={onClearProjectChips}
              className={cn(
                CHIP_BASE_CLASS,
                allProjectsActive ? CHIP_ACTIVE_CLASS : CHIP_UNSELECTED_CLASS,
              )}
            >
              <span>{t('upstreams.page.allProjects')}</span>
            </button>
            {projects.map((p) => {
              const active = selectedProjectChips.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={active}
                  data-project-chip={p.id}
                  onClick={() => onToggleProjectChip(p.id)}
                  className={cn(
                    CHIP_BASE_CLASS,
                    active ? CHIP_ACTIVE_CLASS : CHIP_UNSELECTED_CLASS,
                  )}
                >
                  <span className="max-w-[7.5rem] truncate">{p.name || p.id}</span>
                </button>
              );
            })}
            <button
              type="button"
              aria-pressed={unboundChipActive}
              data-project-chip={UNBOUND_FILTER_CHIP}
              onClick={() => onToggleProjectChip(UNBOUND_FILTER_CHIP)}
              className={cn(
                CHIP_BASE_CLASS,
                'tabular-nums',
                unboundChipActive ? CHIP_ACTIVE_CLASS : CHIP_UNBOUND_UNSELECTED_CLASS,
              )}
            >
              <span>{t('upstreams.sidebar.unboundChip', { count: unboundUpstreamCount })}</span>
            </button>
          </div>
        )}

        {(offlineScopeSummary.offlineCount > 0 || recheckingOffline) && (
          <div className="flex h-[30px] items-center justify-between gap-2 rounded-[7px] border border-orange-500/30 bg-orange-500/[0.08] pr-1.5 pl-2.5 text-[0.71875rem] dark:border-orange-400/25 dark:bg-orange-400/[0.10]">
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium tabular-nums text-[#ea580c] dark:text-orange-300">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-[#ea580c]" />
              <span className="truncate">
                {plural(
                  offlineScopeSummary.offlineCount,
                  {
                    one: t('upstreams.page.offlineCountOne'),
                    other: t('upstreams.page.offlineCountOther'),
                  },
                  { count: offlineScopeSummary.offlineCount },
                )}
              </span>
            </span>
            {(offlineScopeSummary.recheckableRemoteCount > 0 || recheckingOffline) && (
              <button
                type="button"
                disabled={recheckingOffline}
                onClick={onRecheckOffline}
                className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] border border-orange-500/35 bg-card px-2 text-[0.6875rem] font-medium text-[#ea580c] transition-colors hover:bg-surface-hover disabled:opacity-50 dark:border-orange-400/35 dark:text-orange-200 cursor-pointer"
              >
                <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
                <span>
                  {recheckingOffline ? t('upstreams.page.rechecking') : t('upstreams.page.recheck')}
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      <div
        ref={listContainerRef}
        className="flex flex-1 flex-col gap-2 overflow-y-auto px-1.5 pt-2 pb-3.5"
      >
        {groupedFiltered.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center text-[0.75rem] text-ink-3">
            <span>{t('upstreams.page.emptyFiltered')}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onResetFilters}
              className="rounded-[6px]"
            >
              {t('upstreams.tools.resetFilters')}
            </Button>
          </div>
        ) : (
          groupedFiltered.map((group, groupIndex) => {
            const collapseId = `${scopeTab}:${group.key}`;
            const isCollapsed = group.showHeader && Boolean(collapsedGroups[collapseId]);
            return (
              <div
                key={group.key}
                data-scope-group={group.scope}
                className={cn(
                  'flex flex-col gap-0.5',
                  group.showHeader && groupIndex > 0 && 'border-t border-border/70 pt-2',
                )}
              >
                {group.showHeader && (
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    title={
                      isCollapsed
                        ? t('upstreams.sidebar.expandGroup')
                        : t('upstreams.sidebar.collapseGroup')
                    }
                    onClick={() => toggleGroupCollapsed(collapseId)}
                    className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 pt-0.5 pb-1 text-left transition-colors hover:bg-surface-hover/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none"
                  >
                    <span
                      className={cn(
                        'inline-flex min-w-0 items-center gap-1.5 text-[0.6875rem] font-semibold',
                        group.isProject ? 'text-ink-2' : 'text-ink-3',
                      )}
                    >
                      <CaretDown
                        weight="bold"
                        aria-hidden="true"
                        className={cn(
                          'size-2.5 shrink-0 text-ink-3 transition-transform',
                          reduce ? 'duration-0' : 'duration-150',
                          isCollapsed && '-rotate-90',
                        )}
                      />
                      <span className="truncate">{group.label}</span>
                    </span>
                    <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                      {group.items.length}
                    </span>
                  </button>
                )}

                {!isCollapsed &&
                  (group.items.length === 0 ? (
                    <div className="px-2.5 py-2 text-[0.6875rem] text-ink-3">
                      {t('upstreams.sidebar.emptyGroup')}
                    </div>
                  ) : (
                    group.items.map((u) => {
                      const rowKey = `${group.key}/${u.name}`;
                      const isSelected = rowKey === effectiveSelectedRowKey;
                      const boundPids = resolveUpstreamBoundProjects(u);
                      const endpoint = formatUpstreamEndpoint({
                        transport: u.transport,
                        command: u.definition.command,
                        args: u.definition.args,
                        url: u.definition.url,
                      });
                      const health = resolveUpstreamHealth(u);
                      const statusMeta = getUpstreamStatusMeta(
                        u.enabled ? u.status : 'disabled',
                        u.transport,
                        u.managed,
                      );

                      return (
                        <ContextMenu key={rowKey}>
                          <ContextMenuTrigger>
                            <button
                              ref={(el) => {
                                if (el) rowRefsRef.current.set(rowKey, el);
                                else rowRefsRef.current.delete(rowKey);
                              }}
                              type="button"
                              aria-current={isSelected ? 'true' : undefined}
                              data-row-key={rowKey}
                              data-upstream-selected={isSelected ? 'true' : undefined}
                              onClick={() => onSelectItem(u, group.key)}
                              className={cn(
                                'relative flex w-full flex-col rounded-[8px] px-2.5 py-2 text-left transition-colors cursor-pointer',
                                isSelected
                                  ? 'bg-[#ECEEF2] dark:bg-[#242730]'
                                  : 'hover:bg-surface-hover/70 dark:hover:bg-white/[0.045]',
                              )}
                            >
                              <div className="flex w-full items-center gap-2.5">
                                <span className="shrink-0">
                                  <UpstreamIcon
                                    icon={u.icon ?? u.definition.icon}
                                    size="sm"
                                    className={
                                      isSelected
                                        ? 'border-border-strong bg-card text-foreground dark:bg-white/[0.08]'
                                        : undefined
                                    }
                                  />
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                                      {u.title || u.name}
                                    </span>
                                    {Boolean(u.managed || u.definition.managed?.enabled) && (
                                      <span className="shrink-0 rounded-[4px] border border-border bg-card-subtle px-1 py-0 text-[0.59375rem] font-medium text-ink-2">
                                        {t('upstreams.page.managedTag')}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 flex items-center justify-between gap-1.5">
                                    {health === 'disabled' ? (
                                      <span className="truncate text-[0.6875rem] text-ink-3">
                                        {t('status.disabled')}
                                      </span>
                                    ) : health === 'unprobed' ? (
                                      <span className="truncate text-[0.6875rem] text-ink-3">
                                        {t('status.unprobed')}
                                      </span>
                                    ) : (
                                      <span
                                        title={formatTokensTooltip(u.estimatedTokens ?? 0)}
                                        className="truncate text-[0.6875rem] tabular-nums text-ink-3"
                                      >
                                        {plural(
                                          u.exposedTools,
                                          {
                                            one: t('upstreams.page.toolsCountPrefixOne'),
                                            other: t('upstreams.page.toolsCountPrefixOther'),
                                          },
                                          { count: u.exposedTools },
                                        )}
                                        <span
                                          className={cn(
                                            u.enabled &&
                                              (u.estimatedTokens ?? 0) >=
                                                SERVICE_TOKEN_WARN_THRESHOLD &&
                                              'font-medium text-amber-700 dark:text-amber-300',
                                          )}
                                        >
                                          {formatTokensK(u.estimatedTokens ?? 0)}
                                        </span>
                                      </span>
                                    )}
                                    <UpstreamVisibilityBadge
                                      agents={u.agents ?? u.definition?.agents}
                                      compact
                                      selected={isSelected}
                                    />
                                  </div>
                                </div>
                                <span
                                  role="img"
                                  title={statusMeta.label}
                                  aria-label={statusMeta.label}
                                  className={cn(
                                    'size-[7px] shrink-0 rounded-full',
                                    statusMeta.dotClass,
                                  )}
                                />
                              </div>
                              {boundPids.length > 0 && (
                                <ProjectTagChips
                                  projectIds={boundPids}
                                  projectMetaMap={projectMetaMap}
                                  maxVisible={2}
                                  chipMaxWidthClass={
                                    boundPids.length === 1 ? 'max-w-full' : 'max-w-[8.5rem]'
                                  }
                                  chipClassName={
                                    isSelected
                                      ? 'border-border-strong/75 bg-card dark:bg-card/90'
                                      : undefined
                                  }
                                  className="w-full"
                                />
                              )}
                            </button>
                          </ContextMenuTrigger>
                          <ContextMenuContent>
                            <ContextMenuLabel>{u.title || u.name}</ContextMenuLabel>
                            <ContextMenuItem onSelect={() => onEditItem(u.scope, u.name)}>
                              <PencilSimple className="size-3.5" />
                              {t('upstreams.page.editConfig')}
                            </ContextMenuItem>
                            <ContextMenuItem onSelect={() => onTestItem(u.scope, u.name)}>
                              <Lightning weight="regular" className="size-3.5" />
                              {t('upstreams.tools.testConnection')}
                            </ContextMenuItem>
                            <ContextMenuSeparator />
                            <ContextMenuItem
                              disabled={!endpoint}
                              onSelect={() =>
                                void copyWithToast(
                                  endpoint,
                                  t('upstreams.page.copiedMaskedEndpoint'),
                                )
                              }
                            >
                              <Copy className="size-3.5" />
                              {t('upstreams.page.copyEndpoint')}
                            </ContextMenuItem>
                          </ContextMenuContent>
                        </ContextMenu>
                      );
                    })
                  ))}
              </div>
            );
          })
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border bg-card-subtle/60 px-3 py-2 text-[0.71875rem] tabular-nums text-ink-3">
        <span>{t('upstreams.page.footerRunning', { count: healthSummary.running })}</span>
        <span>{t('upstreams.page.footerReady', { count: healthSummary.ready })}</span>
        <span
          className={cn(
            healthSummary.offline > 0 && 'font-medium text-[#ea580c] dark:text-orange-400',
          )}
        >
          {t('upstreams.page.footerOffline', { count: healthSummary.offline })}
        </span>
        {unboundUpstreamCount > 0 && (
          <span className="text-ink-2">
            {t('upstreams.sidebar.footerUnbound', { count: unboundUpstreamCount })}
          </span>
        )}
      </div>
    </aside>
  );
}
