import { Folders, ListBullets, MagnifyingGlass, Plus, SquaresFour, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { CollapsibleSectionBody, SegmentedIconSwitch } from '@/components/motion/tab-motion';
import { Tooltip } from '@/components/motion/tooltip';
import type { ProjectScopeOption } from '@/components/project-scope-popover';
import { useSingleOpenStrip } from '@/components/skills';
import { Button } from '@/components/ui/button';
import type { ProjectScope } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import { NoteEditDialog } from '@/pages/skills/library/SkillNoteDialog';
import { McpBulkProjectsPopover, McpScopeGroupHeader } from './McpBrowseChrome';
import { McpServiceCard, McpServiceRow } from './McpServiceItem';
import { batchUpstreams, resolveUpstreamNote, type UpstreamSummaryV3 } from './mcp-v3-api';
import {
  buildMcpScopeGroups,
  filterMcpServices,
  isManagedMcpService,
  type McpProjectMeta,
  type McpScopeGroup,
  type McpStatusFilter,
  type McpViewMode,
} from './mcp-v3-helpers';

export interface McpServicesBrowseViewProps {
  items: readonly UpstreamSummaryV3[];
  projects: readonly McpProjectMeta[];
  loaded: boolean;
  busyNames: ReadonlySet<string>;
  onOpenDetail: (service: UpstreamSummaryV3, initialTab: 'tools' | 'runtime') => void;
  onOpenAddModal: () => void;
  onSwitchToDiscovery: () => void;
  onSleepOrWake: (service: UpstreamSummaryV3) => void;
  onReconnect: (service: UpstreamSummaryV3) => void;
  onSaveScope: (service: UpstreamSummaryV3, nextScope: ProjectScope) => Promise<boolean>;
  onSaveClients: (service: UpstreamSummaryV3, nextAgents: { only: string[] }) => Promise<boolean>;
  onToggleEnable: (service: UpstreamSummaryV3) => void;
  onSaveNote?: (service: UpstreamSummaryV3, nextNote: string) => Promise<boolean>;
  onSaveProjectNote?: (projectId: string, nextNote: string) => Promise<boolean>;
  onMutated: () => Promise<void>;
}

type BrowseNoteDialogTarget =
  | { kind: 'service'; service: UpstreamSummaryV3 }
  | { kind: 'project'; projectId: string; title: string; note: string };

/** Full-width "My Services" browse view with scope grouping, Card/List toggle, and Scheme B bulk bar */
export function McpServicesBrowseView({
  items,
  projects,
  loaded,
  busyNames,
  onOpenDetail,
  onOpenAddModal,
  onSwitchToDiscovery,
  onSleepOrWake,
  onReconnect,
  onSaveScope,
  onSaveClients,
  onToggleEnable,
  onSaveNote,
  onSaveProjectNote,
  onMutated,
}: McpServicesBrowseViewProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);
  const reduce = useReducedMotion() ?? false;

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<McpStatusFilter>('all');
  const [grouped, setGrouped] = useState(true);
  const [viewMode, setViewMode] = useState<McpViewMode>('card');
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProjectsOpen, setBulkProjectsOpen] = useState(false);
  const [bulkDraftProjects, setBulkDraftProjects] = useState<string[]>([]);
  const [noteTarget, setNoteTarget] = useState<BrowseNoteDialogTarget | null>(null);
  const bulkProjBtnRef = useRef<HTMLButtonElement | null>(null);

  const projectMetaMap = useMemo(
    () => new Map<string, McpProjectMeta>(projects.map((p) => [p.id, p])),
    [projects],
  );
  const filtered = useMemo(
    () => filterMcpServices(items, query, statusFilter, projectMetaMap),
    [items, query, statusFilter, projectMetaMap],
  );
  const scopeGroups = useMemo(
    () => buildMcpScopeGroups(filtered, projects, text),
    [filtered, projects, text],
  );

  const validStripKeys = useMemo(
    () => new Set(filtered.map((item) => `svc:${item.name}`)),
    [filtered],
  );
  const { isStripOpen, setStripOpen, closeAllStrips } = useSingleOpenStrip(validStripKeys);

  useEffect(() => {
    void viewMode;
    void grouped;
    void bulkMode;
    closeAllStrips();
  }, [bulkMode, closeAllStrips, grouped, viewMode]);

  useEffect(() => {
    const valid = new Set(filtered.map((item) => item.name));
    setSelectedNames((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const name of prev) {
        if (valid.has(name)) next.add(name);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filtered]);

  const selectedIds = useMemo(
    () => filtered.filter((s) => selectedNames.has(s.name)).map((s) => s.name),
    [filtered, selectedNames],
  );

  const toggleSelectOne = useCallback((name: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const toggleSelectGroup = useCallback((group: McpScopeGroup) => {
    setSelectedNames((prev) => {
      const allSelected = group.items.every((item) => prev.has(item.name));
      const next = new Set(prev);
      for (const item of group.items) {
        if (allSelected) next.delete(item.name);
        else next.add(item.name);
      }
      return next;
    });
  }, []);

  const toggleGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const runBatchAction = async (
    ids: string[],
    action: 'sleep' | 'disable' | 'setScope',
    successTemplate: string,
    projectScope?: ProjectScope,
  ) => {
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const res = await batchUpstreams({ ids, action, projectScope });
      const count = res.updated.length || ids.length;
      appToast.success(fmtMcpText(successTemplate, { count }));
      setSelectedNames(new Set());
      setBulkProjectsOpen(false);
      await onMutated();
    } catch (err: unknown) {
      appToast.error(text.toasts.batchFailed, getErrorMessage(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleSleepGroup = async (group: McpScopeGroup) => {
    const runningIds = group.items
      .filter((item) => isManagedMcpService(item) && resolveUpstreamHealth(item) === 'running')
      .map((item) => item.name);
    if (runningIds.length === 0) return;
    await runBatchAction(runningIds, 'sleep', text.toasts.sleepGroupDone);
  };

  const projectOptions = useMemo<ProjectScopeOption[]>(
    () => projects.map((p) => ({ id: p.id, name: p.name, color: p.color })),
    [projects],
  );

  const renderServiceCollection = (list: readonly UpstreamSummaryV3[]) => {
    if (viewMode === 'card') {
      return (
        <div key="card" className="zv-tab-enter @container">
          <div
            data-mcp-grid="true"
            className="grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3"
          >
            {list.map((svc) => (
              <McpServiceCard
                key={svc.serviceId}
                service={svc}
                projects={projects}
                projectMetaMap={projectMetaMap}
                bulkMode={bulkMode}
                selected={selectedNames.has(svc.name)}
                stripOpen={isStripOpen(`svc:${svc.name}`)}
                busy={busyNames.has(svc.name) || bulkBusy}
                onStripOpenChange={(next) => setStripOpen(`svc:${svc.name}`, next)}
                onToggleSelect={toggleSelectOne}
                onOpenDetail={onOpenDetail}
                onSleepOrWake={onSleepOrWake}
                onReconnect={onReconnect}
                onSaveScope={onSaveScope}
                onSaveClients={onSaveClients}
                onToggleEnable={onToggleEnable}
                onEditNote={
                  onSaveNote
                    ? (targetSvc) => setNoteTarget({ kind: 'service', service: targetSvc })
                    : undefined
                }
                onClearNote={onSaveNote ? (targetSvc) => void onSaveNote(targetSvc, '') : undefined}
              />
            ))}
          </div>
        </div>
      );
    }

    return (
      <div
        key="list"
        data-mcp-list="true"
        data-l2-strip-list="true"
        className="zv-tab-enter flex flex-col gap-2"
      >
        {list.map((svc) => (
          <McpServiceRow
            key={svc.serviceId}
            service={svc}
            projects={projects}
            projectMetaMap={projectMetaMap}
            bulkMode={bulkMode}
            selected={selectedNames.has(svc.name)}
            stripOpen={isStripOpen(`svc:${svc.name}`)}
            busy={busyNames.has(svc.name) || bulkBusy}
            onStripOpenChange={(next) => setStripOpen(`svc:${svc.name}`, next)}
            onToggleSelect={toggleSelectOne}
            onOpenDetail={onOpenDetail}
            onSleepOrWake={onSleepOrWake}
            onReconnect={onReconnect}
            onSaveScope={onSaveScope}
            onSaveClients={onSaveClients}
            onToggleEnable={onToggleEnable}
            onEditNote={
              onSaveNote
                ? (targetSvc) => setNoteTarget({ kind: 'service', service: targetSvc })
                : undefined
            }
            onClearNote={onSaveNote ? (targetSvc) => void onSaveNote(targetSvc, '') : undefined}
          />
        ))}
      </div>
    );
  };

  if (!loaded) {
    return (
      <div className="space-y-2.5 p-5" aria-busy="true">
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="h-14 animate-pulse rounded-[9px] bg-card-subtle" />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <h3 className="text-[0.9375rem] font-semibold text-foreground">
          {text.card.noServicesTitle}
        </h3>
        <p className="max-w-md text-[0.78125rem] leading-relaxed text-ink-3">
          {text.card.noServicesDesc}
        </p>
        <div className="mt-1 flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onSwitchToDiscovery}>
            {text.card.goLocalDiscovery}
          </Button>
          <Button type="button" size="sm" onClick={onOpenAddModal}>
            <Plus weight="bold" className="size-3.5" />
            <span>{text.actions.addMcp}</span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Main scroll region hosting filter toolbar and services */}
      <div
        data-mcp-scroll="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        {/* Canvas-blended single-row toolbar scrolling with the service catalog */}
        <div data-mcp-toolbar-wrap="true" className="bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5">
          <div
            data-mcp-toolbar="true"
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <div className="relative w-[224px] min-w-[180px] xl:w-[250px]">
                <MagnifyingGlass
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
                />
                <input
                  type="text"
                  value={query}
                  data-mcp-search="true"
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={text.toolbar.searchPlaceholder}
                  aria-label={text.toolbar.searchPlaceholder}
                  className="zv-search-input h-7.5"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label={text.actions.clear}
                    onClick={() => setQuery('')}
                    className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] text-ink-3 hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>

              <div data-mcp-status-filter={statusFilter} className="shrink-0">
                <Select
                  value={statusFilter}
                  onValueChange={(next) => setStatusFilter(next as McpStatusFilter)}
                >
                  <SelectTrigger
                    aria-label={t('upstreams.toolbar.statusFilterAria')}
                    className={cn(
                      'h-7.5 w-auto min-w-[6.5rem] shrink-0 gap-1.5 rounded-lg px-2.5 text-[13px] shadow-none',
                      statusFilter !== 'all'
                        ? 'zv-control-flat-active font-medium'
                        : 'zv-filter-idle',
                    )}
                  >
                    {statusFilter !== 'all' ? (
                      <span
                        aria-hidden="true"
                        data-mcp-status-dot={statusFilter}
                        className={cn(
                          'size-[6px] shrink-0 rounded-full',
                          statusFilter === 'active'
                            ? 'bg-[#19c5b1]'
                            : statusFilter === 'offline'
                              ? 'bg-[#ea580c] dark:bg-orange-500'
                              : 'bg-zinc-400 dark:bg-zinc-500',
                        )}
                      />
                    ) : null}
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="min-w-[7.5rem]">
                    <SelectItem value="all" className="h-7 text-[13px]">
                      {t('upstreams.toolbar.filterAllStatuses')}
                    </SelectItem>
                    <SelectItem value="active" className="h-7 text-[13px]">
                      {t('upstreams.toolbar.filterActive')}
                    </SelectItem>
                    <SelectItem value="offline" className="h-7 text-[13px]">
                      {t('upstreams.toolbar.filterOffline')}
                    </SelectItem>
                    <SelectItem value="disabled" className="h-7 text-[13px]">
                      {t('upstreams.toolbar.filterDisabled')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant={bulkMode ? 'default' : 'outline'}
                size="xs"
                data-mcp-bulk-toggle="true"
                onClick={() => {
                  if (bulkMode) {
                    setSelectedNames(new Set());
                    setBulkProjectsOpen(false);
                  }
                  setBulkMode((prev) => !prev);
                }}
                className="h-7.5 px-2.5 text-[13px]"
              >
                {bulkMode ? text.actions.bulkDone : text.actions.bulkManage}
              </Button>

              <Tooltip
                delay={0}
                content={grouped ? text.actions.groupByScopeOnTip : text.actions.groupByScopeOffTip}
                side="top"
                sideOffset={6}
              >
                <button
                  type="button"
                  aria-pressed={grouped}
                  aria-label={text.actions.groupByScope}
                  data-mcp-group-toggle="true"
                  onClick={() => setGrouped((prev) => !prev)}
                  className={cn(
                    'press zv-focus-ring inline-flex size-7.5 shrink-0 cursor-pointer items-center justify-center rounded-lg border shadow-none',
                    grouped ? 'zv-control-flat-active' : 'zv-control-flat',
                  )}
                >
                  <Folders className="size-3.5" aria-hidden="true" />
                </button>
              </Tooltip>

              <SegmentedIconSwitch
                value={viewMode}
                onChange={setViewMode}
                ariaLabel={`${text.actions.viewCard} / ${text.actions.viewList}`}
                groupAttrs={{ 'data-mcp-view-toggle': 'true' }}
                options={[
                  {
                    value: 'card',
                    label: text.actions.viewCard,
                    icon: <SquaresFour className="size-3.5" aria-hidden="true" />,
                    buttonAttrs: { 'data-mcp-view-mode': 'card' },
                  },
                  {
                    value: 'list',
                    label: text.actions.viewList,
                    icon: <ListBullets className="size-3.5" aria-hidden="true" />,
                    buttonAttrs: { 'data-mcp-view-mode': 'list' },
                  },
                ]}
              />
            </div>
          </div>

          {/* Scheme B Row-2 Bulk Bar */}
          <AnimatePresence initial={false}>
            {bulkMode ? (
              <motion.div
                key="mcp-bulk-bar"
                initial={reduce ? false : { opacity: 0, height: 0, y: -4 }}
                animate={{
                  opacity: 1,
                  height: 'auto',
                  y: 0,
                  transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
                }}
                exit={
                  reduce
                    ? undefined
                    : {
                        opacity: 0,
                        height: 0,
                        y: -4,
                        transition: { duration: 0.12, ease: EASE_OUT },
                      }
                }
                className="overflow-hidden"
              >
                <div className="pt-2">
                  <div
                    data-mcp-bulk-bar="true"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-card-subtle px-3 py-1.5 text-foreground"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        data-mcp-bulk-count={selectedIds.length}
                        className="text-[12px] font-semibold tabular-nums text-foreground"
                      >
                        {fmtMcpText(text.toolbar.selectedCount, { count: selectedIds.length })}
                      </span>
                      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border-strong" />
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={filtered.length === 0 || bulkBusy}
                        data-mcp-bulk-select-all="true"
                        onClick={() => setSelectedNames(new Set(filtered.map((s) => s.name)))}
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.selectAll}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={selectedIds.length === 0 || bulkBusy}
                        data-mcp-bulk-clear="true"
                        onClick={() => setSelectedNames(new Set())}
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.clearSelection}
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={selectedIds.length === 0 || bulkBusy}
                        data-mcp-bulk-global="true"
                        onClick={() =>
                          void runBatchAction(
                            selectedIds,
                            'setScope',
                            text.toasts.batchGlobalDone,
                            {
                              mode: 'all',
                              projects: [],
                            },
                          )
                        }
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.setGlobal}
                      </Button>

                      <Button
                        ref={bulkProjBtnRef}
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={selectedIds.length === 0 || bulkBusy}
                        data-mcp-bulk-projects="true"
                        onClick={() => {
                          setBulkDraftProjects([]);
                          setBulkProjectsOpen((prev) => !prev);
                        }}
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.bindProjects}
                      </Button>

                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={selectedIds.length === 0 || bulkBusy}
                        data-mcp-bulk-sleep="true"
                        onClick={() =>
                          void runBatchAction(selectedIds, 'sleep', text.toasts.batchSleepDone)
                        }
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.bulkSleep}
                      </Button>

                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={selectedIds.length === 0 || bulkBusy}
                        data-mcp-bulk-disable="true"
                        onClick={() =>
                          void runBatchAction(selectedIds, 'disable', text.toasts.batchDisableDone)
                        }
                        className="h-6.5 px-2 text-[0.71875rem]"
                      >
                        {text.toolbar.bulkDisable}
                      </Button>
                    </div>
                  </div>
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-5 py-14 text-center">
            <p className="text-[0.8125rem] font-medium text-ink-2">{text.card.noMatchTitle}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setQuery('');
                setStatusFilter('all');
              }}
            >
              {text.card.resetFilters}
            </Button>
          </div>
        ) : !grouped ? (
          <div className="px-5 pt-2 pb-6">{renderServiceCollection(filtered)}</div>
        ) : (
          <div className="flex flex-col px-5 pt-2 pb-6">
            {scopeGroups.map((group) => {
              const collapsed = collapsedGroups.has(group.id);
              const selectedInGroup = group.items.filter((x) => selectedNames.has(x.name)).length;
              return (
                <section key={group.id} data-mcp-scope-group={group.id} className="mb-0.5">
                  <McpScopeGroupHeader
                    group={group}
                    collapsed={collapsed}
                    bulkMode={bulkMode}
                    selectedCount={selectedInGroup}
                    busy={bulkBusy}
                    onEditNote={
                      onSaveProjectNote && group.kind === 'project' && group.projectId
                        ? () =>
                            setNoteTarget({
                              kind: 'project',
                              projectId: group.projectId as string,
                              title: group.title,
                              note: group.note ?? '',
                            })
                        : undefined
                    }
                    onToggleCollapse={() => toggleGroupCollapsed(group.id)}
                    onToggleSelectGroup={() => toggleSelectGroup(group)}
                    onSleepGroup={() => void handleSleepGroup(group)}
                  />
                  <CollapsibleSectionBody open={!collapsed} innerClassName="pt-1.5 pb-3">
                    {renderServiceCollection(group.items)}
                  </CollapsibleSectionBody>
                </section>
              );
            })}
          </div>
        )}
      </div>

      <McpBulkProjectsPopover
        open={bulkProjectsOpen}
        anchorRef={bulkProjBtnRef}
        projects={projectOptions}
        draftProjects={bulkDraftProjects}
        busy={bulkBusy}
        onDraftProjectsChange={setBulkDraftProjects}
        onClose={() => setBulkProjectsOpen(false)}
        onApply={() =>
          void runBatchAction(selectedIds, 'setScope', text.toasts.batchScopeDone, {
            mode: 'selected',
            projects: bulkDraftProjects,
          })
        }
      />

      <NoteEditDialog
        open={noteTarget !== null}
        targetKey={
          noteTarget
            ? noteTarget.kind === 'service'
              ? `mcp:${noteTarget.service.scope}/${noteTarget.service.name}`
              : `proj:${noteTarget.projectId}`
            : null
        }
        title={
          noteTarget
            ? noteTarget.kind === 'service'
              ? t(
                  resolveUpstreamNote(noteTarget.service)
                    ? 'upstreams.note.dialogTitleEdit'
                    : 'upstreams.note.dialogTitleAdd',
                  { name: noteTarget.service.name },
                )
              : t(
                  noteTarget.note.trim()
                    ? 'upstreams.groupNote.dialogTitleEdit'
                    : 'upstreams.groupNote.dialogTitleAdd',
                  { name: noteTarget.title },
                )
            : ''
        }
        description={
          noteTarget?.kind === 'project' ? t('upstreams.groupNote.hint') : t('upstreams.note.hint')
        }
        placeholder={
          noteTarget?.kind === 'project'
            ? t('upstreams.groupNote.placeholder')
            : t('upstreams.note.placeholder')
        }
        initialValue={
          noteTarget
            ? noteTarget.kind === 'service'
              ? resolveUpstreamNote(noteTarget.service)
              : noteTarget.note
            : ''
        }
        clearLabel={t('upstreams.note.clearBtn')}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setNoteTarget(null);
        }}
        onSave={async (nextNote) => {
          if (!noteTarget) return false;
          if (noteTarget.kind === 'service') {
            return onSaveNote ? onSaveNote(noteTarget.service, nextNote) : false;
          }
          return onSaveProjectNote ? onSaveProjectNote(noteTarget.projectId, nextNote) : false;
        }}
      />
    </div>
  );
}
