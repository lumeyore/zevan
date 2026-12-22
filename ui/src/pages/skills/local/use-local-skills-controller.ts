import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SkillsViewMode } from '@/components/skills';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import { pruneSelectionSet, toggleSelectionSet } from '@/lib/skill-boundary';
import {
  type ClientInstalledViewDto,
  listSkillClients,
  openLocalPathWithFallback,
  openSkillPath,
  repairSkillInstall,
  revealDirectory,
  type ScannedInstalledEntryDto,
  type SkillClientDto,
  syncSkillInstall,
} from '@/lib/skills-api';
import type { BatchAdoptCandidate } from './BatchAdoptModal';
import type { LocalCompareBranchesTarget } from './LocalCompareBranchesModal';
import type { LocalMultiRemoveTarget } from './LocalMultiRemoveModal';
import {
  adoptSingleLocalEntry,
  countUniqueAdoptEntries,
  dedupeTargetEntriesByPath,
  defaultMigrateSkillToShared,
  type MigrateSkillToSharedRequest,
  type MigrateSkillToSharedResult,
  resolveClientReadsGlobalUniversal,
  resolveLocalRemoveConfirmSpec,
  runLocalEntryMaintenance,
} from './local-skill-actions';
import {
  type AggregatedLocalSkillGroup,
  type BatchMigratePlan,
  buildBatchMigratePlan,
  buildMigrateTargetWithShadowing,
  deriveLocalScopeViewState,
  resolveCompareContextForGroup,
  resolveExternalPreviewForLocalEntry,
  resolveTwoDifferingBranches,
} from './local-skill-aggregation';
import {
  buildLocalGroupMigratePlan,
  collectLocalGroupAdoptPlan,
  type LocalGroupableItem,
} from './local-skill-groups';
import { resolveLocalEntrySourceUrl } from './local-skill-item-model';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  buildLocalEntrySelectionKey,
  type CompareSkillVersionContext,
  type ExternalSkillPreviewTarget,
  isEntryAdoptable,
  isEntryInLibrary,
  isManagedRemovable,
  isSharedSkillTarget,
  isUnmanagedDanglingLink,
  type LocalSkillFilter,
  type LocalSkillSelectionItem,
  resolveActiveDirLinkTooltip,
  resolveClientDirLinkStatus,
  resolveEntryLinkTarget,
  splitLocalClients,
} from './local-skills-helpers';
import {
  enqueueLocalBulkRemoveBatch,
  runInlineLocalBulkRemove,
  runInlineLocalSingleRemove,
} from './local-strip-batch';
import { synthesizeClientTargets } from './local-strip-helpers';
import type { MigrateToSharedTarget } from './MigrateToSharedModal';
import { useLocalClients } from './use-local-clients';

export interface UseLocalSkillsControllerParams {
  onOpenLibrarySkill?: (skillId: string) => void;
  onOpenExternalPreview?: (target: ExternalSkillPreviewTarget) => void;
  onCompareVersion?: (context: CompareSkillVersionContext) => void;
  onMigrateToShared?: (request: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>;
  onSkillsChanged?: () => void;
  clientTargets?: readonly SkillClientDto[];
  refreshTrigger: number;
  activeProp?: boolean;
  activeTargetIdProp?: string | null;
  onActiveTargetIdChange?: (targetId: string) => void;
  searchQueryProp?: string;
  onSearchQueryChange?: (query: string) => void;
  filterProp?: LocalSkillFilter;
  onFilterChange?: (filter: LocalSkillFilter) => void;
  bulkModeProp?: boolean;
  onBulkModeChange?: (next: boolean) => void;
  viewModeProp?: SkillsViewMode;
  onViewModeChange?: (mode: SkillsViewMode) => void;
  groupBySkillProp?: boolean;
  onGroupBySkillChange?: (grouped: boolean) => void;
  librarySourceRefs?: ReadonlyMap<string, string>;
}

function useControlledProp<T>(
  prop: T | undefined,
  initial: T | (() => T),
  onChange?: (next: T) => void,
): [T, (next: T) => void] {
  const [inner, setInner] = useState<T>(initial);
  const value = prop !== undefined ? prop : inner;
  const setValue = useCallback(
    (next: T) => {
      if (prop === undefined) setInner(next);
      onChange?.(next);
    },
    [prop, onChange],
  );
  return [value, setValue];
}

/** Coordinates client scanning, 3-case aggregation, bulk selection, and modals for LocalSkillsView */
export function useLocalSkillsController({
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
}: UseLocalSkillsControllerParams) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const isVisibilityControlled = activeProp !== undefined;
  const active = activeProp ?? true;

