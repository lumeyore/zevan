import { ArrowsClockwise, Plus } from '@phosphor-icons/react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import type { ProjectExternalSkillPreview } from '@/components/project-skills-tab';
import { extractFrontmatter } from '@/components/skills/skill-markdown-preview';
import { Button } from '@/components/ui/button';
import type { GatewayEvent } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import {
  type SkillClientDto,
  type SkillFileContentDto,
  type SkillImportInspectionDto,
  type SkillSummaryDto,
  writeExternalSkillFile,
} from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import {
  SkillAddModal,
  SkillDetailView,
  type SkillInstallProjectTarget,
  type SkillLibraryDetailTab,
  SkillsLibraryView,
  type SkillsLibraryViewMode,
  SkillVersionCompareModal,
} from '@/pages/skills/library';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  type CompareSkillVersionContext,
  type ExternalSkillPreviewTarget,
  isSharedSkillTarget,
  type LocalSkillFilter,
  LocalSkillsView,
} from '@/pages/skills/local';
import { useLocalTabCount } from '@/pages/skills/local/use-local-clients';
import type { SkillsCountObserver } from '@/pages/skills/use-skills-count';
import { useSkillsRefreshController } from '@/pages/skills/use-skills-refresh';
import { useSkillsScrollBridges } from '@/pages/skills/use-skills-scroll';
import { SkillsTabs } from './skills/SkillsTabs';

const Market = lazy(() => import('./market/Market'));
export type SkillsSubView = 'library' | 'local' | 'market';

export interface SkillsNavigationRequest {
  nonce: number;
  subTab?: SkillsSubView;
  skillId?: string;
  initialTab?: SkillLibraryDetailTab;
  externalPreview?: ProjectExternalSkillPreview;
  returnProjectId?: string | null;
  returnProjectName?: string | null;
}

