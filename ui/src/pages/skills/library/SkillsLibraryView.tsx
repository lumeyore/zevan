import { MagnifyingGlass } from '@phosphor-icons/react';
import { useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SkillTagPickerModal, useSingleOpenStrip } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { UnauthorizedError } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache, readPageCacheSession, subscribePageCacheSession } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import { pruneSelectionSet, runSkillTaskWithToast, toggleSelectionSet } from '@/lib/skill-boundary';
import {
  batchDeleteSkills,
  deleteSkill,
  deleteSkillTag,
  renameSkillTag,
  type SkillClientDto,
  type SkillSummaryDto,
  type SkillTagWithCountDto,
  updateSkillMeta,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import type { MessageKey } from '@/locales/types';
import type { SkillsCountObserver } from '@/pages/skills/use-skills-count';
import { type SkillsScrollBridge, useRestoreSkillsScroll } from '@/pages/skills/use-skills-scroll';
import { LibraryHeaderSection } from './LibraryHeaderSection';
import { LibrarySkillCatalog } from './LibraryRepoSectionHeader';
import { blockCachedInteraction, EmptyLibrary } from './LibraryStatus';
import { readLibrarySnapshot, refreshLibrarySnapshot } from './library-snapshot';
import {
  buildBatchConflictModalTargets,
  enqueueLibraryBulkDeleteBatch,
  enqueueLibraryInstallBatch,
  resolveLibraryDeleteConfirmSpec,
  runInlineLibraryBulkSharedInstall,
  SHARED_TARGET_ID,
} from './library-strip-batch';
import { SkillInstallConflictDialog } from './SkillInstallConflictDialog';
import { SkillInstallModal } from './SkillInstallModal';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';
import {
  SkillGroupNoteDialog,
  SkillNoteDialog,
  useSkillGroupNotesController,
} from './SkillNoteDialog';
import { filterLibrarySkills, findSharedTarget } from './skill-helpers';
import { filterLibraryPartitions, partitionSkillsByRepo } from './skill-repo-groups';
import {
  useInlineSkillTagActions,
  useLibraryBulkTagController,
  useRemoveSkillTagWithUndo,
  useResolvedLibraryProjects,
} from './use-library-project-and-tag-actions';
import { useSkillLibraryActions } from './use-skill-library-actions';

export type SkillsLibraryViewMode = 'list' | 'grid';
export type SkillLibraryDetailTab = 'files' | 'targets' | 'versions';

export interface SkillsLibraryViewProps {
  /** Incrementing signal from parent (or SSE listener) to reload library data. */
  refreshTrigger?: number;
  countObserver?: SkillsCountObserver;
  /** Opens full-width skill detail workbench on the requested tab. */
  onOpenSkill: (skillId: string, initialTab?: SkillLibraryDetailTab) => void;
  /** Notifies parent shell after mutations affecting counts or linked views. */
  onChanged?: () => void;
  /** Optional handler to open the Add Skill modal from empty states. */
  onOpenAddModal?: () => void;
  /** Optional handler to switch directly to the Local Skills view from empty states. */
  onSwitchToLocal?: () => void;
  /** Controlled search query preserving filter state across detail navigation. */
  search?: string;
  onSearchChange?: (value: string) => void;
  /** Controlled selected tag filter ID preserving filter state across detail navigation. */
  selectedTagId?: string | null;
  onSelectedTagIdChange?: (tagId: string | null) => void;
  /** Controlled list/card view mode. */
  viewMode?: SkillsLibraryViewMode;
  onViewModeChange?: (mode: SkillsLibraryViewMode) => void;
  /** Controlled repo-grouping toggle (`true` by default). */
  groupByRepo?: boolean;
  onGroupByRepoChange?: (grouped: boolean) => void;
  /** Controlled bulk selection mode state. */
  bulkMode?: boolean;
  onBulkModeChange?: (bulkMode: boolean) => void;
  /** Switches to Local Skills across all clients with the active search query. */
  onSearchInLocal?: (query: string) => void;
  /** Controlled visibility flag from parent tabbed shell. */
  active?: boolean;
  /** Scroll persistence bridge managed by SkillsPage. */
  scrollBridge?: SkillsScrollBridge;
  /** Publishes known git source URLs keyed by library skill ID. */
  onSkillsSourceMapChange?: (map: ReadonlyMap<string, string>) => void;
  /** Publishes full library skills and resolved client targets for sibling views. */
  onLibraryCatalogChange?: (catalog: {
    skills: readonly SkillSummaryDto[];
    targets: readonly SkillClientDto[];
  }) => void;
  /** Optional registered projects for bottom-bar route-color-dot tags and quick project toggle. */
  projects?: readonly SkillInstallProjectTarget[];
}

const CENTER_EMPTY_CLS = 'flex flex-col items-center justify-center gap-3 px-6 py-16 text-center';

/** Central Skill Library view supporting List/Grid modes, tag filtering, Magpie 1-click installs, and bulk actions. */
export function SkillsLibraryView(props: SkillsLibraryViewProps) {
  const session = useSyncExternalStore(subscribePageCacheSession, readPageCacheSession);
  return <SkillsLibrarySession key={session} {...props} />;
}

function SkillsLibrarySession({
  refreshTrigger = 0,
  countObserver,
  onOpenSkill,
  onChanged,
  onOpenAddModal,
  onSwitchToLocal,
  search: searchProp,
  onSearchChange,
  selectedTagId: selectedTagIdProp,
  onSelectedTagIdChange,
  viewMode: viewModeProp,
  onViewModeChange,
  groupByRepo: groupByRepoProp,
  onGroupByRepoChange,
  bulkMode: bulkModeProp,
  onBulkModeChange,
  onSearchInLocal,
  active: activeProp,
  scrollBridge,
  onSkillsSourceMapChange,
  onLibraryCatalogChange,
  projects: projectsProp,
}: SkillsLibraryViewProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const batchJobs = useOptionalSkillBatchJobs();
  const resolvedProjects = useResolvedLibraryProjects(projectsProp);

  const [skills, setSkills] = useState<SkillSummaryDto[]>(
    () => readLibrarySnapshot()?.skills ?? [],
  );
  const [tags, setTags] = useState<SkillTagWithCountDto[]>(() => readLibrarySnapshot()?.tags ?? []);
  const [targets, setTargets] = useState<SkillClientDto[]>(
    () => readLibrarySnapshot()?.targets ?? [],
  );
  const [sharedDir, setSharedDir] = useState(() => readLibrarySnapshot()?.sharedDir ?? '');
  const [loaded, setLoaded] = useState(() => Boolean(readLibrarySnapshot()?.skills.length));
  const [fresh, setFresh] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [uncontrolledSearch, setUncontrolledSearch] = useState('');
  const [uncontrolledTagId, setUncontrolledTagId] = useState<string | null>(null);
  const [uncontrolledViewMode, setUncontrolledViewMode] = useState<SkillsLibraryViewMode>('grid');
  const [uncontrolledGroupByRepo, setUncontrolledGroupByRepo] = useState(true);
  const [uncontrolledBulkMode, setUncontrolledBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [collapsedRepos, setCollapsedRepos] = useState(
    () => scrollBridge?.collapsed ?? new Set<string>(),
  );

  const search = searchProp ?? uncontrolledSearch;
  const selectedTagId = selectedTagIdProp !== undefined ? selectedTagIdProp : uncontrolledTagId;
  const viewMode = viewModeProp ?? uncontrolledViewMode;
  const groupByRepo = groupByRepoProp ?? uncontrolledGroupByRepo;
  const bulkMode = bulkModeProp ?? uncontrolledBulkMode;

  const setSearch = useCallback(
    (next: string) => {
      if (searchProp === undefined) setUncontrolledSearch(next);
      onSearchChange?.(next);
    },
    [onSearchChange, searchProp],
  );
  const setSelectedTagId = useCallback(
    (next: string | null) => {
      if (selectedTagIdProp === undefined) setUncontrolledTagId(next);
      onSelectedTagIdChange?.(next);
    },
    [onSelectedTagIdChange, selectedTagIdProp],
  );
  const setViewMode = useCallback(
    (next: SkillsLibraryViewMode) => {
      if (viewModeProp === undefined) setUncontrolledViewMode(next);
      onViewModeChange?.(next);
    },
    [onViewModeChange, viewModeProp],
  );
  const setGroupByRepo = useCallback(
    (next: boolean) => {
      if (groupByRepoProp === undefined) setUncontrolledGroupByRepo(next);
      onGroupByRepoChange?.(next);
    },
    [groupByRepoProp, onGroupByRepoChange],
  );
  const setBulkMode = useCallback(
    (next: boolean) => {
      if (bulkModeProp === undefined) setUncontrolledBulkMode(next);
      onBulkModeChange?.(next);
    },
    [bulkModeProp, onBulkModeChange],
  );

  const selectedTagIdRef = useRef(selectedTagId);
  selectedTagIdRef.current = selectedTagId;

  const [pendingDeleteSkill, setPendingDeleteSkill] = useState<SkillSummaryDto | null>(null);
  const [editingNoteSkill, setEditingNoteSkill] = useState<SkillSummaryDto | null>(null);
  const groupNoteCtrl = useSkillGroupNotesController({ onChanged });
  const [installModalSkill, setInstallModalSkill] = useState<SkillSummaryDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const isMounted = useIsMounted();
  const seqRef = useRef(0);
  const onSkillsSourceMapChangeRef = useRef(onSkillsSourceMapChange);
  onSkillsSourceMapChangeRef.current = onSkillsSourceMapChange;
  const onLibraryCatalogChangeRef = useRef(onLibraryCatalogChange);
  onLibraryCatalogChangeRef.current = onLibraryCatalogChange;
  const skillsRef = useRef(skills);
  skillsRef.current = skills;

  const { containerElRef, setContainerRef, handleScroll, markUserInteraction } =
    useRestoreSkillsScroll({
      active: activeProp ?? true,
      ready: loaded,
      bridge: scrollBridge,
    });
  const headerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => countObserver?.onLibraryMount(), [countObserver]);

  const loadLibrary = useCallback(async () => {
    const seq = ++seqRef.current;
    countObserver?.onLibraryRead();
    try {
      const res = await refreshLibrarySnapshot();
      if (!res || !isMounted() || seq !== seqRef.current) return null;
      countObserver?.onLibraryCount(res.skills.length);
      if (onSkillsSourceMapChangeRef.current) {
        const sourceMap = new Map<string, string>();
        for (const item of res.skills) {
          if (item.sourceType === 'git' && item.sourceRef) {
            sourceMap.set(item.id, item.sourceRef);
          }
        }
        onSkillsSourceMapChangeRef.current(sourceMap);
      }
      onLibraryCatalogChangeRef.current?.({
        skills: res.skills,
        targets: res.targets,
      });
      setSkills(res.skills);
      setTags(res.tags);
      setTargets(res.targets);
      setSharedDir(res.sharedDir);

      setLoadError(null);
      setLoaded(true);
      setFresh(true);
      if (res.skills.length === 0) setBulkMode(false);
      const currentTagId = selectedTagIdRef.current;
      if (currentTagId && !res.tags.some((tag) => tag.id === currentTagId)) {
        setSelectedTagId(null);
      }
      setSelectedIds((prev) => pruneSelectionSet(prev, new Set(res.skills.map((s) => s.id))));
      return res;
    } catch (err) {
      if (!isMounted() || seq !== seqRef.current) return null;
      const msg = getErrorMessage(err);
      setLoadError(msg);
      setLoaded(true);
      setFresh(false);
      if (err instanceof UnauthorizedError) {
        setSkills([]);
        setTags([]);
        setTargets([]);
        setSharedDir('');
        onSkillsSourceMapChangeRef.current?.(new Map());
        onLibraryCatalogChangeRef.current?.({ skills: [], targets: [] });
      }
      return null;
    }
  }, [countObserver, isMounted, setBulkMode, setSelectedTagId]);

  useEffect(() => {
    void refreshTrigger;
    void loadLibrary();
  }, [refreshTrigger, loadLibrary]);

  const actions = useSkillLibraryActions({
    targets,
    onRefresh: loadLibrary,
    onChanged,
  });

  const sharedTargetPath = useMemo(() => {
    if (sharedDir.trim()) return sharedDir;
    return findSharedTarget(targets)?.globalDir ?? null;
  }, [sharedDir, targets]);

  const filteredSkills = useMemo(
    () => filterLibrarySkills(skills, search, selectedTagId),
    [skills, search, selectedTagId],
  );
  const fullRepoPartitions = useMemo(() => partitionSkillsByRepo(skills), [skills]);
  const repoPartitions = useMemo(
    () =>
      filteredSkills.length === skills.length
        ? fullRepoPartitions
        : filterLibraryPartitions(fullRepoPartitions, filteredSkills),
    [filteredSkills, fullRepoPartitions, skills.length],
  );

  const validStripKeys = useMemo(() => {
    if (activeProp === false) return new Set<string>();
    const keys = new Set<string>();
    for (const skill of filteredSkills) {
      keys.add(`item:${skill.id}`);
    }
    if (groupByRepo && repoPartitions.hasRepoGroups) {
      for (const group of repoPartitions.repoGroups) {
        keys.add(`group:${group.key}`);
      }
      if (repoPartitions.standaloneSkills.length > 0) {
        keys.add('group:standalone');
      }
    }
    return keys;
  }, [activeProp, filteredSkills, groupByRepo, repoPartitions]);

  const { isStripOpen, setStripOpen, closeAllStrips } = useSingleOpenStrip(validStripKeys);

  useEffect(() => {
    void viewMode;
    void groupByRepo;
    closeAllStrips();
  }, [closeAllStrips, groupByRepo, viewMode]);

  useEffect(() => {
    setSelectedIds((prev) => pruneSelectionSet(prev, new Set(filteredSkills.map((s) => s.id))));
  }, [filteredSkills]);

  const visibleSelectedSkills = useMemo(
    () => filteredSkills.filter((s) => selectedIds.has(s.id)),
    [filteredSkills, selectedIds],
  );
  const visibleSelectedIds = useMemo(
    () => visibleSelectedSkills.map((s) => s.id),
    [visibleSelectedSkills],
  );
  const allVisibleSelected =
    filteredSkills.length > 0 && visibleSelectedIds.length === filteredSkills.length;

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(filteredSkills.map((skill) => skill.id)));
  };

  const toggleBulkSelect = (skillId: string) => {
    setSelectedIds((prev) => toggleSelectionSet(prev, skillId));
  };

  const toggleGroupBulkSelect = (skillIds: readonly string[], selectAll: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of skillIds) {
        if (selectAll) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const toggleRepoCollapse = (repoKey: string) => {
    const next = toggleSelectionSet(collapsedRepos, repoKey);
    if (scrollBridge) scrollBridge.collapsed = next;
    setCollapsedRepos(next);
  };

  const commitLibraryRefresh = useCallback(async () => {
    clearPageCache('skills:');
    onChanged?.();
    return loadLibrary();
  }, [loadLibrary, onChanged]);

  const handleRemoveTagWithUndo = useRemoveSkillTagWithUndo({
    t,
    onUpdated: commitLibraryRefresh,
  });

  const inlineTagActions = useInlineSkillTagActions({
    t,
    onUpdated: commitLibraryRefresh,
  });

  const runLibraryBusy = (
    setBusy: (v: boolean) => void,
    errorKey: 'skills.library.deleteFailed' | 'skills.library.actionFailed',
    fn: () => Promise<void>,
  ) => runSkillTaskWithToast(t(errorKey), fn, setBusy);

  const handleSaveSkillNote = useCallback(
    (skill: SkillSummaryDto, nextNote: string): Promise<boolean> =>
      runSkillTaskWithToast(t('skills.library.noteSaveFailed'), async () => {
        const updated = await updateSkillMeta(skill.id, { variantNote: nextNote });
        if (!isMounted()) return;
        const nextSkills = skillsRef.current.map((item) =>
          item.id === updated.id ? updated : item,
        );
        setSkills(nextSkills);
        onLibraryCatalogChangeRef.current?.({ skills: nextSkills, targets });
        clearPageCache('skills:');
        onChanged?.();
        appToast.success(
          nextNote ? t('skills.detail.noteUpdatedToast') : t('skills.library.noteClearedToast'),
        );
      }),
    [isMounted, onChanged, t, targets],
  );

  const handleConfirmSingleDelete = async () => {
    if (!pendingDeleteSkill || deleteBusy) return;
    const target = pendingDeleteSkill;
    await runLibraryBusy(setDeleteBusy, 'skills.library.deleteFailed', async () => {
      await deleteSkill(target.id);
      setPendingDeleteSkill(null);
      await commitLibraryRefresh();
      appToast.success(t('skills.library.deletedToast', { name: target.dirName }));
    });
  };

  const handleBulkInstallShared = async () => {
    const ids = visibleSelectedIds;
    if (ids.length === 0 || bulkBusy) return;
    const sharedLabel = t('skills.sharedDir.label');
    if (
      batchJobs &&
      enqueueLibraryInstallBatch({
        enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
        title: t('skills.batch.jobTitleInstallBulk', { target: sharedLabel }),
        targetKind: 'shared',
        targetId: SHARED_TARGET_ID,
        targetLabel: sharedLabel,
        skills: visibleSelectedSkills,
        t,
        onConflicts: (entries) => actions.queueConflicts(buildBatchConflictModalTargets(entries)),
      })
    ) {
      setBulkMode(false);
      setSelectedIds(new Set());
      return;
    }
    await runLibraryBusy(setBulkBusy, 'skills.library.actionFailed', async () => {
      await runInlineLibraryBulkSharedInstall({
        ids,
        selectedSkills: visibleSelectedSkills,
        sharedLabel,
        t,
        commitRefresh: commitLibraryRefresh,
        queueConflicts: actions.queueConflicts,
      });
      setBulkMode(false);
      setSelectedIds(new Set());
    });
  };

  const bulkTagCtrl = useLibraryBulkTagController({
    t,
    tags,
    visibleSelectedSkills,
    visibleSelectedIds,
    commitLibraryRefresh,
  });

  const handleConfirmBulkDelete = async () => {
    const ids = visibleSelectedIds;
    if (ids.length === 0 || bulkBusy) return;
    if (
      batchJobs &&
      enqueueLibraryBulkDeleteBatch({
        enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
        skills: visibleSelectedSkills,
        t,
      })
    ) {
      setBulkDeleteOpen(false);
      setSelectedIds(new Set());
      setBulkMode(false);
      return;
    }
    await runLibraryBusy(setBulkBusy, 'skills.library.deleteFailed', async () => {
      await batchDeleteSkills({ skillIds: ids });
      setBulkDeleteOpen(false);
      setSelectedIds(new Set());
      setBulkMode(false);
      await commitLibraryRefresh();
      appToast.success(t('skills.library.bulkDeletedToast', { count: ids.length }));
    });
  };

  const deleteConfirmSpec = resolveLibraryDeleteConfirmSpec({
    pendingDeleteSkill,
    bulkDeleteOpen,
    selectedCount: visibleSelectedIds.length,
    deleteBusy,
    bulkBusy,
    clearPendingDelete: () => setPendingDeleteSkill(null),
    clearBulkDelete: () => setBulkDeleteOpen(false),
    onConfirmSingle: handleConfirmSingleDelete,
    onConfirmBulk: handleConfirmBulkDelete,
    t,
  });

  const showToolbar =
    !loaded || skills.length > 0 || Boolean(search.trim()) || selectedTagId !== null;

  return (
    <div
      data-skills-library-view="true"
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div
        ref={setContainerRef}
        data-library-scroll="true"
        onScroll={handleScroll}
        onWheel={markUserInteraction}
        onTouchStart={markUserInteraction}
        onPointerDown={markUserInteraction}
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        <LibraryHeaderSection
          headerRef={headerRef}
          showToolbar={showToolbar}
          loaded={loaded}
          fresh={fresh}
          hasSkills={skills.length > 0}
          loadError={loadError}
          search={search}
          onSearchChange={setSearch}
          bulkMode={bulkMode}
          onToggleBulkMode={() => {
            if (bulkMode) setSelectedIds(new Set());
            setBulkMode(!bulkMode);
          }}
          groupByRepo={groupByRepo}
          onToggleGroupByRepo={() => setGroupByRepo(!groupByRepo)}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          tags={tags}
          selectedTagId={selectedTagId}
          onSelectTag={setSelectedTagId}
          onReloadLibrary={() => void loadLibrary()}
          reduce={reduce}
          bulkBar={{
            selectedCount: visibleSelectedIds.length,
            visibleCount: filteredSkills.length,
            allVisibleSelected,
            busy: bulkBusy,
            onToggleSelectAll: toggleSelectAllVisible,
            onInstallShared: () => void handleBulkInstallShared(),
            onOpenTagModal: bulkTagCtrl.openModal,
            onRequestDelete: () => setBulkDeleteOpen(true),
          }}
        />

        {!loaded ? (
          <div className="space-y-2.5 p-5">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-12 animate-pulse rounded-[8px] bg-secondary/70" />
            ))}
          </div>
        ) : loadError && skills.length === 0 ? (
          <div className={CENTER_EMPTY_CLS}>
            <p className="text-[0.8125rem] text-ink-2">{loadError}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadLibrary()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : skills.length === 0 ? (
          <EmptyLibrary
            onSwitchToLocal={onSwitchToLocal}
            onSearchInLocal={onSearchInLocal}
            onOpenAddModal={onOpenAddModal}
          />
        ) : filteredSkills.length === 0 ? (
          <div className={CENTER_EMPTY_CLS}>
            <p className="text-[0.8125rem] font-medium text-ink-2">
              {t('skills.library.noMatchTitle')}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {search.trim() && onSearchInLocal ? (
                <Button
                  type="button"
                  size="sm"
                  data-library-search-in-local="true"
                  onClick={() => onSearchInLocal(search.trim())}
                >
                  <MagnifyingGlass className="size-3.5" />
                  <span>
                    {t('skills.library.searchInLocalBtn' as MessageKey, {
                      query: search.trim(),
                    })}
                  </span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-library-reset-filter="true"
                onClick={() => {
                  setSearch('');
                  setSelectedTagId(null);
                }}
              >
                {t('skills.library.resetFilter')}
              </Button>
            </div>
          </div>
        ) : (
          <fieldset
            disabled={!fresh}
            className="m-0 min-w-0 border-0 p-0"
            onClickCapture={fresh ? undefined : blockCachedInteraction}
            onKeyDownCapture={fresh ? undefined : blockCachedInteraction}
          >
            <LibrarySkillCatalog
              scrollRef={containerElRef}
              headerRef={headerRef}
              scrollBridge={scrollBridge}
              skills={filteredSkills}
              allTags={tags}
              partitions={repoPartitions}
              groupByRepo={groupByRepo}
              viewMode={viewMode}
              targets={targets}
              projects={resolvedProjects}
              sharedTargetPath={sharedTargetPath}
              bulkMode={bulkMode}
              selectedIds={selectedIds}
              collapsedRepos={collapsedRepos}
              groupNotes={groupNoteCtrl.groupNotes}
              isStripOpen={isStripOpen}
              onStripOpenChange={setStripOpen}
              actions={actions}
              onToggleCollapse={toggleRepoCollapse}
              onToggleSelect={toggleBulkSelect}
              onToggleSelectGroup={toggleGroupBulkSelect}
              onEditGroupNote={groupNoteCtrl.openGroupNoteEditor}
              onOpenSkill={onOpenSkill}
              onEditNote={setEditingNoteSkill}
              onClearNote={(skill) => void handleSaveSkillNote(skill, '')}
              onRemoveTag={(skill, tag) => void handleRemoveTagWithUndo(skill, tag)}
              onToggleTag={(skill, tagName, applied) =>
                inlineTagActions.toggleTag(skill, tagName, applied)
              }
              onAddTag={(skill, tagName) => inlineTagActions.addTag(skill, tagName)}
              onInstallToProject={setInstallModalSkill}
              onRequestDelete={setPendingDeleteSkill}
            />
          </fieldset>
        )}
      </div>

      {fresh && (
        <>
          <SkillInstallConflictDialog
            conflict={actions.conflictDialogTarget}
            busy={actions.conflictBusy}
            onDismiss={actions.dismissCurrentConflict}
            onConfirm={actions.confirmOverwriteConflict}
            onDriftResolved={actions.handleConflictDriftResolved}
          />

          <SkillInstallModal
            open={installModalSkill !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setInstallModalSkill(null);
            }}
            skill={installModalSkill}
            clients={targets}
            projects={resolvedProjects}
            onUpdated={async () => {
              await commitLibraryRefresh();
            }}
          />

          <SkillNoteDialog
            skill={editingNoteSkill}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setEditingNoteSkill(null);
            }}
            onSave={handleSaveSkillNote}
          />

          <SkillGroupNoteDialog controller={groupNoteCtrl} />

          <ConfirmDialog
            open={actions.conflictDialogTarget === null && deleteConfirmSpec !== null}
            onOpenChange={deleteConfirmSpec?.onOpenChange ?? (() => {})}
            title={deleteConfirmSpec?.title ?? ''}
            description={deleteConfirmSpec?.description ?? ''}
            confirmText={deleteConfirmSpec?.confirmText ?? ''}
            busy={deleteConfirmSpec?.busy}
            destructive
            onConfirm={deleteConfirmSpec?.onConfirm ?? (() => {})}
          />

          <SkillTagPickerModal
            open={bulkTagCtrl.open}
            onOpenChange={bulkTagCtrl.setOpen}
            skillName={t('skills.library.bulkTagTitle', { count: visibleSelectedIds.length })}
            tags={tags}
            selectedTagIds={bulkTagCtrl.selectedTagIds}
            busy={bulkTagCtrl.busy}
            onSelectionChange={(next) => void bulkTagCtrl.applyTags(next)}
            onCreateTag={bulkTagCtrl.createTag}
            onRenameTag={async (tagId, nextName) => {
              await renameSkillTag(tagId, { name: nextName });
              await commitLibraryRefresh();
            }}
            onDeleteTag={async (tagId) => {
              await deleteSkillTag(tagId);
              if (selectedTagId === tagId) setSelectedTagId(null);
              await commitLibraryRefresh();
            }}
          />
        </>
      )}
    </div>
  );
}