  const handleTargetIdChange = useCallback(
    (next: string | null) => {
      if (next !== null) onActiveTargetIdChange?.(next);
    },
    [onActiveTargetIdChange],
  );

  const [activeTargetId, setActiveTargetId] = useControlledProp<string | null>(
    activeTargetIdProp,
    ALL_LOCAL_CLIENTS_TARGET_ID,
    onActiveTargetIdChange ? handleTargetIdChange : undefined,
  );
  const [searchQuery, setSearchQuery] = useControlledProp(searchQueryProp, '', onSearchQueryChange);
  const [filter, setFilter] = useControlledProp<LocalSkillFilter>(
    filterProp,
    'all',
    onFilterChange,
  );
  const [bulkMode, setBulkMode] = useControlledProp(bulkModeProp, false, onBulkModeChange);
  const [viewMode, setViewMode] = useControlledProp<SkillsViewMode>(
    viewModeProp,
    'grid',
    onViewModeChange,
  );
  const [groupBySkill, setGroupBySkill] = useControlledProp(
    groupBySkillProp,
    true,
    onGroupBySkillChange,
  );
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [collapsedSkillGroupKeys, setCollapsedSkillGroupKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedDiffKeys, setExpandedDiffKeys] = useState<Set<string>>(() => new Set());
  const [busyPath, setBusyPath] = useState<string | null>(null);

  const trimmedQuery = searchQuery.trim();
  const activeTargetIdRef = useRef(activeTargetId);
  activeTargetIdRef.current = activeTargetId;

  const [adoptCandidates, setAdoptCandidates] = useState<BatchAdoptCandidate[]>([]);
  const [adoptSkippedConflicts, setAdoptSkippedConflicts] = useState<string[]>([]);
  const [adoptReplaceDefault, setAdoptReplaceDefault] = useState(false);
  const [adoptGroupMeta, setAdoptGroupMeta] = useState<{ key: string; title: string } | null>(null);
  const [adoptModalOpen, setAdoptModalOpen] = useState(false);
  const [migrateTarget, setMigrateTarget] = useState<MigrateToSharedTarget | null>(null);
  const [migrateModalOpen, setMigrateModalOpen] = useState(false);
  const [batchMigrateOpen, setBatchMigrateOpen] = useState(false);
  const [overrideMigratePlan, setOverrideMigratePlan] = useState<BatchMigratePlan | null>(null);
  const [migrateGroupMeta, setMigrateGroupMeta] = useState<{ key: string; title: string } | null>(
    null,
  );

  const [multiRemoveTarget, setMultiRemoveTarget] = useState<LocalMultiRemoveTarget | null>(null);
  const [multiRemoveOpen, setMultiRemoveOpen] = useState(false);

  const [compareBranchesTarget, setCompareBranchesTarget] =
    useState<LocalCompareBranchesTarget | null>(null);
  const [compareBranchesOpen, setCompareBranchesOpen] = useState(false);

  const [removeTarget, setRemoveTarget] = useState<{
    entry: ScannedInstalledEntryDto;
    client: ClientInstalledViewDto;
  } | null>(null);
  const [bulkRemoveOpen, setBulkRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);