export interface SkillsPageProps {
  onSubscribeGatewayEvent?: (listener: (event: GatewayEvent) => void) => () => void;
  countObserver?: SkillsCountObserver;
  navigationRequest?: SkillsNavigationRequest | null;
  /** Incrementing signal from the App shell to clear active detail/preview back to the root list. */
  resetSignal?: number;
  /** Incrementing signal from Ctrl+K Refresh to bypass caches and reload Library and Local views. */
  forceRefreshTrigger?: number;
  availableProjects?: readonly SkillInstallProjectTarget[];
  onChanged?: () => void;
  onBackToProject?: (projectId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

type ReturnTarget =
  | { kind: 'tab'; subTab: SkillsSubView }
  | { kind: 'project'; projectId: string; projectName?: string | null };

type ActiveSkillDetail =
  | {
      kind: 'library';
      skillId: string;
      initialTab?: SkillLibraryDetailTab;
      returnTarget: ReturnTarget;
    }
  | {
      kind: 'external';
      preview: ExternalSkillPreviewTarget;
      returnTarget: ReturnTarget;
    };

/** Skills route shell for the library, local discovery, marketplace and detail views. */
export function SkillsPage({
  onSubscribeGatewayEvent,
  countObserver,
  navigationRequest,
  resetSignal = 0,
  forceRefreshTrigger = 0,
  availableProjects,
  onChanged,
  onBackToProject,
  onDirtyChange,
}: SkillsPageProps) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const batchCompletedTick = batchJobs?.completedTick ?? 0;
  const [subView, setSubView] = useState<SkillsSubView>('library');
  const [hasVisitedLocal, setHasVisitedLocal] = useState(false);
  const [activeDetail, setActiveDetail] = useState<ActiveSkillDetail | null>(null);
  const [marketInspection, setMarketInspection] = useState<{
    inspection: SkillImportInspectionDto;
    source?: { id: string; name: string; homepage?: string };
  }>();
  const [marketDetailOpen, setMarketDetailOpen] = useState(false);
  const [marketResetSignal, setMarketResetSignal] = useState(0);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [compareContext, setCompareContext] = useState<CompareSkillVersionContext | null>(null);
  const addModalBusyRef = useRef(false);
  const pendingLibraryRedirectRef = useRef(false);

  const handleAddModalBusyChange = useCallback((busy: boolean) => {
    addModalBusyRef.current = busy;
  }, []);

  // Preserve browse/filter state across detail navigation and sub-tab switches
  const [librarySearch, setLibrarySearch] = useState('');
  const [libraryTagId, setLibraryTagId] = useState<string | null>(null);
  const [libraryViewMode, setLibraryViewMode] = useState<SkillsLibraryViewMode>('grid');
  const [libraryGroupByRepo, setLibraryGroupByRepo] = useState(true);
  const [libraryBulkMode, setLibraryBulkMode] = useState(false);
  const [librarySourceRefs, setLibrarySourceRefs] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [librarySkills, setLibrarySkills] = useState<readonly SkillSummaryDto[]>([]);
  const [libraryLoadedCount, setLibraryLoadedCount] = useState<number | null>(null);
  const [clientTargets, setClientTargets] = useState<readonly SkillClientDto[]>([]);

  const [localTargetId, setLocalTargetId] = useState<string | null>(ALL_LOCAL_CLIENTS_TARGET_ID);
  const [localSearchQuery, setLocalSearchQuery] = useState('');
  const [localFilter, setLocalFilter] = useState<LocalSkillFilter>('all');
  const [localViewMode, setLocalViewMode] = useState<SkillsLibraryViewMode>('grid');
  const [localGroupBySkill, setLocalGroupBySkill] = useState(true);
  const [localBulkMode, setLocalBulkMode] = useState(false);

  const lastHandledNonceRef = useRef<number | null>(null);
  const lastResetSignalRef = useRef(resetSignal);
  const addTriggerRef = useRef<HTMLElement | null>(null);
  const pageRootRef = useRef<HTMLDivElement | null>(null);
  const subViewRef = useRef(subView);
  subViewRef.current = subView;
  const activeDetailRef = useRef(activeDetail);
  activeDetailRef.current = activeDetail;
  const {
    libraryRefreshTick,
    localRefreshTick,
    detailRefreshTick,
    marketTick,
    triggerImmediateRefresh,
    handleSkillsChanged,
    handleLibraryViewMutated,
    handleLocalViewMutated,
    handleDetailViewMutated,
  } = useSkillsRefreshController({
    subViewRef,
    forceRefreshTrigger,
    batchCompletedTick,
    countObserver,
    onSubscribeGatewayEvent,
    onChanged,
  });
  const [localLoadedCount, setLocalLoadedCount] = useLocalTabCount(
    !hasVisitedLocal && !activeDetail,
    localRefreshTick,
  );
  const {
    snapshotScroll,
    firstBridge: libraryScrollBridge,
    secondBridge: localScrollBridge,
  } = useSkillsScrollBridges<SkillsSubView>(['library', 'local'], pageRootRef);

  const openDetail = useCallback(
    (next: ActiveSkillDetail) => {
      if (!activeDetailRef.current && subViewRef.current !== 'market')
        snapshotScroll(subViewRef.current);
      setActiveDetail(next);
    },
    [snapshotScroll],
  );

  const switchSubView = useCallback(
    (next: SkillsSubView) => {
      if (
        next !== subViewRef.current &&
        subViewRef.current !== 'market' &&
        !activeDetailRef.current
      ) {
        snapshotScroll(subViewRef.current);
      }
      if (next === 'local') setHasVisitedLocal(true);
      setSubView(next);
    },
    [snapshotScroll],
  );

  const handleSwitchToLocal = useCallback(() => {
    switchSubView('local');
  }, [switchSubView]);

  const handleSearchInLocal = useCallback(
    (query: string) => {
      setLocalTargetId(ALL_LOCAL_CLIENTS_TARGET_ID);
      setLocalFilter('all');
      setLocalSearchQuery(query);
      switchSubView('local');
    },
    [switchSubView],
  );

  const handleSaveExternalFile = useCallback(
    async (dirPath: string, relPath: string, content: string): Promise<SkillFileContentDto> => {
      const saved = await writeExternalSkillFile(dirPath, relPath, content);
      // Invalidate cached installed-client entries immediately so returning to Local Skills reflects updated SKILL.md metadata
      clearPageCache('skills:');
      if (relPath.toLowerCase() === 'skill.md') {
        const parsed = extractFrontmatter(content);
        const nameField = parsed.fields.find((field) => field.key === 'name');
        const descField = parsed.fields.find((field) => field.key === 'description');
        const nextName = nameField?.value.trim();
        const nextDescription = descField?.value.trim();
        if (nextName || descField !== undefined) {
          setActiveDetail((previous) => {
            if (previous?.kind !== 'external' || previous.preview.dirPath !== dirPath) {
              return previous;
            }
            return {
              ...previous,
              preview: {
                ...previous.preview,
                ...(nextName ? { displayName: nextName } : {}),
                ...(descField !== undefined ? { description: nextDescription ?? '' } : {}),
              },
            };
          });
        }
      }
      return saved;
    },
    [],
  );

  // Apply explicit navigation requests originating from App shell, Ctrl+K, or ProjectsPage
  useEffect(() => {
    if (!navigationRequest) return;
    if (lastHandledNonceRef.current === navigationRequest.nonce) return;
    lastHandledNonceRef.current = navigationRequest.nonce;

    const returnTarget: ReturnTarget = navigationRequest.returnProjectId
      ? {
          kind: 'project',
          projectId: navigationRequest.returnProjectId,
          projectName: navigationRequest.returnProjectName,
        }
      : { kind: 'tab', subTab: navigationRequest.subTab ?? 'library' };

    if (navigationRequest.externalPreview) {
      const p = navigationRequest.externalPreview;
      openDetail({
        kind: 'external',
        preview: {
          dirPath: p.path,
          dirName: p.dirName,
          displayName: p.displayName || undefined,
          description: p.description,
          sourceName: p.targetName,
          sourceClientId: p.sourceClientId ?? null,
          ...(p.hasLibraryConflict !== undefined
            ? { hasLibraryConflict: p.hasLibraryConflict }
            : {}),
          ...(p.librarySkillId !== undefined ? { librarySkillId: p.librarySkillId } : {}),
          ...(p.librarySkillNote !== undefined ? { librarySkillNote: p.librarySkillNote } : {}),
        },
        returnTarget,
      });
      return;
    }

    if (navigationRequest.skillId) {
      openDetail({
        kind: 'library',
        skillId: navigationRequest.skillId,
        initialTab: navigationRequest.initialTab,
        returnTarget,
      });
      return;
    }

    setActiveDetail(null);
    if (navigationRequest.subTab) {
      switchSubView(navigationRequest.subTab);
    }
  }, [navigationRequest, openDetail, switchSubView]);

  // Reset detail or external read-only preview back to the root list when sidebar Skills is re-clicked
  useEffect(() => {
    if (resetSignal === lastResetSignalRef.current) return;
    lastResetSignalRef.current = resetSignal;
    onDirtyChange?.(false);
    setCompareContext(null);
    setActiveDetail(null);
    if (!addModalBusyRef.current) {
      pendingLibraryRedirectRef.current = false;
      setAddModalOpen(false);
      setMarketInspection(undefined);
      setMarketDetailOpen(false);
      setMarketResetSignal((n) => n + 1);
    }
  }, [onDirtyChange, resetSignal]);

  const resolveReturnLabel = useCallback(
    (target: ReturnTarget): string => {
      if (target.kind === 'project') {
        return target.projectName
          ? t('skills.detail.backToProject', { name: target.projectName })
          : t('nav.projects');
      }
      return t('common.back');
    },
    [t],
  );

  const handleReturnFromDetail = useCallback(
    (target: ReturnTarget) => {
      onDirtyChange?.(false);
      setActiveDetail(null);
      if (target.kind === 'project' && onBackToProject) {
        onBackToProject(target.projectId);
        return;
      }
      if (target.kind === 'tab') {
        switchSubView(target.subTab);
      }
    },
    [onBackToProject, onDirtyChange, switchSubView],
  );

  const handleOpenAddModal = useCallback(() => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      addTriggerRef.current = document.activeElement;
    }
    setAddModalOpen(true);
  }, []);

  const externalPreview = activeDetail?.kind === 'external' ? activeDetail.preview : null;
  const externalReturnTarget = activeDetail?.kind === 'external' ? activeDetail.returnTarget : null;
  const externalBackLabel = externalReturnTarget
    ? resolveReturnLabel(externalReturnTarget)
    : t('skills.tabs.local');
  const memoizedExternalPreview = useMemo(() => {
    if (!externalPreview || !externalReturnTarget) return null;
    return {
      dirPath: externalPreview.dirPath,
      dirName: externalPreview.dirName,
      displayName: externalPreview.displayName,
      description: externalPreview.description,
      sourceName:
        externalPreview.sourceClientId === 'shared' ||
        externalPreview.sourceName === 'Shared Directory'
          ? t('skills.common.sharedDir')
          : externalPreview.sourceName,
      sourceClientId: externalPreview.sourceClientId ?? null,
      sourceRef:
        externalPreview.sourceRef ??
        (externalPreview.librarySkillId
          ? (librarySourceRefs.get(externalPreview.librarySkillId) ?? null)
          : null),
      hasLibraryConflict: externalPreview.hasLibraryConflict,
      librarySkillId: externalPreview.librarySkillId,
      librarySkillNote: externalPreview.librarySkillNote,
      locations: externalPreview.locations,
      clients:
        externalPreview.clients && externalPreview.clients.length > 0
          ? externalPreview.clients
          : clientTargets,
      backLabel: externalBackLabel,
      onBack: () => handleReturnFromDetail(externalReturnTarget),
      onAdopted: (newSkillId: string) => {
        setActiveDetail({
          kind: 'library',
          skillId: newSkillId,
          returnTarget: externalReturnTarget,
        });
      },
    };
  }, [
    clientTargets,
    externalBackLabel,
    externalPreview,
    externalReturnTarget,
    handleReturnFromDetail,
    librarySourceRefs,
    t,
  ]);

  useEffect(() => {
    if (!activeDetail) {
      onDirtyChange?.(false);
    }
  }, [activeDetail, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const compareLibrarySkillId = compareContext?.entry.librarySkillId ?? null;

  return (
    <div
      ref={pageRootRef}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)] text-foreground"
    >
      {/* Top frameless underline tab bar is hidden when full-width detail is active */}
      {!activeDetail && !marketDetailOpen && (
        <header
          data-skills-tab-bar="true"
          className="zv-header-bar flex h-[44px] shrink-0 items-stretch justify-between gap-3 px-5"
        >
          <SkillsTabs
            subView={subView}
            libraryLoadedCount={libraryLoadedCount}
            localLoadedCount={localLoadedCount}
            switchSubView={switchSubView}
          />
          <div className="flex shrink-0 items-center gap-2">
            <Tooltip content={t('common.refresh')} side="bottom" sideOffset={6}>
              <Button
                type="button"
                variant="outline"
                size="default"
                aria-label={t('common.refresh')}
                data-skills-refresh-btn="true"
                onClick={triggerImmediateRefresh}
                className="h-8 w-8 px-0"
              >
                <ArrowsClockwise className="size-3.5" />
              </Button>
            </Tooltip>
            <Button
              type="button"
              size="default"
              data-skills-add-btn="true"
              onClick={handleOpenAddModal}
              className="h-8 px-3 text-[13px] font-medium"
            >
              <Plus className="size-3.5" />
              <span>{t('skills.library.addSkillBtn').replace(/^\+\s*/, '')}</span>
            </Button>
          </div>
        </header>
      )}

      {/* Main Content Area */}
      {activeDetail ? (
        <div
          key={
            activeDetail.kind === 'library'
              ? `lib-${activeDetail.skillId}-${activeDetail.initialTab ?? 'files'}`
              : `ext-${memoizedExternalPreview?.dirPath ?? ''}`
          }
          data-skills-detail-shell="true"
          className="zv-detail-enter flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {activeDetail.kind === 'library' ? (
            <SkillDetailView
              mode="library"
              skillId={activeDetail.skillId}
              initialTab={activeDetail.initialTab}
              refreshTrigger={detailRefreshTick}
              backLabel={resolveReturnLabel(activeDetail.returnTarget)}
              projects={availableProjects}
              onBack={() => handleReturnFromDetail(activeDetail.returnTarget)}
              onDeleted={() => {
                onDirtyChange?.(false);
                setActiveDetail(null);
              }}
              onChanged={handleDetailViewMutated}
              onDirtyChange={onDirtyChange}
            />
          ) : memoizedExternalPreview ? (
            <SkillDetailView
              mode="external"
              externalPreview={memoizedExternalPreview}
              refreshTrigger={detailRefreshTick}
              onChanged={handleDetailViewMutated}
              onDirtyChange={onDirtyChange}
              onSaveExternalFile={handleSaveExternalFile}
            />
          ) : null}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div
            data-skills-pane="library"
            hidden={subView !== 'library'}
            aria-hidden={subView !== 'library' || undefined}
            className={cn(
              'min-h-0 flex-1 flex-col overflow-hidden',
              subView === 'library' ? 'flex zv-tab-enter' : 'hidden',
            )}
          >
            <SkillsLibraryView
              refreshTrigger={libraryRefreshTick}
              active={!activeDetail && subView === 'library'}
              scrollBridge={libraryScrollBridge}
              projects={availableProjects}
              onSkillsSourceMapChange={setLibrarySourceRefs}
              onLibraryCatalogChange={({ skills, targets }) => {
                setLibrarySkills(skills);
                setLibraryLoadedCount(skills.length);
                setClientTargets(targets);
              }}
              countObserver={countObserver}
              search={librarySearch}
              onSearchChange={setLibrarySearch}
              selectedTagId={libraryTagId}
              onSelectedTagIdChange={setLibraryTagId}
              viewMode={libraryViewMode}
              onViewModeChange={setLibraryViewMode}
              groupByRepo={libraryGroupByRepo}
              onGroupByRepoChange={setLibraryGroupByRepo}
              bulkMode={libraryBulkMode}
              onBulkModeChange={setLibraryBulkMode}
              onOpenSkill={(skillId, initialTab) =>
                openDetail({
                  kind: 'library',
                  skillId,
                  initialTab,
                  returnTarget: { kind: 'tab', subTab: 'library' },
                })
              }
              onChanged={handleLibraryViewMutated}
              onOpenAddModal={handleOpenAddModal}
              onSwitchToLocal={handleSwitchToLocal}
              onSearchInLocal={handleSearchInLocal}
            />
          </div>
          {subView === 'market' && (
            <Suspense fallback={<p className="p-5">{t('common.loadingView')}</p>}>
              <Market
                kind="skills"
                refresh={marketTick}
                resetSignal={marketResetSignal}
                onDetailOpenChange={setMarketDetailOpen}
                onInspect={(
                  inspection,
                  source?: { id: string; name: string; homepage?: string },
                ) => {
                  setMarketInspection({ inspection, source });
                  setAddModalOpen(true);
                }}
              />
            </Suspense>
          )}
          {hasVisitedLocal && (
            <div
              data-skills-pane="local"
              hidden={subView !== 'local'}
              aria-hidden={subView !== 'local' || undefined}
              className={cn(
                'min-h-0 flex-1 flex-col overflow-hidden',
                subView === 'local' ? 'flex zv-tab-enter' : 'hidden',
              )}
            >
              <LocalSkillsView
                refreshTrigger={localRefreshTick}
                active={!activeDetail && subView === 'local'}
                scrollBridge={localScrollBridge}
                librarySourceRefs={librarySourceRefs}
                librarySkills={librarySkills}
                clientTargets={clientTargets}
                activeTargetId={localTargetId}
                onActiveTargetIdChange={setLocalTargetId}
                searchQuery={localSearchQuery}
                onSearchQueryChange={setLocalSearchQuery}
                filter={localFilter}
                onFilterChange={setLocalFilter}
                viewMode={localViewMode}
                onViewModeChange={setLocalViewMode}
                groupBySkill={localGroupBySkill}
                onGroupBySkillChange={setLocalGroupBySkill}
                bulkMode={localBulkMode}
                onBulkModeChange={setLocalBulkMode}
                onLocalCountChange={setLocalLoadedCount}
                onOpenLibrarySkill={(skillId) =>
                  openDetail({
                    kind: 'library',
                    skillId,
                    returnTarget: { kind: 'tab', subTab: 'local' },
                  })
                }
                onOpenExternalPreview={(preview) =>
                  openDetail({
                    kind: 'external',
                    preview,
                    returnTarget: { kind: 'tab', subTab: 'local' },
                  })
                }
                onCompareVersion={(context) => {
                  if (!context.entry.librarySkillId) return;
                  setCompareContext(context);
                }}
                onSkillsChanged={handleLocalViewMutated}
              />
            </div>
          )}
        </div>
      )}

      {/* Lifecycle Modals */}
      <SkillAddModal
        open={addModalOpen}
        initialInspection={marketInspection?.inspection}
        lockedSource={marketInspection?.source}
        preserveStagingOnCancel={false}
        defaultTab={marketInspection ? 'local' : 'git'}
        onBusyChange={handleAddModalBusyChange}
        onOpenChange={(open) => {
          setAddModalOpen(open);
          if (!open) {
            setMarketInspection(undefined);
            if (pendingLibraryRedirectRef.current) {
              pendingLibraryRedirectRef.current = false;
              setMarketDetailOpen(false);
              switchSubView('library');
            }
          }
        }}
        projects={availableProjects}
        returnFocusTo={() => addTriggerRef.current}
        onImported={() => {
          pendingLibraryRedirectRef.current = true;
          handleSkillsChanged();
        }}
        onCreatedBlank={(skill) => {
          handleSkillsChanged();
          switchSubView('library');
          setActiveDetail({
            kind: 'library',
            skillId: skill.id,
            initialTab: 'files',
            returnTarget: { kind: 'tab', subTab: 'library' },
          });
        }}
      />

      {compareContext && compareLibrarySkillId && (
        <SkillVersionCompareModal
          open
          onOpenChange={(open) => {
            if (!open) setCompareContext(null);
          }}
          targetPath={compareContext.entry.path}
          targetName={
            isSharedSkillTarget(compareContext.client)
              ? t('skills.sharedDir.label')
              : compareContext.client.displayName
          }
          librarySkillId={compareLibrarySkillId}
          librarySkillName={compareContext.entry.displayName || compareContext.entry.dirName}
          libraryVariantNote={compareContext.entry.librarySkillNote}
          onResolved={() => {
            setCompareContext(null);
            handleSkillsChanged();
          }}
        />
      )}
    </div>
  );
}
