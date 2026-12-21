import { ArrowsClockwise, Plus } from '@phosphor-icons/react';
import type React from 'react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SchemeCTabIndicator } from '@/components/motion/tab-motion';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import {
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
} from '@/components/upstream-tools-panel';
import {
  type LatestUpstreamMeta,
  resolveLiveServiceTokens,
  type UpstreamDetailCache,
  type UpstreamsListCache,
  useUpstreamToolAutosave,
  writeUpstreamDetailCache,
} from '@/components/use-upstream-tool-autosave';
import {
  fetchProjectDetail,
  fetchUpstreamDetail,
  listProjects,
  listServiceOverrides,
  listUpstreams,
  type ProjectSummary,
  patchUpstreamNote,
  type ServiceOverridesListResponse,
  scanLocalConfigs,
  type UpstreamSummary,
  updateProject,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { buildImportCardGroups } from '@/lib/import-helpers';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { appToast } from '@/lib/toast';
import { buildCheckedMapFromDetail } from '@/lib/tool-trim';
import {
  groupUpstreamsByScope,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
} from '@/lib/upstream-groups';
import { resolveRuntimeStatusLabel, resolveUpstreamHealth } from '@/lib/upstream-health';
import { useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { MarketDraft } from '@/pages/market/catalog';
import { McpAddModal } from '@/pages/servers/McpAddModal';
import { McpLocalDiscoveryView } from '@/pages/servers/McpLocalDiscoveryView';
import { type McpDetailTab, McpServerDetailView } from '@/pages/servers/McpServerDetailView';
import { McpServicesBrowseView } from '@/pages/servers/McpServicesBrowseView';
import type { UpstreamDetailV3, UpstreamSummaryV3 } from '@/pages/servers/mcp-v3-api';
import type { McpProjectMeta } from '@/pages/servers/mcp-v3-helpers';
import { useMcpServerActions } from '@/pages/servers/use-mcp-server-actions';

export {
  groupUpstreamsByScope,
  resolveLiveServiceTokens,
  resolveRuntimeStatusLabel,
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
};

const Market = lazy(() => import('./market/Market'));
export type McpSubTab = 'services' | 'discovered' | 'market';

interface UpstreamsPageProps {
  refreshTrigger: number;
  sharedUpstreams?: UpstreamSummary[];
  sharedProjects?: Array<Pick<ProjectSummary, 'id' | 'name' | 'color' | 'note'>>;
  focusUpstream?: { scope: string; name: string } | null;
  subTabRequest?: { tab: McpSubTab; nonce: number } | null;
  onClearFocus?: () => void;
  onChanged?: () => void;
}

function findUpstream(list: UpstreamSummaryV3[], scope: string, name: string) {
  return (
    list.find((u) => u.scope === scope && u.name === name) ?? list.find((u) => u.name === name)
  );
}

/** Dual-tab full-width MCP management page ("My Services" | "Local Discovery") with 3-tab immersive Detail */
export function UpstreamsPage({
  refreshTrigger,
  sharedUpstreams,
  sharedProjects,
  focusUpstream,
  subTabRequest,
  onClearFocus,
  onChanged,
}: UpstreamsPageProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);

  const cachedList = readPageCache<UpstreamsListCache>('upstreams:list');
  const initialItems = (sharedUpstreams ?? cachedList?.items ?? []) as UpstreamSummaryV3[];

  const [subTab, setSubTab] = useState<McpSubTab>(subTabRequest?.tab ?? 'services');
  const [hasVisitedDiscovery, setHasVisitedDiscovery] = useState(
    subTabRequest?.tab === 'discovered',
  );
  const [discoveryRefreshTick, setDiscoveryRefreshTick] = useState(0);
  const [unadoptedCount, setUnadoptedCount] = useState<number>(0);

  const [items, setItems] = useState<UpstreamSummaryV3[]>(initialItems);
  const [listLoaded, setListLoaded] = useState(
    sharedUpstreams !== undefined || cachedList !== undefined,
  );
  const [projectItems, setProjectItems] = useState<McpProjectMeta[]>(
    sharedProjects ?? cachedList?.projects ?? [],
  );

  const [activeKey, setActiveKey] = useState<string | null>(
    focusUpstream ? `${focusUpstream.scope}/${focusUpstream.name}` : null,
  );
  const [detailTab, setDetailTab] = useState<McpDetailTab>('tools');
  const [selectedDetail, setSelectedDetail] = useState<UpstreamDetailV3 | null>(() => {
    if (!focusUpstream) return null;
    const cached = readPageCache<UpstreamDetailCache>(
      `upstreams:detail:${focusUpstream.scope}/${focusUpstream.name}`,
    );
    return (cached?.detail as UpstreamDetailV3 | undefined) ?? null;
  });
  const [serviceOverrides, setServiceOverrides] = useState<ServiceOverridesListResponse | null>(
    null,
  );

  const [marketDraft, setMarketDraft] = useState<MarketDraft>();
  const [marketTick, setMarketTick] = useState(0);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [editSheetOpen, setEditSheetOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<UpstreamDetailV3 | null>(null);

  const mountedRef = useRef(true);
  const selectedKeyRef = useRef<string | null>(activeKey);
  selectedKeyRef.current = activeKey;
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const latestMetaByKeyRef = useRef<Map<string, LatestUpstreamMeta>>(new Map());
  const skipAutoReloadRef = useRef(0);
  const reloadDetailRef = useRef<(scope: string, name: string) => Promise<void>>(async () => {});
  const sharedUpstreamsRef = useRef(sharedUpstreams);
  sharedUpstreamsRef.current = sharedUpstreams;
  const sharedProjectsRef = useRef(sharedProjects);
  sharedProjectsRef.current = sharedProjects;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onClearFocusRef = useRef(onClearFocus);
  onClearFocusRef.current = onClearFocus;

  const loadList = useCallback(
    async (forceFetchAll = false): Promise<UpstreamSummaryV3[] | null> => {
      const seq = ++listSeqRef.current;
      try {
        const [upRes, projRes] = await Promise.all([
          !forceFetchAll && sharedUpstreamsRef.current !== undefined
            ? { items: sharedUpstreamsRef.current }
            : listUpstreams(),
          !forceFetchAll && sharedProjectsRef.current !== undefined
            ? { items: sharedProjectsRef.current }
            : listProjects(),
        ]);
        if (!mountedRef.current || seq !== listSeqRef.current) return null;
        const list = (upRes.items || []) as UpstreamSummaryV3[];
        const projects = projRes.items || [];
        writePageCache('upstreams:list', { items: list, projects });
        setItems(list);
        setProjectItems(projects);
        setListLoaded(true);
        return list;
      } catch (err: unknown) {
        if (mountedRef.current && seq === listSeqRef.current) {
          setListLoaded(true);
          appToast.error(translate('upstreams.page.loadListFailed'), getErrorMessage(err));
        }
        return null;
      }
    },
    [],
  );

  const autosaveRefs = useMemo(
    () => ({
      mounted: mountedRef,
      selectedKey: selectedKeyRef,
      latestMeta: latestMetaByKeyRef,
      detailSeq: detailSeqRef,
      skipReload: skipAutoReloadRef,
      onChanged: onChangedRef,
      reloadDetail: reloadDetailRef,
    }),
    [],
  );

  const toolSave = useUpstreamToolAutosave(
    selectedDetail,
    selectedDetail,
    autosaveRefs,
    loadList,
    setItems as React.Dispatch<React.SetStateAction<UpstreamSummary[]>>,
    setSelectedDetail as React.Dispatch<React.SetStateAction<UpstreamDetailV3 | null>>,
  );

  const {
    flush: flushTools,
    resetSync: resetToolSync,
    hasLocalEdits: hasLocalToolEdits,
    setCheckedTools,
    cleanup: cleanupToolSave,
  } = toolSave;

  const loadDetail = useCallback(
    async (scope: string, name: string) => {
      const key = `${scope}/${name}`;
      if (selectedKeyRef.current !== key) return;
      const seq = ++detailSeqRef.current;
      try {
        const [detailRaw, overridesRes] = await Promise.all([
          fetchUpstreamDetail(scope, name),
          listServiceOverrides(scope, name).catch(() => null),
        ]);
        if (!mountedRef.current || seq !== detailSeqRef.current || selectedKeyRef.current !== key) {
          return;
        }
        const detail = detailRaw as UpstreamDetailV3;
        const serverMap = buildCheckedMapFromDetail(detail);
        latestMetaByKeyRef.current.set(key, {
          revision: detail.revision,
          definition: detail.definition,
          serverCheckedMap: serverMap,
        });
        writeUpstreamDetailCache(key, detail, overridesRes);
        setSelectedDetail(detail);
        setServiceOverrides(overridesRes);
        if (!hasLocalToolEdits(key)) {
          setCheckedTools(serverMap);
        }
      } catch (err: unknown) {
        if (mountedRef.current && seq === detailSeqRef.current && selectedKeyRef.current === key) {
          appToast.error(translate('upstreams.page.loadDetailFailed'), getErrorMessage(err));
        }
      }
    },
    [hasLocalToolEdits, setCheckedTools],
  );
  reloadDetailRef.current = loadDetail;

  const refreshAfterMutation = useCallback(
    async (scope?: string, name?: string) => {
      skipAutoReloadRef.current = 0;
      if (onChangedRef.current) onChangedRef.current();
      await loadList(true);
      if (mountedRef.current && scope && name && selectedKeyRef.current === `${scope}/${name}`) {
        await loadDetail(scope, name);
      }
    },
    [loadDetail, loadList],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupToolSave();
    };
  }, [cleanupToolSave]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const projectItemsRef = useRef(projectItems);
  projectItemsRef.current = projectItems;

  const discoveryScanSignature = useMemo(() => {
    const upstreamSig = items
      .map((u) => `${u.scope}/${u.name}`)
      .sort()
      .join('\0');
    const projectSig = projectItems
      .map((p) => p.id)
      .sort()
      .join('\0');
    return `${upstreamSig}||${projectSig}`;
  }, [items, projectItems]);

  // Lightweight background scan for Local Discovery unadopted badge count
  useEffect(() => {
    if (hasVisitedDiscovery) return;
    void discoveryScanSignature;
    let cancelled = false;
    void scanLocalConfigs({ includeUserFiles: true, projectRoots: [] })
      .then((res) => {
        if (cancelled || !mountedRef.current || !res?.candidates) return;
        const currentItems = itemsRef.current;
        const currentProjects = projectItemsRef.current;
        const groups = buildImportCardGroups(res.candidates, currentItems, currentProjects);
        const existingNames = new Set(currentItems.map((u) => u.name.toLowerCase()));
        const unadopted = groups.filter(
          (g) => !g.initialManagedUpstream && !existingNames.has(g.suggestedName.toLowerCase()),
        ).length;
        setUnadoptedCount(unadopted);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hasVisitedDiscovery, discoveryScanSignature]);

  const openDetailForService = useCallback(
    (scope: string, name: string, tab: McpDetailTab) => {
      const key = `${scope}/${name}`;
      if (selectedKeyRef.current && selectedKeyRef.current !== key) {
        void flushTools();
        resetToolSync();
      }
      selectedKeyRef.current = key;
      setActiveKey(key);
      setDetailTab(tab);
      const cached = readPageCache<UpstreamDetailCache>(`upstreams:detail:${key}`);
      if (cached && !hasLocalToolEdits(key)) {
        setSelectedDetail(cached.detail as UpstreamDetailV3);
        setServiceOverrides(cached.overrides);
        setCheckedTools(buildCheckedMapFromDetail(cached.detail));
      } else {
        setSelectedDetail(null);
      }
      void loadDetail(scope, name);
    },
    [flushTools, hasLocalToolEdits, loadDetail, resetToolSync, setCheckedTools],
  );

  const closeDetail = useCallback(() => {
    void flushTools();
    resetToolSync();
    selectedKeyRef.current = null;
    setActiveKey(null);
    setSelectedDetail(null);
  }, [flushTools, resetToolSync]);

  // Apply external sub-tab deep-link requests (such as routing Import into Local Discovery)
  useEffect(() => {
    if (!subTabRequest) return;
    if (selectedKeyRef.current) {
      closeDetail();
    }
    if (subTabRequest.tab === 'discovered') {
      setHasVisitedDiscovery(true);
    }
    setSubTab(subTabRequest.tab);
  }, [subTabRequest, closeDetail]);

  // Sync list & handle external focusUpstream deep-links
  useEffect(() => {
    void refreshTrigger;
    if (!focusUpstream && skipAutoReloadRef.current > 0) {
      skipAutoReloadRef.current -= 1;
      return;
    }
    void loadList().then((list) => {
      if (!list || !mountedRef.current) return;
      if (focusUpstream) {
        const matched = findUpstream(list, focusUpstream.scope, focusUpstream.name);
        const targetScope = matched?.scope ?? focusUpstream.scope ?? 'global';
        const targetName = matched?.name ?? focusUpstream.name;
        const isOff = matched ? resolveUpstreamHealth(matched) === 'offline' : false;
        setSubTab('services');
        openDetailForService(targetScope, targetName, isOff ? 'runtime' : 'tools');
        onClearFocusRef.current?.();
        return;
      }
      const curKey = selectedKeyRef.current;
      if (curKey) {
        const matched = list.find((u) => `${u.scope}/${u.name}` === curKey);
        if (matched) {
          void loadDetail(matched.scope, matched.name);
        } else {
          closeDetail();
        }
      }
    });
  }, [refreshTrigger, focusUpstream, loadList, loadDetail, openDetailForService, closeDetail]);

  const actions = useMcpServerActions({
    selectedDetail,
    serviceOverrides,
    latestMetaByKeyRef,
    flushTools,
    refreshAfterMutation,
    closeDetail,
  });

  const handleSaveUpstreamNote = useCallback(
    async (svc: { scope: string; name: string }, nextNote: string): Promise<boolean> => {
      try {
        const res = await patchUpstreamNote(svc.scope, svc.name, nextNote || null);
        if (!mountedRef.current) return false;
        const savedNote = res && 'note' in res ? res.note?.trim() || null : nextNote.trim() || null;
        const nextRevision = res && 'revision' in res && res.revision ? res.revision : undefined;
        const detailKey = `${svc.scope}/${svc.name}`;
        const cachedMeta = latestMetaByKeyRef.current.get(detailKey);
        if (cachedMeta) {
          latestMetaByKeyRef.current.set(detailKey, {
            ...cachedMeta,
            revision: nextRevision ?? cachedMeta.revision,
            definition: { ...cachedMeta.definition, note: savedNote },
          });
        }
        setItems((prev) => {
          const updated = prev.map((item) =>
            item.scope === svc.scope && item.name === svc.name
              ? {
                  ...item,
                  note: savedNote,
                  definition: { ...item.definition, note: savedNote },
                }
              : item,
          );
          writePageCache('upstreams:list', { items: updated, projects: projectItems });
          return updated;
        });
        setSelectedDetail((prev) => {
          if (!prev || prev.scope !== svc.scope || prev.name !== svc.name) return prev;
          const nextDetail: UpstreamDetailV3 = {
            ...prev,
            revision: nextRevision ?? prev.revision,
            note: savedNote,
            definition: { ...prev.definition, note: savedNote },
            redactedDefinition: { ...prev.redactedDefinition, note: savedNote },
          };
          writeUpstreamDetailCache(detailKey, nextDetail, serviceOverrides);
          return nextDetail;
        });
        onChangedRef.current?.();
        appToast.success(
          savedNote ? t('upstreams.note.savedToast') : t('upstreams.note.clearedToast'),
        );
        return true;
      } catch (err: unknown) {
        appToast.error(t('upstreams.note.saveFailed'), getErrorMessage(err));
        return false;
      }
    },
    [projectItems, serviceOverrides, t],
  );

  const handleSaveProjectNote = useCallback(
    async (projectId: string, nextNote: string): Promise<boolean> => {
      try {
        const detail = await fetchProjectDetail(projectId);
        const manifest = detail.manifest;
        const normalized = nextNote.trim() || null;
        await updateProject(projectId, {
          revision: detail.revision,
          name: manifest.name,
          root: manifest.root,
          description: manifest.description,
          note: normalized,
          color: manifest.color,
          disabledTools: manifest.disabledTools,
          pinnedTools: manifest.pinnedTools,
        });
        if (!mountedRef.current) return false;
        setProjectItems((prev) => {
          const updated = prev.map((proj) =>
            proj.id === projectId ? { ...proj, note: normalized } : proj,
          );
          writePageCache('upstreams:list', { items, projects: updated });
          return updated;
        });
        onChangedRef.current?.();
        appToast.success(
          normalized ? t('upstreams.groupNote.savedToast') : t('upstreams.groupNote.clearedToast'),
        );
        return true;
      } catch (err: unknown) {
        appToast.error(t('upstreams.groupNote.saveFailed'), getErrorMessage(err));
        return false;
      }
    },
    [items, t],
  );

  const handleManualRefresh = () => {
    if (subTab === 'market' && !selectedDetail) {
      setMarketTick((n) => n + 1);
      return;
    }
    void loadList(true);
    if (subTab === 'discovered') setDiscoveryRefreshTick((n) => n + 1);
    if (selectedDetail) void loadDetail(selectedDetail.scope, selectedDetail.name);
  };

  const liveServiceTokens = useMemo(
    () => resolveLiveServiceTokens(selectedDetail, toolSave.checkedTools),
    [selectedDetail, toolSave.checkedTools],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)] text-foreground">
      {/* Top 44px frameless underline tab bar hidden while full-width Detail workbench is open */}
      {!activeKey ? (
        <header
          data-mcp-top-tabs="true"
          className="zv-header-bar flex h-[44px] shrink-0 items-stretch justify-between gap-3 px-5"
        >
          <div
            role="tablist"
            aria-label={t('nav.upstreams')}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                const order: McpSubTab[] = ['services', 'discovered', 'market'];
                const next = order[(order.indexOf(subTab) + (e.key === 'ArrowRight' ? 1 : 2)) % 3];
                e.currentTarget
                  .querySelector<HTMLButtonElement>(`[data-mcp-tab="${next}"]`)
                  ?.focus();
                if (next === 'discovered') setHasVisitedDiscovery(true);
                setSubTab(next);
              }
            }}
            className="flex items-stretch gap-6"
          >
            {(['services', 'discovered', 'market'] as const).map((tabId) => {
              const active = subTab === tabId;
              const label =
                tabId === 'services'
                  ? text.tabs.myServices
                  : tabId === 'discovered'
                    ? text.tabs.localDiscovery
                    : t('market.mcpTab');
              return (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-mcp-tab={tabId}
                  onClick={() => {
                    if (tabId === 'discovered') setHasVisitedDiscovery(true);
                    setSubTab(tabId);
                  }}
                  className="zv-tab-btn zv-focus-ring"
                >
                  <span>{label}</span>
                  {tabId === 'discovered' && unadoptedCount > 0 ? (
                    <span data-mcp-discovery-badge="true" className="zv-tab-count">
                      {unadoptedCount}
                    </span>
                  ) : null}
                  {active ? <SchemeCTabIndicator layoutId="zv-tab-mcp-top" /> : null}
                </button>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Tooltip content={text.actions.refresh} side="bottom" sideOffset={6}>
              <Button
                type="button"
                variant="outline"
                size="default"
                aria-label={text.actions.refresh}
                data-mcp-refresh-btn="true"
                onClick={handleManualRefresh}
                className="h-8 w-8 px-0"
              >
                <ArrowsClockwise className="size-3.5" />
              </Button>
            </Tooltip>
            <Button
              type="button"
              size="default"
              data-mcp-add-btn="true"
              onClick={() => setAddModalOpen(true)}
              className="h-8 px-3 text-[13px] font-medium"
            >
              <Plus className="size-3.5" />
              <span>{text.actions.addMcp}</span>
            </Button>
          </div>
        </header>
      ) : null}

      {/* Main Content */}
      {activeKey ? (
        <div
          key={activeKey}
          data-mcp-detail-shell="true"
          className="zv-detail-enter flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {selectedDetail ? (
            (() => {
              const ref = { scope: selectedDetail.scope, name: selectedDetail.name };
              return (
                <McpServerDetailView
                  detail={selectedDetail}
                  projects={projectItems}
                  activeTab={detailTab}
                  onTabChange={setDetailTab}
                  checkedTools={toolSave.checkedTools}
                  toolSyncState={toolSave.syncState}
                  hasPendingToolSave={toolSave.hasPending}
                  serviceOverrides={serviceOverrides}
                  liveServiceTokens={liveServiceTokens}
                  lifecycleBusy={actions.lifecycleBusy}
                  reconnecting={actions.reconnecting}
                  togglingEnabled={actions.togglingEnabled}
                  savingIcon={actions.savingIcon}
                  deleting={actions.deleting}
                  cleaningOrphaned={actions.cleaningOrphaned}
                  onBack={closeDetail}
                  onReconnect={() =>
                    void actions.handleReconnect({
                      ...ref,
                      transport: selectedDetail.definition.transport,
                      managed: selectedDetail.lifecycle.managed,
                    })
                  }
                  onSleepOrWake={() =>
                    void actions.handleSleepOrWake({
                      ...ref,
                      status: selectedDetail.status,
                      health: selectedDetail.health,
                      enabled: selectedDetail.definition.enabled,
                    })
                  }
                  onToggleEnabled={(nextEnabled) =>
                    void actions.handleToggleEnableForService(
                      { ...ref, enabled: selectedDetail.definition.enabled },
                      nextEnabled,
                    )
                  }
                  onSaveScope={(nextScope) => actions.handleSaveScopeForService(ref, nextScope)}
                  onSaveVisibility={async (nextAgents) => {
                    await actions.handleSaveClientsForService(ref, nextAgents);
                  }}
                  onSaveIcon={actions.handleSaveIcon}
                  onSaveNote={(nextNote) => handleSaveUpstreamNote(ref, nextNote)}
                  onOpenFullEditor={() => {
                    setEditingDetail(selectedDetail);
                    setEditSheetOpen(true);
                  }}
                  onDelete={actions.handleDeleteSelected}
                  onToggleTool={toolSave.toggleTool}
                  onBulkToggleTools={toolSave.bulkToggle}
                  onDisableTools={toolSave.disableTools}
                  onCleanOrphanedOverrides={actions.handleCleanOrphanedOverrides}
                  onRefreshDetail={() => refreshAfterMutation(ref.scope, ref.name)}
                />
              );
            })()
          ) : (
            <div className="space-y-4 p-6">
              <div className="h-10 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-44 animate-pulse rounded-[10px] bg-card-subtle" />
            </div>
          )}
        </div>
      ) : (
        <div
          key={subTab}
          data-mcp-subtab-panel={subTab}
          className="zv-tab-enter flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {subTab === 'services' ? (
            <McpServicesBrowseView
              items={items}
              projects={projectItems}
              loaded={listLoaded}
              busyNames={actions.busyNames}
              onOpenDetail={(svc, tab) => openDetailForService(svc.scope, svc.name, tab)}
              onOpenAddModal={() => setAddModalOpen(true)}
              onSwitchToDiscovery={() => {
                setHasVisitedDiscovery(true);
                setSubTab('discovered');
              }}
              onSleepOrWake={(svc) => void actions.handleSleepOrWake(svc)}
              onReconnect={(svc) => void actions.handleReconnect(svc)}
              onSaveScope={actions.handleSaveScopeForService}
              onSaveClients={actions.handleSaveClientsForService}
              onToggleEnable={(svc) => void actions.handleToggleEnableForService(svc)}
              onSaveNote={handleSaveUpstreamNote}
              onSaveProjectNote={handleSaveProjectNote}
              onMutated={() => refreshAfterMutation()}
            />
          ) : subTab === 'market' ? (
            <Suspense fallback={<p className="p-5">{t('common.loadingView')}</p>}>
              <Market
                kind="mcp"
                refresh={marketTick}
                onConfigure={(draft) => {
                  setMarketDraft(draft);
                  setAddModalOpen(true);
                }}
              />
            </Suspense>
          ) : (
            <McpLocalDiscoveryView
              existingUpstreams={items}
              projects={projectItems}
              refreshTrigger={discoveryRefreshTick}
              onUnadoptedCountChange={setUnadoptedCount}
              onAdopted={() => refreshAfterMutation()}
            />
          )}
        </div>
      )}

      <McpAddModal
        open={addModalOpen}
        initialDraft={marketDraft}
        onOpenChange={(open) => {
          setAddModalOpen(open);
          if (!open) setMarketDraft(undefined);
        }}
        projects={projectItems}
        onCreated={async () => {
          setSubTab('services');
          await refreshAfterMutation();
        }}
      />

      <UpstreamSheet
        open={editSheetOpen}
        onOpenChange={setEditSheetOpen}
        detail={editingDetail}
        projects={projectItems}
        onSaved={(saved: UpstreamSavedContext | undefined) => {
          const targetScope = saved?.scope ?? editingDetail?.scope ?? 'global';
          const targetName = saved?.name ?? editingDetail?.name;
          void refreshAfterMutation(targetScope, targetName);
        }}
      />
    </div>
  );
}