  const migrateLookupSeqRef = useRef(0);
  const [clientMetaMap, setClientMetaMap] = useState<Map<string, SkillClientDto> | null>(null);
  const clientMetaMapRef = useRef<Map<string, SkillClientDto> | null>(null);
  clientMetaMapRef.current = clientMetaMap;

  const { clients, loading, refreshing, loadError, forceRefresh, isMounted } = useLocalClients({
    active,
    isVisibilityControlled,
    refreshTrigger,
    activeTargetIdRef,
    setActiveTargetId,
    loadFailedMessage: t('skills.local.loadFailed'),
  });

  const { sharedClient, otherClients } = useMemo(() => splitLocalClients(clients), [clients]);

  const getClientLabel = useCallback(
    (client: ClientInstalledViewDto): string =>
      isSharedSkillTarget(client) ? t('skills.sharedDir.label') : client.displayName,
    [t],
  );

  const ensureClientMetaMap = useCallback(async (): Promise<Map<string, SkillClientDto> | null> => {
    if (clientMetaMapRef.current) return clientMetaMapRef.current;
    const seq = ++migrateLookupSeqRef.current;
    const res = await listSkillClients().catch(() => null);
    if (!isMounted() || seq !== migrateLookupSeqRef.current || !res?.targets) {
      return clientMetaMapRef.current;
    }
    const nextMap = new Map(res.targets.map((item) => [item.id, item]));
    clientMetaMapRef.current = nextMap;
    setClientMetaMap(nextMap);
    return nextMap;
  }, [isMounted]);

  const scopeState = useMemo(
    () =>
      deriveLocalScopeViewState({
        clients,
        sharedClient,
        otherClients,
        activeTargetId,
        trimmedQuery,
        filter,
        getClientLabel,
        metadataMap: clientMetaMap ?? undefined,
      }),
    [
      clients,
      sharedClient,
      otherClients,
      activeTargetId,
      trimmedQuery,
      filter,
      getClientLabel,
      clientMetaMap,
    ],
  );

  const { isAllClients, isSearching, activeClient, visibleGroups, visibleItems } = scopeState;

  const activeClientReadsUniversal = useMemo(() => {
    if (!activeClient) return false;
    return resolveClientReadsGlobalUniversal(activeClient, clientMetaMap ?? undefined);
  }, [activeClient, clientMetaMap]);

  useEffect(() => {
    if (activeClient?.targetKind !== 'custom') return;
    if (
      typeof (activeClient as ClientInstalledViewDto & { readsGlobalUniversal?: boolean })
        .readsGlobalUniversal === 'boolean' ||
      clientMetaMapRef.current
    ) {
      return;
    }
    void ensureClientMetaMap();
  }, [activeClient, ensureClientMetaMap]);

  const visibleSelectionKeys = useMemo(() => {
    if (isAllClients) {
      return visibleGroups.map((group) => group.key);
    }
    return visibleItems.map(({ client, entry }) =>
      buildLocalEntrySelectionKey(client.targetId, entry.path),
    );
  }, [isAllClients, visibleGroups, visibleItems]);

  useEffect(() => {
    setSelectedKeys((prev) => pruneSelectionSet(prev, new Set(visibleSelectionKeys)));
  }, [visibleSelectionKeys]);

  const selectedGroups = useMemo(
    () => (isAllClients ? visibleGroups.filter((group) => selectedKeys.has(group.key)) : []),
    [isAllClients, selectedKeys, visibleGroups],
  );

  const selectedItems = useMemo(
    () =>
      isAllClients
        ? []
        : visibleItems.filter(({ client, entry }) =>
            selectedKeys.has(buildLocalEntrySelectionKey(client.targetId, entry.path)),
          ),
    [isAllClients, selectedKeys, visibleItems],
  );

  const visibleUnimportedSelectionKeys = useMemo(() => {
    if (isAllClients) {
      return visibleGroups
        .filter(
          (group) =>
            !group.inLibrary &&
            group.kind !== 'diff_versions' &&
            !group.locations.every((loc) => isUnmanagedDanglingLink(loc.entry)),
        )
        .map((group) => group.key);
    }
    return visibleItems
      .filter(({ entry }) => isEntryAdoptable(entry))
      .map(({ client, entry }) => buildLocalEntrySelectionKey(client.targetId, entry.path));
  }, [isAllClients, visibleGroups, visibleItems]);

