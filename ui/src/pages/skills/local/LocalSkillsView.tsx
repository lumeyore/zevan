import { useCallback, useEffect, useMemo } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CollapsibleSectionBody } from '@/components/motion/tab-motion';
import { type SkillsViewMode, useSingleOpenStrip } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import type { SkillClientDto, SkillSummaryDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import {
  SkillGroupNoteDialog,
  useSkillGroupNotesController,
} from '@/pages/skills/library/SkillNoteDialog';
import { findSharedTarget } from '@/pages/skills/library/skill-helpers';
import { type SkillsScrollBridge, useRestoreSkillsScroll } from '@/pages/skills/use-skills-scroll';
import { BatchAdoptModal } from './BatchAdoptModal';
import { BatchMigrateToSharedModal } from './BatchMigrateToSharedModal';
import { LocalBulkBar } from './LocalBulkBar';
import { LocalCompareBranchesModal } from './LocalCompareBranchesModal';
import { LocalDirectoryHeader } from './LocalDirectoryHeader';
import { LocalMultiRemoveModal } from './LocalMultiRemoveModal';
import { LocalSkillCard } from './LocalSkillCard';
import { LocalSkillRow } from './LocalSkillRow';
import { LocalSkillSectionHeader } from './LocalSkillSectionHeader';
import {
  canMigrateEntryToShared,
  type MigrateSkillToSharedRequest,
  type MigrateSkillToSharedResult,
} from './local-skill-actions';
import {
  type AggregatedLocalSkillGroup,
  buildSkillGroupKey,
  resolveMigratableLocationForGroup,
} from './local-skill-aggregation';
import {
  buildLocalGroupMigratePlan,
  collectLocalGroupAdoptPlan,
  getLocalSectionSelectionKeys,
  partitionLocalScopeSkills,
  toggleSelectionKeysBatch,
} from './local-skill-groups';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  buildLocalEntrySelectionKey,
  type CompareSkillVersionContext,
  type ExternalSkillPreviewTarget,
  isSharedSkillTarget,
  type LocalSkillFilter,
  type LocalSkillSelectionItem,
} from './local-skills-helpers';
import {
  buildAggregatedSkillFromEntry,
  buildGroupLocalStripProps,
  buildSingleLocalStripProps,
} from './local-strip-helpers';
import { MigrateToSharedModal } from './MigrateToSharedModal';
import { useLocalSkillsController } from './use-local-skills-controller';
import { useLocalStripActions } from './use-local-strip-actions';

export type {
  CompareSkillVersionContext,
  ExternalSkillPreviewTarget,
  MigrateSkillToSharedRequest,
  MigrateSkillToSharedResult,
};
export { ALL_LOCAL_CLIENTS_TARGET_ID };