  const selectedAdoptableGroups = useMemo(
    () =>
      selectedGroups.filter(
        (group) =>
          !group.inLibrary &&
          group.kind !== 'diff_versions' &&
          !group.locations.every((loc) => isUnmanagedDanglingLink(loc.entry)),
      ),
    [selectedGroups],
  );

  const selectedDiffConflictNames = useMemo(
    () =>
      selectedGroups
        .filter((group) => !group.inLibrary && group.kind === 'diff_versions')
        .map((group) => group.title),
    [selectedGroups],
  );

  const selectedUnimportedItems = useMemo(
    () => selectedItems.filter(({ entry }) => isEntryAdoptable(entry)),
    [selectedItems],
  );

  const uniqueAdoptCount = useMemo(() => {
    if (isAllClients) return selectedAdoptableGroups.length;
    return countUniqueAdoptEntries(selectedUnimportedItems.map((item) => item.entry));
  }, [isAllClients, selectedAdoptableGroups.length, selectedUnimportedItems]);

  const bulkSelectedCount = isAllClients ? selectedGroups.length : selectedItems.length;
  const visibleRowCount = isAllClients ? visibleGroups.length : visibleItems.length;
  const allVisibleSelected =
    visibleSelectionKeys.length > 0 && visibleSelectionKeys.every((key) => selectedKeys.has(key));
  const allVisibleUnimportedSelected =
    visibleUnimportedSelectionKeys.length > 0 &&
    visibleUnimportedSelectionKeys.every((key) => selectedKeys.has(key));

  const selectedBulkRemoveItems = useMemo(() => {
    const raw: LocalSkillSelectionItem[] = isAllClients
      ? selectedGroups.flatMap((group) =>
          group.locations.map((loc) => ({ client: loc.client, entry: loc.entry })),
        )
      : selectedItems;
    return dedupeTargetEntriesByPath(raw);
  }, [isAllClients, selectedGroups, selectedItems]);

  const bulkIncludesUnmanaged = useMemo(
    () => selectedBulkRemoveItems.some(({ entry }) => !isManagedRemovable(entry)),
    [selectedBulkRemoveItems],
  );

  const batchMigratePlan = useMemo(
    () =>
      buildBatchMigratePlan({
        isAllClients,
        selectedGroups,
        selectedItems,
        allClients: clients,
        sharedClient,
        getClientLabel,
        metadataMap: clientMetaMap ?? undefined,
      }),
    [
      isAllClients,
      selectedGroups,
      selectedItems,
      clients,
      sharedClient,
      getClientLabel,
      clientMetaMap,
    ],
  );

  const refreshLocalAfterMutation = useCallback(async () => {
    clearPageCache('skills:');
    onSkillsChanged?.();
    await forceRefresh();
  }, [forceRefresh, onSkillsChanged]);

  const handleSelectClient = (targetId: string) => {
    setActiveTargetId(targetId);
    setSelectedKeys(new Set());
    setExpandedDiffKeys(new Set());
    setBulkMode(false);
    if (!isSearching) setFilter('all');
  };

  const handleToggleBulkMode = () => {
    if (bulkMode) setSelectedKeys(new Set());
    setBulkMode(!bulkMode);
  };

  const handleToggleExpandGroup = (groupKey: string) => {
    setExpandedDiffKeys((prev) => toggleSelectionSet(prev, groupKey));
  };

  const handleToggleRowKey = (key: string) => {
    setSelectedKeys((prev) => toggleSelectionSet(prev, key));
  };

  const handleToggleSelectAllVisible = () => {
    setSelectedKeys(allVisibleSelected ? new Set() : new Set(visibleSelectionKeys));
  };