export interface LocalSkillsViewProps {
  /** Navigates to library skill detail for an imported skill */
  onOpenLibrarySkill?: (skillId: string) => void;
  /** Opens read-only local skill preview when viewing an unmanaged folder */
  onOpenExternalPreview?: (target: ExternalSkillPreviewTarget) => void;
  /** Opens version drift comparison modal against a matching library skill */
  onCompareVersion?: (context: CompareSkillVersionContext) => void;
  /** Optional custom migration handler overriding default API endpoint */
  onMigrateToShared?: (request: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>;
  /** Fires after local mutations change installed entries */
  onSkillsChanged?: () => void;
  /** Optional callback to refresh central Skill Library alongside local rescan */
  onRefreshLibrary?: () => unknown;
  /** Library skills used by Magpie strip controls to resolve managed targets */
  librarySkills?: readonly SkillSummaryDto[];
  /** Full client target descriptors used by Magpie strip controls */
  clientTargets?: readonly SkillClientDto[];
  /** Incrementing trigger bypassing cache to rescan local skill directories */
  refreshTrigger?: number;
  /** Controlled visibility flag from parent tabbed shell */
  active?: boolean;
  /** Controlled active client target ID (`null` or `__all__` denotes All Clients) */
  activeTargetId?: string | null;
  onActiveTargetIdChange?: (targetId: string) => void;
  /** Controlled search query */
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  /** Controlled import status filter */
  filter?: LocalSkillFilter;
  onFilterChange?: (filter: LocalSkillFilter) => void;
  /** Controlled bulk selection mode toggle */
  bulkMode?: boolean;
  onBulkModeChange?: (next: boolean) => void;
  /** Controlled card/list view mode */
  viewMode?: SkillsViewMode;
  onViewModeChange?: (mode: SkillsViewMode) => void;
  /** Controlled smart-grouping toggle (`true` by default) */
  groupBySkill?: boolean;
  onGroupBySkillChange?: (grouped: boolean) => void;
  /** Scroll persistence bridge managed by SkillsPage */
  scrollBridge?: SkillsScrollBridge;
  /** Library git source URLs keyed by skill ID for resolving imported skill icons */
  librarySourceRefs?: ReadonlyMap<string, string>;
  onLocalCountChange?: (count: number) => void;
  className?: string;
}

const LOCAL_CENTER_CLS = 'flex flex-1 items-center justify-center p-8 text-[0.8125rem] text-ink-3';
const EMPTY_PANE_CLS =
  'flex min-h-[260px] flex-col items-center justify-center gap-2.5 p-8 text-center';
const SCROLL_PANE_CLS = 'zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-canvas p-0';

/** Full-width cross-client Local Skills explorer with Magpie tri-state strip, 3-case aggregation, and batch migration */
export function LocalSkillsView({
  onOpenLibrarySkill,
  onOpenExternalPreview,
  onCompareVersion,
  onMigrateToShared,
  onSkillsChanged,
  onRefreshLibrary,
  librarySkills,
  clientTargets,
  refreshTrigger = 0,
  active: activeProp,
  activeTargetId: activeTargetIdProp,
  onActiveTargetIdChange,
  searchQuery: searchQueryProp,
  onSearchQueryChange,
  filter: filterProp,
  onFilterChange,
  bulkMode: bulkModeProp,
  onBulkModeChange,
  viewMode: viewModeProp,
  onViewModeChange,
  groupBySkill: groupBySkillProp,
  onGroupBySkillChange,
  scrollBridge,
  librarySourceRefs,
  onLocalCountChange,
  className,
}: LocalSkillsViewProps) {
  const c = useLocalSkillsController({
    onOpenLibrarySkill,
    onOpenExternalPreview,
    onCompareVersion,
    onMigrateToShared,
    onSkillsChanged,
    clientTargets,
    refreshTrigger,
    activeProp,
    activeTargetIdProp,
    onActiveTargetIdChange,
    searchQueryProp,
    onSearchQueryChange,
    filterProp,
    onFilterChange,
    bulkModeProp,
    onBulkModeChange,
    viewModeProp,
    onViewModeChange,
    groupBySkillProp,
    onGroupBySkillChange,
    librarySourceRefs,
  });

  const {
    t,
    clients,
    sharedClient,
    otherClients,
    loading,
    loadError,
    forceRefresh,
    refreshLocalAfterMutation,
    getClientLabel,
    scopeState,
    clientMetaMap,
    ensureClientMetaMap,
    resolvedClientTargets,
  } = c;
  const { setContainerRef, handleScroll, markUserInteraction } = useRestoreSkillsScroll({
    active: activeProp ?? true,
    ready: !(loading && clients.length === 0),
    bridge: scrollBridge,
  });
  const {
    isAllClients,
    isSearching,
    activeClient,
    allUniqueTotalCount,
    allUniqueMatchedCount,
    searchMatchCounts,
    allGroupByKey,
    visibleGroups,
    visibleItems,
    sharedSkillKeys,
  } = scopeState;

  useEffect(() => {
    if (!loading && !loadError && !c.refreshing) onLocalCountChange?.(allUniqueTotalCount);
  }, [allUniqueTotalCount, loading, loadError, c.refreshing, onLocalCountChange]);
  useEffect(() => {
    if (
      (activeProp ?? true) &&
      (!clientTargets || clientTargets.length === 0) &&
      !clientMetaMap &&
      clients.length > 0
    ) {
      void ensureClientMetaMap();
    }
  }, [activeProp, clientMetaMap, clientTargets, clients.length, ensureClientMetaMap]);

  const librarySkillById = useMemo(() => {
    const map = new Map<string, SkillSummaryDto>();
    for (const skill of librarySkills ?? []) map.set(skill.id, skill);
    return map;
  }, [librarySkills]);

  const sharedDirDisplayPath = useMemo(
    () => findSharedTarget(resolvedClientTargets)?.globalDir ?? sharedClient?.rootDir ?? null,
    [resolvedClientTargets, sharedClient?.rootDir],
  );

  const handleStripRefreshAll = useCallback(async () => {
    await onRefreshLibrary?.();
    await refreshLocalAfterMutation();
  }, [onRefreshLibrary, refreshLocalAfterMutation]);

  const stripActions = useLocalStripActions({
    clients: resolvedClientTargets,
    librarySkillById,
    onRefreshAll: handleStripRefreshAll,
  });
  const batchJobs = useOptionalSkillBatchJobs();
  const groupNoteCtrl = useSkillGroupNotesController({
    autoLoadIfEmpty: librarySkills === undefined && clients.length > 0,
    active: activeProp,
    onChanged: onSkillsChanged,
  });

  const localPartitions = useMemo(
    () => partitionLocalScopeSkills(scopeState, librarySourceRefs),
    [librarySourceRefs, scopeState],
  );

  const validStripKeys = useMemo(() => {
    if (activeProp === false || c.bulkMode) return new Set<string>();
    const keys = new Set<string>();
    if (c.groupBySkill && localPartitions.hasGroups) {
      for (const section of localPartitions.sections) {
        keys.add(`group:${section.key}`);
      }
    }
    if (isAllClients) {
      for (const group of visibleGroups) {
        if (group.kind !== 'diff_versions') keys.add(`item:${group.key}`);
      }
    } else {
      for (const { client, entry } of visibleItems) {
        const matched = allGroupByKey.get(buildSkillGroupKey(entry));
        if (matched?.kind !== 'diff_versions') {
          keys.add(`item:${buildLocalEntrySelectionKey(client.targetId, entry.path)}`);
        }
      }
    }
    return keys;
  }, [
    activeProp,
    allGroupByKey,
    c.bulkMode,
    c.groupBySkill,
    isAllClients,
    localPartitions,
    visibleGroups,
    visibleItems,
  ]);

  const { isStripOpen, setStripOpen, closeAllStrips } = useSingleOpenStrip(validStripKeys);

  useEffect(() => {
    void c.viewMode;
    void scopeState.activeClient?.targetId;
    void c.groupBySkill;
    closeAllStrips();
  }, [c.groupBySkill, c.viewMode, closeAllStrips, scopeState.activeClient?.targetId]);

  if (loading && clients.length === 0) {
    return (
      <div data-local-skills-view="loading" className={cn(LOCAL_CENTER_CLS, className)}>
        {t('skills.local.loading')}
      </div>
    );
  }

  if (loadError && clients.length === 0) {
    return (
      <div
        data-local-skills-view="error"
        className={cn(
          'flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center',
          className,
        )}
      >
        <p className="text-[0.8125rem] text-ink-2">{loadError}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void forceRefresh()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  return (
    <div
      data-local-skills-view="ready"
      className={cn(
        'relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)] text-foreground',
        className,
      )}
    >
      {loadError ? (
        <div
          data-local-inline-error="true"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/5 px-6 py-2 text-[0.75rem]"
        >
          <span className="truncate text-destructive">{loadError}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => void forceRefresh()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : null}

      <div
        ref={setContainerRef}
        data-local-scroll="true"
        onScroll={handleScroll}
        onWheel={markUserInteraction}
        onTouchStart={markUserInteraction}
        onPointerDown={markUserInteraction}
        className={SCROLL_PANE_CLS}
      >
        <LocalDirectoryHeader
          sharedClient={sharedClient}
          otherClients={otherClients}
          isAllClients={isAllClients}
          activeClient={activeClient}
          allClientsCount={isSearching ? allUniqueMatchedCount : allUniqueTotalCount}
          activeClientCount={
            activeClient
              ? isSearching
                ? (searchMatchCounts.get(activeClient.targetId) ?? 0)
                : activeClient.entries.length
              : 0
          }
          activeClientReadsUniversal={c.activeClientReadsUniversal}
          searchMatchCounts={searchMatchCounts}
          isSearching={isSearching}
          getClientLabel={getClientLabel}
          onSelectClient={c.handleSelectClient}
          onOpenClientDir={(rootDir) => void c.openClientRootDir(rootDir)}
          dirLinkStatus={c.activeDirLinkStatus}
          dirLinkTooltip={c.activeDirLinkTooltip}
          searchQuery={c.searchQuery}
          onSearchChange={c.setSearchQuery}
          filter={c.filter}
          visibleEntryCount={c.visibleRowCount}
          bulkMode={c.bulkMode}
          bulkBar={
            c.bulkMode ? (
              <LocalBulkBar
                selectedCount={c.bulkSelectedCount}
                visibleEntryCount={c.visibleRowCount}
                allVisibleSelected={c.allVisibleSelected}
                visibleUnimportedCount={c.visibleUnimportedSelectionKeys.length}
                allVisibleUnimportedSelected={c.allVisibleUnimportedSelected}
                selectedUnimportedCount={
                  isAllClients ? c.selectedAdoptableGroupsCount : c.selectedUnimportedItemsCount
                }
                uniqueAdoptCount={c.uniqueAdoptCount}
                includesUnmanaged={c.bulkIncludesUnmanaged}
                skippedDiffConflictCount={c.selectedDiffConflictCount}
                canMigrate={c.batchMigratePlan.totalSelected > 0}
                onToggleSelectAll={c.handleToggleSelectAllVisible}
                onSelectAllUnimported={c.handleSelectAllUnimported}
                onAdopt={c.handleBulkAdoptClick}
                onMigrateToShared={() => void c.handleOpenBatchMigrate()}
                onRequestRemove={() => c.setBulkRemoveOpen(true)}
              />
            ) : null
          }
          onOpenDirectory={() => activeClient && void c.openClientRootDir(activeClient.rootDir)}
          onFilterChange={c.setFilter}
          onToggleBulkMode={c.handleToggleBulkMode}
          viewMode={c.viewMode}
          onViewModeChange={c.setViewMode}
          groupBySkill={c.groupBySkill}
          onGroupBySkillChange={c.setGroupBySkill}
        />

        {c.visibleRowCount === 0 ? (
          <div className={EMPTY_PANE_CLS}>
            <p className="text-[0.8125rem] text-ink-3">
              {c.isEmptyDueToSearchQuery
                ? t('skills.local.searchEmpty', { query: c.trimmedQuery })
                : c.isEmptyFiltered
                  ? t('skills.local.emptyFiltered')
                  : t('skills.local.emptyDirectory')}
            </p>
            {c.isEmptyDueToSearchQuery ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-local-empty-clear-search="true"
                onClick={() => c.setSearchQuery('')}
              >
                {t('skills.local.clearSearch')}
              </Button>
            ) : c.isEmptyFiltered ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-local-reset-filter="true"
                onClick={() => c.setFilter('all')}
              >
                {t('skills.local.resetFilter')}
              </Button>
            ) : null}
          </div>
        ) : isAllClients || activeClient ? (
          (() => {
            const listCls =
              c.viewMode === 'grid'
                ? 'grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3'
                : 'flex flex-col gap-1.5';

            const sharedStripHandlers = {
              onOpenDetail: c.handleOpenDetail,
              onSync: (targetEntry: Parameters<typeof c.handleSync>[0]) =>
                void c.handleSync(targetEntry),
              onRepair: (targetEntry: Parameters<typeof c.handleRepair>[0]) =>
                void c.handleRepair(targetEntry),
              onCompareEntry: c.handleCompareEntry,
              onAdoptEntry: c.handleAdoptEntry,
              onOpenFolder: (path: string) => void c.openSkillDir(path),
              onRequestRemoveSingle: (
                targetEntry: Parameters<typeof c.handleOpenDetail>[0],
                targetClient: Parameters<typeof c.handleOpenDetail>[1],
              ) => c.setRemoveTarget({ entry: targetEntry, client: targetClient }),
              onStripToggleShared: (item: AggregatedLocalSkillGroup) =>
                stripActions.toggleSingleTarget(item, { kind: 'shared' }),
              onStripToggleClient: (item: AggregatedLocalSkillGroup, target: { id: string }) =>
                stripActions.toggleSingleTarget(item, { kind: 'client', clientId: target.id }),
              onStripToggleAll: (item: AggregatedLocalSkillGroup) =>
                stripActions.toggleSingleTarget(item, { kind: 'all' }),
            };

            const renderAggregatedItem = (
              group: AggregatedLocalSkillGroup,
              inRepoGroup = false,
            ) => {
              const migratableLoc = resolveMigratableLocationForGroup(group, sharedClient);
              const ItemComponent = c.viewMode === 'grid' ? LocalSkillCard : LocalSkillRow;
              const stripState =
                group.kind === 'diff_versions'
                  ? null
                  : buildSingleLocalStripProps(group, resolvedClientTargets, librarySkillById);
              return (
                <ItemComponent
                  key={group.key}
                  group={group}
                  logoId={librarySkillById.get(group.librarySkillId ?? '')?.logoId}
                  inRepoGroup={inRepoGroup}
                  sharedClient={sharedClient}
                  librarySourceRefs={librarySourceRefs}
                  expanded={c.expandedDiffKeys.has(group.key)}
                  busyPath={c.busyPath}
                  stripItem={group}
                  stripState={stripState}
                  stripBusy={stripActions.isItemBusy(group.key)}
                  stripSharedBusy={stripActions.isItemSharedBusy(group.key)}
                  stripOpen={isStripOpen(`item:${group.key}`)}
                  onStripOpenChange={(next) => setStripOpen(`item:${group.key}`, next)}
                  bulkMode={c.bulkMode}
                  selected={c.selectedKeys.has(group.key)}
                  onToggleSelect={() => c.handleToggleRowKey(group.key)}
                  onToggleExpand={c.handleToggleExpandGroup}
                  onCompareGroup={c.handleCompareGroup}
                  onAdoptBranch={(targetEntry) => void c.handleAdoptBranch(targetEntry)}
                  onMigrateToShared={
                    migratableLoc || group.kind === 'diff_versions'
                      ? (targetEntry, targetClient) =>
                          void c.handleRequestMigrateToShared(targetEntry, targetClient)
                      : undefined
                  }
                  onRequestRemoveMulti={(targetGroup) => {
                    c.setMultiRemoveTarget({
                      title: targetGroup.title,
                      locations: targetGroup.locations,
                    });
                    c.setMultiRemoveOpen(true);
                  }}
                  {...sharedStripHandlers}
                />
              );
            };

            const renderClientItem = (
              { client, entry }: LocalSkillSelectionItem,
              inRepoGroup = false,
            ) => {
              const selectionKey = buildLocalEntrySelectionKey(client.targetId, entry.path);
              const showUniversalNote =
                c.activeClientReadsUniversal &&
                !isSharedSkillTarget(client) &&
                sharedSkillKeys.has(buildSkillGroupKey(entry));
              const ItemComponent = c.viewMode === 'grid' ? LocalSkillCard : LocalSkillRow;
              const matchedGroup = allGroupByKey.get(buildSkillGroupKey(entry));
              const stripItem =
                matchedGroup ??
                buildAggregatedSkillFromEntry(client, entry, getClientLabel(client));
              const stripState =
                stripItem.kind === 'diff_versions'
                  ? null
                  : buildSingleLocalStripProps(stripItem, resolvedClientTargets, librarySkillById);
              return (
                <ItemComponent
                  key={selectionKey}
                  entry={entry}
                  logoId={librarySkillById.get(entry.librarySkillId ?? '')?.logoId}
                  inRepoGroup={inRepoGroup}
                  client={client}
                  sharedClient={sharedClient}
                  librarySourceRefs={librarySourceRefs}
                  alreadyInUniversal={showUniversalNote}
                  busyPath={c.busyPath}
                  stripItem={stripItem}
                  stripState={stripState}
                  stripBusy={stripActions.isItemBusy(stripItem.key)}
                  stripSharedBusy={stripActions.isItemSharedBusy(stripItem.key)}
                  stripOpen={isStripOpen(`item:${selectionKey}`)}
                  onStripOpenChange={(next) => setStripOpen(`item:${selectionKey}`, next)}
                  bulkMode={c.bulkMode}
                  selected={c.selectedKeys.has(selectionKey)}
                  onToggleSelect={() => c.handleToggleRowKey(selectionKey)}
                  onMigrateToShared={
                    canMigrateEntryToShared(entry, client, sharedClient)
                      ? (targetEntry, targetClient) =>
                          void c.handleRequestMigrateToShared(targetEntry, targetClient)
                      : undefined
                  }
                  {...sharedStripHandlers}
                />
              );
            };

            const renderCollection = (
              sectionItems: readonly (AggregatedLocalSkillGroup | LocalSkillSelectionItem)[],
              wrapperCls: string,
              inRepoGroup = false,
            ) => (
              <div key={c.viewMode} className={cn('zv-tab-enter @container', wrapperCls)}>
                <div
                  data-local-skills-list={c.viewMode === 'list' ? 'true' : undefined}
                  data-local-skills-grid={c.viewMode === 'grid' ? 'true' : undefined}
                  className={listCls}
                >
                  {isAllClients
                    ? (sectionItems as readonly AggregatedLocalSkillGroup[]).map((group) =>
                        renderAggregatedItem(group, inRepoGroup),
                      )
                    : (sectionItems as readonly LocalSkillSelectionItem[]).map((item) =>
                        renderClientItem(item, inRepoGroup),
                      )}
                </div>
              </div>
            );

            if (c.groupBySkill && localPartitions.hasGroups) {
              return (
                <div data-local-skills-grouped="true" className="flex flex-col px-5 pt-2 pb-6">
                  {localPartitions.sections.map((section) => {
                    const collapsed = c.collapsedSkillGroupKeys.has(section.key);
                    const sectionDisplayTitle =
                      section.kind === 'standalone'
                        ? t('skills.library.standaloneSection')
                        : section.title;
                    const sectionKeys = getLocalSectionSelectionKeys(section.items, isAllClients);
                    const sectionSelectedCount = sectionKeys.filter((k) =>
                      c.selectedKeys.has(k),
                    ).length;
                    const adoptCount = collectLocalGroupAdoptPlan(section.items, isAllClients)
                      .candidates.length;
                    const migrateCount = buildLocalGroupMigratePlan({
                      items: section.items,
                      isAllClients,
                      allClients: clients,
                      sharedClient,
                      getClientLabel,
                      metadataMap: clientMetaMap ?? undefined,
                    }).movable.length;

                    const sectionStripItems = isAllClients
                      ? (section.items as readonly AggregatedLocalSkillGroup[])
                      : (section.items as readonly LocalSkillSelectionItem[]).map(
                          ({ client, entry }) =>
                            allGroupByKey.get(buildSkillGroupKey(entry)) ??
                            buildAggregatedSkillFromEntry(client, entry, getClientLabel(client)),
                        );
                    const sectionStripState =
                      sectionStripItems.length > 0
                        ? buildGroupLocalStripProps(
                            sectionStripItems,
                            resolvedClientTargets,
                            librarySkillById,
                          )
                        : null;

                    const sectionMeta = { key: section.key, title: sectionDisplayTitle };
                    const toggleSectionTarget = (
                      target: Parameters<typeof stripActions.toggleGroupTarget>[3],
                    ) =>
                      stripActions.toggleGroupTarget(
                        section.key,
                        sectionDisplayTitle,
                        sectionStripItems,
                        target,
                      );

                    return (
                      <section key={section.key} data-local-skill-section={section.key}>
                        <LocalSkillSectionHeader
                          sectionKey={section.key}
                          kind={section.kind}
                          title={sectionDisplayTitle}
                          avatarUrl={section.avatarUrl}
                          count={section.items.length}
                          collapsed={collapsed}
                          note={groupNoteCtrl.groupNotes[section.key] ?? null}
                          onEditNote={
                            !c.bulkMode
                              ? () =>
                                  groupNoteCtrl.openGroupNoteEditor(
                                    section.key,
                                    sectionDisplayTitle,
                                  )
                              : undefined
                          }
                          bulkMode={c.bulkMode}
                          selectedCount={sectionSelectedCount}
                          onToggleSelectGroup={() =>
                            c.setSelectedKeys((prev) =>
                              toggleSelectionKeysBatch(
                                prev,
                                sectionKeys,
                                sectionSelectedCount < sectionKeys.length,
                              ),
                            )
                          }
                          adoptableCount={adoptCount}
                          migratableCount={migrateCount}
                          stripState={sectionStripState}
                          sharedPath={sharedDirDisplayPath}
                          groupBusy={stripActions.isGroupBusy(section.key)}
                          groupSharedBusy={stripActions.isGroupSharedBusy(section.key)}
                          activeGroupJob={batchJobs?.getActiveGroupJob(section.key) ?? null}
                          stripOpen={isStripOpen(`group:${section.key}`)}
                          onStripOpenChange={(next) => setStripOpen(`group:${section.key}`, next)}
                          onToggleCollapse={c.handleToggleCollapseSkillGroup}
                          onAdoptGroup={() => c.handleGroupAdopt(section.items, sectionMeta)}
                          onMigrateGroup={() =>
                            void c.handleGroupMigrate(section.items, sectionMeta)
                          }
                          onToggleGroupShared={() => toggleSectionTarget({ kind: 'shared' })}
                          onToggleGroupClient={(target) =>
                            toggleSectionTarget({ kind: 'client', clientId: target.id })
                          }
                          onToggleGroupAll={() => toggleSectionTarget({ kind: 'all' })}
                        />
                        <CollapsibleSectionBody open={!collapsed}>
                          {renderCollection(section.items, 'pt-1.5 pb-3', section.kind === 'repo')}
                        </CollapsibleSectionBody>
                      </section>
                    );
                  })}
                </div>
              );
            }

            return renderCollection(isAllClients ? visibleGroups : visibleItems, 'px-5 pt-2 pb-6');
          })()
        ) : null}
      </div>

      <BatchAdoptModal
        open={c.adoptModalOpen}
        onOpenChange={c.setAdoptModalOpen}
        candidates={c.adoptCandidates}
        skippedConflictNames={c.adoptSkippedConflicts}
        defaultReplaceWithLink={c.adoptReplaceDefault}
        groupKey={c.adoptGroupMeta?.key}
        groupTitle={c.adoptGroupMeta?.title}
        onEnqueued={() => {
          c.setSelectedKeys(new Set());
          c.setBulkMode(false);
        }}
        onAdopted={() => {
          c.setSelectedKeys(new Set());
          c.setBulkMode(false);
          void refreshLocalAfterMutation();
        }}
      />

      <MigrateToSharedModal
        open={c.migrateModalOpen}
        onOpenChange={c.setMigrateModalOpen}
        target={c.migrateTarget}
        sharedDir={sharedClient?.rootDir}
        onSubmitMigration={c.effectiveMigrateHandler}
        onMigrated={refreshLocalAfterMutation}
      />

      <BatchMigrateToSharedModal
        open={c.batchMigrateOpen}
        onOpenChange={c.handleBatchMigrateOpenChange}
        plan={c.activeBatchMigratePlan}
        sharedDir={sharedClient?.rootDir}
        onSubmitMigration={c.effectiveMigrateHandler}
        groupKey={c.migrateGroupMeta?.key}
        groupTitle={c.migrateGroupMeta?.title}
        onEnqueued={() => {
          c.setSelectedKeys(new Set());
          c.setBulkMode(false);
        }}
        onMigrated={async () => {
          c.setSelectedKeys(new Set());
          c.setBulkMode(false);
          await refreshLocalAfterMutation();
        }}
      />

      <LocalMultiRemoveModal
        open={c.multiRemoveOpen}
        onOpenChange={c.setMultiRemoveOpen}
        target={c.multiRemoveTarget}
        onRemoved={refreshLocalAfterMutation}
      />

      <LocalCompareBranchesModal
        open={c.compareBranchesOpen}
        onOpenChange={c.setCompareBranchesOpen}
        target={c.compareBranchesTarget}
        onImportLocation={(loc) => c.handleAdoptBranch(loc.entry)}
      />

      <SkillGroupNoteDialog controller={groupNoteCtrl} />

      <ConfirmDialog
        open={c.removeSpec !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            c.setRemoveTarget(null);
            c.setBulkRemoveOpen(false);
          }
        }}
        title={c.removeSpec?.title ?? ''}
        description={c.removeSpec?.description ?? ''}
        confirmText={c.removeSpec?.confirmText ?? ''}
        busy={c.removeSpec?.busy}
        destructive
        onConfirm={c.removeSpec?.onConfirm ?? (() => {})}
      />

      <ConfirmDialog
        open={stripActions.confirmSpec !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) stripActions.dismissConfirm();
        }}
        title={stripActions.confirmSpec?.title ?? ''}
        description={stripActions.confirmSpec?.description ?? ''}
        confirmText={stripActions.confirmSpec?.confirmText ?? ''}
        busy={stripActions.confirmSpec?.busy}
        destructive={stripActions.confirmSpec?.destructive ?? true}
        onConfirm={stripActions.confirmSpec?.onConfirm ?? (() => {})}
      />
    </div>
  );
}