  const handleSelectAllUnimported = () => {
    setSelectedKeys(new Set(visibleUnimportedSelectionKeys));
  };

  const resolvedClientTargets = useMemo(
    () => synthesizeClientTargets(clients, clientTargets, clientMetaMap),
    [clientMetaMap, clientTargets, clients],
  );

  const handleOpenDetail = (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => {
    if (isUnmanagedDanglingLink(entry)) return;
    if (isEntryInLibrary(entry) && entry.librarySkillId) {
      onOpenLibrarySkill?.(entry.librarySkillId);
      return;
    }
    onOpenExternalPreview?.(
      resolveExternalPreviewForLocalEntry({
        entry,
        client,
        clientLabel: getClientLabel(client),
        sourceRef: resolveLocalEntrySourceUrl(entry, librarySourceRefs),
        allGroupByKey: scopeState.allGroupByKey,
        clients: resolvedClientTargets,
      }),
    );
  };

  const openSkillDir = (dirPath: string) => openLocalPathWithFallback(dirPath, openSkillPath, t);
  const openClientRootDir = (rootDir: string) =>
    openLocalPathWithFallback(rootDir, revealDirectory, t);

  const handleSync = (entry: ScannedInstalledEntryDto) =>
    runLocalEntryMaintenance({
      entry,
      busyPath,
      run: syncSkillInstall,
      toastKey: 'skills.common.toastSynced',
      t,
      setBusyPath,
      onSuccess: refreshLocalAfterMutation,
    });

  const handleRepair = (entry: ScannedInstalledEntryDto) =>
    runLocalEntryMaintenance({
      entry,
      busyPath,
      run: repairSkillInstall,
      toastKey: 'skills.common.toastRepaired',
      t,
      setBusyPath,
      onSuccess: refreshLocalAfterMutation,
    });

  const openAdoptModal = (
    items: readonly { entry: ScannedInstalledEntryDto; client: ClientInstalledViewDto }[],
    skippedNames: readonly string[],
    replaceWithLinkDefault: boolean,
    groupMeta: { key: string; title: string } | null = null,
  ) => {
    if (items.length === 0) return;
    setAdoptReplaceDefault(replaceWithLinkDefault);
    setAdoptSkippedConflicts([...skippedNames]);
    setAdoptGroupMeta(groupMeta);
    setAdoptCandidates(
      items.map(({ entry, client }) => ({ entry, sourceName: getClientLabel(client) })),
    );
    setAdoptModalOpen(true);
  };

  const handleAdoptEntry = (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => {
    if (busyPath) return;
    if (resolveEntryLinkTarget(entry)) {
      openAdoptModal([{ entry, client }], [], true);
      return;
    }
    void adoptSingleLocalEntry({
      entry,
      busyPath,
      t,
      setBusyPath,
      onSuccess: refreshLocalAfterMutation,
    });
  };

  const handleAdoptBranch = (entry: ScannedInstalledEntryDto): Promise<void> => {
    if (busyPath) return Promise.resolve();
    return adoptSingleLocalEntry({
      entry,
      busyPath,
      t,
      setBusyPath,
      onSuccess: refreshLocalAfterMutation,
    });
  };

  const handleBulkAdoptClick = () => {
    if (isAllClients) {
      const items = selectedAdoptableGroups.flatMap((group) =>
        group.locations
          .filter((loc) => isEntryAdoptable(loc.entry))
          .map((loc) => ({ entry: loc.entry, client: loc.client })),
      );
      openAdoptModal(items, selectedDiffConflictNames, false);
      return;
    }
    openAdoptModal(selectedUnimportedItems, [], false);
  };

  const handleCompareGroup = (group: AggregatedLocalSkillGroup) => {
    const libraryCtx = resolveCompareContextForGroup(group);
    if (libraryCtx && onCompareVersion) {
      onCompareVersion(libraryCtx);
      return;
    }
    const pair = resolveTwoDifferingBranches(group);
    if (pair) {
      setCompareBranchesTarget({ title: group.title, left: pair[0], right: pair[1] });
      setCompareBranchesOpen(true);
    }
  };

  const handleCompareEntry = (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => {
    if (onCompareVersion && entry.librarySkillId) {
      onCompareVersion({ entry, client });
      return;
    }
    openAdoptModal([{ entry, client }], [], false);
  };

  const handleRequestMigrateToShared = async (
    entry: ScannedInstalledEntryDto,
    client: ClientInstalledViewDto,
  ) => {
    const inlineKnown =
      typeof (client as ClientInstalledViewDto & { readsGlobalUniversal?: boolean })
        .readsGlobalUniversal === 'boolean';
    const metaMap = inlineKnown ? clientMetaMapRef.current : await ensureClientMetaMap();
    if (!isMounted()) return;
    setMigrateTarget(
      buildMigrateTargetWithShadowing({
        entry,
        client,
        allClients: clients,
        sharedClient,
        getClientLabel,
        metadataMap: metaMap ?? undefined,
      }),
    );
    setMigrateModalOpen(true);
  };

  const handleOpenBatchMigrate = async () => {
    setOverrideMigratePlan(null);
    setMigrateGroupMeta(null);
    if (!clientMetaMapRef.current) {
      await ensureClientMetaMap();
      if (!isMounted()) return;
    }
    setBatchMigrateOpen(true);
  };

  const handleToggleCollapseSkillGroup = (sectionKey: string) => {
    setCollapsedSkillGroupKeys((prev) => toggleSelectionSet(prev, sectionKey));
  };
  const handleGroupAdopt = (
    items: readonly LocalGroupableItem[],
    groupMeta?: { key: string; title: string },
  ) => {
    const plan = collectLocalGroupAdoptPlan(items, isAllClients);
    openAdoptModal(plan.candidates, plan.skippedConflictNames, false, groupMeta ?? null);
  };
  const handleGroupMigrate = async (
    items: readonly LocalGroupableItem[],
    groupMeta?: { key: string; title: string },
  ) => {
    const metaMap = clientMetaMapRef.current ?? (await ensureClientMetaMap());
    if (!isMounted()) return;
    const plan = buildLocalGroupMigratePlan({
      items,
      isAllClients,
      allClients: clients,
      sharedClient,
      getClientLabel,
      metadataMap: metaMap ?? undefined,
    });
    if (plan.movable.length === 0) return;
    setOverrideMigratePlan(plan);
    setMigrateGroupMeta(groupMeta ?? null);
    setBatchMigrateOpen(true);
  };
  const handleBatchMigrateOpenChange = (open: boolean) => {
    setBatchMigrateOpen(open);
    if (!open) {
      setOverrideMigratePlan(null);
      setMigrateGroupMeta(null);
    }
  };
  const activeBatchMigratePlan = overrideMigratePlan ?? batchMigratePlan;

  const handleConfirmSingleRemove = async () => {
    if (!removeTarget || removing) return;
    await runInlineLocalSingleRemove({
      removeTarget,
      setRemoving,
      clearTarget: () => setRemoveTarget(null),
      onRefreshed: refreshLocalAfterMutation,
      t,
    });
  };

  const handleConfirmBulkRemove = async () => {
    if (selectedBulkRemoveItems.length === 0 || removing) return;
    if (
      batchJobs &&
      enqueueLocalBulkRemoveBatch({
        enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
        items: selectedBulkRemoveItems,
        t,
      })
    ) {
      setBulkRemoveOpen(false);
      setSelectedKeys(new Set());
      setBulkMode(false);
      return;
    }
    await runInlineLocalBulkRemove({
      selectedItems: selectedBulkRemoveItems,
      selectedKeys,
      isAllClients,
      selectedGroups,
      setRemoving,
      setBulkRemoveOpen,
      setSelectedKeys,
      setBulkMode,
      onRefreshed: refreshLocalAfterMutation,
      t,
    });
  };

  const removeSpec = resolveLocalRemoveConfirmSpec({
    removeTarget,
    bulkRemoveOpen,
    selectedItems: selectedBulkRemoveItems,
    activeClient,
    removing,
    getClientLabel,
    onConfirmSingle: handleConfirmSingleRemove,
    onConfirmBulk: handleConfirmBulkRemove,
    t,
  });

  const activeDirLinkStatus = activeClient ? resolveClientDirLinkStatus(activeClient) : 'none';
  const activeDirLinkTooltip = resolveActiveDirLinkTooltip(
    activeClient,
    clients,
    activeDirLinkStatus,
    t,
  );
  const effectiveMigrateHandler = onMigrateToShared ?? defaultMigrateSkillToShared;
  const scopeMatchedCount = isAllClients
    ? scopeState.allUniqueMatchedCount
    : activeClient
      ? (scopeState.searchMatchCounts.get(activeClient.targetId) ?? 0)
      : 0;
  const isEmptyDueToSearchQuery = isSearching && scopeMatchedCount === 0;
  const isEmptyFiltered = visibleRowCount === 0 && !isEmptyDueToSearchQuery && filter !== 'all';

  return {
    t,
    clients,
    sharedClient,
    otherClients,
    loading,
    refreshing,
    loadError,
    forceRefresh,
    refreshLocalAfterMutation,
    getClientLabel,
    scopeState,
    activeClientReadsUniversal,
    searchQuery,
    setSearchQuery,
    trimmedQuery,
    filter,
    setFilter,
    bulkMode,
    setBulkMode,
    viewMode,
    setViewMode,
    groupBySkill,
    setGroupBySkill,
    collapsedSkillGroupKeys,
    handleToggleCollapseSkillGroup,
    clientMetaMap,
    ensureClientMetaMap,
    resolvedClientTargets,
    selectedKeys,
    setSelectedKeys,
    expandedDiffKeys,
    busyPath,
    visibleRowCount,
    visibleUnimportedSelectionKeys,
    allVisibleSelected,
    allVisibleUnimportedSelected,
    bulkSelectedCount,
    selectedAdoptableGroupsCount: selectedAdoptableGroups.length,
    selectedUnimportedItemsCount: selectedUnimportedItems.length,
    uniqueAdoptCount,
    bulkIncludesUnmanaged,
    selectedDiffConflictCount: selectedDiffConflictNames.length,
    batchMigratePlan,
    activeDirLinkStatus,
    activeDirLinkTooltip,
    effectiveMigrateHandler,
    isEmptyDueToSearchQuery,
    isEmptyFiltered,
    adoptCandidates,
    adoptSkippedConflicts,
    adoptReplaceDefault,
    adoptGroupMeta,
    adoptModalOpen,
    setAdoptModalOpen,
    migrateTarget,
    migrateModalOpen,
    setMigrateModalOpen,
    batchMigrateOpen,
    setBatchMigrateOpen,
    handleBatchMigrateOpenChange,
    activeBatchMigratePlan,
    migrateGroupMeta,
    handleGroupAdopt,
    handleGroupMigrate,
    multiRemoveTarget,
    setMultiRemoveTarget,
    multiRemoveOpen,
    setMultiRemoveOpen,
    compareBranchesTarget,
    compareBranchesOpen,
    setCompareBranchesOpen,
    setRemoveTarget,
    setBulkRemoveOpen,
    removeSpec,
    handleSelectClient,
    handleToggleBulkMode,
    handleToggleExpandGroup,
    handleToggleRowKey,
    handleToggleSelectAllVisible,
    handleSelectAllUnimported,
    handleOpenDetail,
    openSkillDir,
    openClientRootDir,
    handleSync,
    handleRepair,
    handleAdoptEntry,
    handleAdoptBranch,
    handleBulkAdoptClick,
    handleCompareGroup,
    handleCompareEntry,
    handleRequestMigrateToShared,
    handleOpenBatchMigrate,
  };
}
