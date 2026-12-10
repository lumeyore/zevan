import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useProjectUpstreamActions } from '@/components/use-project-upstream-actions';
import {
  fetchOverview,
  fetchProjectDetail,
  fetchTokens,
  fetchUpstreamDetail,
  type GatewayEvent,
  listProjects,
  listUpstreams,
  type OverviewResponse,
  type PreviewToolItem,
  type ProjectDetail,
  type ProjectSummary,
  previewProjectTools,
  type RecentCallSummary,
  subscribeGatewayEvents,
  type TokensResponse,
  type UpstreamSummary,
  updateProject,
  type ViewPreview,
} from '@/lib/api';
import { isFreezeSessionToolsEnabled } from '@/lib/cache-protection';
import { getErrorMessage } from '@/lib/format';
import { translate } from '@/lib/locale-store';
import { togglePinnedToolList, updatePinnedTools } from '@/lib/pinned-tools-api';
import {
  buildExclusiveServicesSummary,
  buildPreviewAgentOptions,
  buildProjectCanvasServers,
  countOfflineProjectRemotes,
  groupPreviewTools,
  isUpstreamBoundToProject,
  mergeProjectOnlineClients,
  type ProjectDetailTab,
  resolveDetailBoundServices,
  summarizePreviewTokens,
} from '@/lib/project-helpers';
import { extractClientScopeProject } from '@/lib/route-ripples';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { appToast, useCopyFeedback } from '@/lib/toast';

export interface ProjectDetailControllerOptions {
  projectId: string;
  refreshTrigger: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onChanged?: () => void;
}

/** Manage project detail data fetching, live event sync, and serial tool toggle write queue */
export function useProjectDetailController({
  projectId,
  refreshTrigger,
  onSubscribeGatewayEvent,
  onChanged,
}: ProjectDetailControllerOptions) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [detailTab, setDetailTab] = useState<ProjectDetailTab>('services');
  const [disabledTools, setDisabledTools] = useState<string[]>([]);
  const [togglingToolKeys, setTogglingToolKeys] = useState<Record<string, boolean>>({});
  const [pinningToolIds, setPinningToolIds] = useState<Record<string, boolean>>({});
  const [detailError, setDetailError] = useState<string | null>(null);

  const [preview, setPreview] = useState<ViewPreview | null>(null);
  const [previewAgent, setPreviewAgent] = useState('all');
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);
  const [previewSearch, setPreviewSearch] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedPreviewTools, setExpandedPreviewTools] = useState<Record<string, boolean>>({});
  const [overrideTool, setOverrideTool] = useState<PreviewToolItem | null>(null);
  const [playgroundTool, setPlaygroundTool] = useState<PreviewToolItem | null>(null);

  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [snippetOpen, setSnippetOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const [upstreamStatusMap, setUpstreamStatusMap] = useState<Record<string, UpstreamSummary>>({});
  const [allUpstreams, setAllUpstreams] = useState<UpstreamSummary[]>([]);
  const [allProjects, setAllProjects] = useState<ProjectSummary[]>([]);
  const [globalRevision, setGlobalRevision] = useState('');
  const [allUpstreamIconMap, setAllUpstreamIconMap] = useState<Record<string, string | null>>({});
  const [allDisabledUpstreams, setAllDisabledUpstreams] = useState<Set<string>>(() => new Set());
  const [overviewSnapshot, setOverviewSnapshot] = useState<OverviewResponse | null>(null);
  const [upstreamFailures, setUpstreamFailures] = useState<
    Record<string, { kind: string; ts: number; message: string }>
  >({});
  const [liveProjectCall, setLiveProjectCall] = useState<RecentCallSummary | null>(null);

  const { copied: rootCopied, copy: copyRootPath, reset: resetRootCopied } = useCopyFeedback();

  const mountedRef = useRef(true);
  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const globalRevisionRef = useRef('');
  const updateGlobalRevision = useCallback((nextRev: string) => {
    globalRevisionRef.current = nextRev;
    setGlobalRevision(nextRev);
  }, []);
  const previewAgentRef = useRef('all');
  const detailSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const lastDetailLoadRef = useRef<{ projectId: string; startedAt: number }>({
    projectId: '',
    startedAt: 0,
  });
  const lastRefreshTriggerRef = useRef<{ projectId: string; trigger: number }>({
    projectId: '',
    trigger: -1,
  });
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoProbeTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const latestDetailRef = useRef<ProjectDetail | null>(null);
  const disabledToolsRef = useRef<string[]>([]);
  disabledToolsRef.current = disabledTools;
  const pendingToolWritesByProjectRef = useRef<Map<string, number>>(new Map());
  const inFlightPinIdsRef = useRef<Set<string>>(new Set());

  const enqueueProjectWrite = useMemo(
    () => createSerialWriteQueue(() => latestDetailRef.current),
    [],
  );

  const clearAutoProbeTimers = useCallback(() => {
    for (const timer of autoProbeTimersRef.current) {
      clearTimeout(timer);
    }
    autoProbeTimersRef.current = [];
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
      clearAutoProbeTimers();
    };
  }, [clearAutoProbeTimers]);

  useEffect(() => {
    void projectId;
    if (sseRefreshTimerRef.current) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
    clearAutoProbeTimers();
    latestDetailRef.current = null;
    previewAgentRef.current = 'all';
    resetRootCopied();
    setDetail(null);
    setDetailTab('services');
    setDetailError(null);
    setTogglingToolKeys({});
    setPinningToolIds({});
    inFlightPinIdsRef.current.clear();
    setPreviewAgent('all');
    setPreviewSearch('');
    setCollapsedGroups({});
    setExpandedPreviewTools({});
    setOverrideTool(null);
    setPlaygroundTool(null);
    setUpstreamStatusMap({});
    setAllDisabledUpstreams(new Set());
    setUpstreamFailures({});
    setEditDialogOpen(false);
    setLiveProjectCall(null);
  }, [projectId, clearAutoProbeTimers, resetRootCopied]);

  const handleDetailTabChange = useCallback((nextTab: ProjectDetailTab) => {
    setDetailTab(nextTab);
    if (nextTab !== 'tools') {
      setOverrideTool(null);
      setPlaygroundTool(null);
    }
  }, []);

  const loadDetail = useCallback(
    async (targetId = projectId) => {
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
      lastDetailLoadRef.current = { projectId: targetId, startedAt: Date.now() };
      const seq = ++detailSeqRef.current;
      const pSeq = ++previewSeqRef.current;
      const currentAgent = previewAgentRef.current || 'all';
      try {
        const [d, pv, upRes, tokRes, ovRes, projRes] = await Promise.all([
          fetchProjectDetail(targetId),
          previewProjectTools(targetId, currentAgent),
          listUpstreams().catch(() => ({
            globalRevision: '',
            items: [] as UpstreamSummary[],
          })),
          fetchTokens().catch(() => ({
            entryTokens: [] as TokensResponse['entryTokens'],
          })),
          fetchOverview().catch(() => null),
          listProjects().catch(() => ({
            items: [] as ProjectSummary[],
          })),
        ]);
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }

        const statusMap: Record<string, UpstreamSummary> = {};
        const iconMap: Record<string, string | null> = {};
        const disabledSet = new Set<string>();
        const failedNames: string[] = [];
        for (const item of upRes.items || []) {
          const icon = item.icon ?? item.definition?.icon ?? null;
          iconMap[`${item.scope}/${item.name}`] = icon;
          iconMap[`${targetId}/${item.name}`] = icon;
          if (!item.enabled) {
            disabledSet.add(`${item.scope}/${item.name}`);
            disabledSet.add(`${targetId}/${item.name}`);
          }
          if (!isUpstreamBoundToProject(item, targetId)) continue;
          statusMap[item.name] = item;
          if (item.status === 'failed' || item.status === 'exited') {
            failedNames.push(item.name);
          }
        }

        latestDetailRef.current = d;
        setDetailError(null);
        setDetail(d);
        if ((pendingToolWritesByProjectRef.current.get(targetId) ?? 0) === 0) {
          const nextDisabled = d.manifest.disabledTools || [];
          disabledToolsRef.current = nextDisabled;
          setDisabledTools(nextDisabled);
        }
        if (pSeq === previewSeqRef.current) {
          setPreview(pv);
        }
        setRegisteredTokens(tokRes.entryTokens || []);
        setAllUpstreams(upRes.items || []);
        setAllProjects(projRes.items || []);
        updateGlobalRevision(upRes.globalRevision || '');
        setUpstreamStatusMap(statusMap);
        setAllUpstreamIconMap(iconMap);
        setAllDisabledUpstreams(disabledSet);
        setOverviewSnapshot(ovRes);

        if (failedNames.length === 0) {
          setUpstreamFailures({});
          return;
        }

        const detailResults = await Promise.all(
          failedNames.map((uname) => fetchUpstreamDetail(targetId, uname).catch(() => null)),
        );
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }

        const nextFailures: Record<string, { kind: string; ts: number; message: string }> = {};
        for (const upDetail of detailResults) {
          if (upDetail?.failure) {
            nextFailures[upDetail.name] = {
              kind: upDetail.failure.kind,
              ts: upDetail.failure.ts,
              message: upDetail.failure.message,
            };
          }
        }
        setUpstreamFailures(nextFailures);
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }
        const msg = getErrorMessage(err);
        setDetailError(msg);
        appToast.error(translate('projects.detail.loadFailed'), msg);
      }
    },
    [projectId, updateGlobalRevision],
  );

  // Switch client perspective and refresh preview
  const handlePreviewAgentChange = useCallback(
    async (nextAgent: string) => {
      previewAgentRef.current = nextAgent;
      setPreviewAgent(nextAgent);
      const targetId = projectId;
      const pSeq = ++previewSeqRef.current;
      try {
        const pv = await previewProjectTools(targetId, nextAgent);
        if (
          mountedRef.current &&
          activeProjectRef.current === targetId &&
          pSeq === previewSeqRef.current
        ) {
          setPreview(pv);
        }
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          activeProjectRef.current === targetId &&
          pSeq === previewSeqRef.current
        ) {
          appToast.error(translate('projects.detail.previewSwitchFailed'), getErrorMessage(err));
        }
      }
    },
    [projectId],
  );

  const scheduleAutoProbeRefresh = useCallback(
    (targetId: string) => {
      clearAutoProbeTimers();
      for (const delayMs of [900, 2600]) {
        const timer = setTimeout(() => {
          if (!mountedRef.current || activeProjectRef.current !== targetId) return;
          void loadDetail(targetId);
          onChangedRef.current?.();
        }, delayMs);
        autoProbeTimersRef.current.push(timer);
      }
    },
    [clearAutoProbeTimers, loadDetail],
  );

  const upstreamActions = useProjectUpstreamActions({
    projectId,
    mountedRef,
    activeProjectRef,
    latestDetailRef,
    globalRevisionRef,
    onDetailUpdated: setDetail,
    onGlobalRevisionUpdated: updateGlobalRevision,
    loadDetail,
    onChanged,
  });

  useEffect(() => {
    const prev = lastRefreshTriggerRef.current;
    const sameProject = prev.projectId === projectId;
    lastRefreshTriggerRef.current = { projectId, trigger: refreshTrigger };
    // Coalesce duplicate fetches when SSE just refreshed this project to avoid double five-request bursts
    if (
      sameProject &&
      lastDetailLoadRef.current.projectId === projectId &&
      Date.now() - lastDetailLoadRef.current.startedAt < 280
    ) {
      return;
    }
    void loadDetail(projectId);
  }, [projectId, refreshTrigger, loadDetail]);

  // Subscribe to live SSE events to sync current project bindings and latest call summary
  useEffect(() => {
    const scheduleDetailRefresh = (immediate = false) => {
      const scheduledAt = Date.now();
      if (immediate) {
        if (sseRefreshTimerRef.current) {
          clearTimeout(sseRefreshTimerRef.current);
          sseRefreshTimerRef.current = null;
        }
        void loadDetail(activeProjectRef.current);
        return;
      }
      if (sseRefreshTimerRef.current) return;
      sseRefreshTimerRef.current = setTimeout(() => {
        sseRefreshTimerRef.current = null;
        const curPid = activeProjectRef.current;
        if (!mountedRef.current) return;
        if (
          lastDetailLoadRef.current.projectId === curPid &&
          lastDetailLoadRef.current.startedAt >= scheduledAt
        ) {
          return;
        }
        void loadDetail(curPid);
      }, 450);
    };

    const handleGatewayEvent = (ev: GatewayEvent) => {
      const curPid = activeProjectRef.current;
      if (ev.type === 'session_connected' || ev.type === 'session_disconnected') {
        scheduleDetailRefresh(true);
        return;
      }
      if (ev.type === 'upstream_status_changed') {
        // Top-level shared stream already triggers refreshTrigger; refresh locally only when unmanaged
        if (!onSubscribeGatewayEvent && (ev.scope === curPid || ev.scope === 'global')) {
          scheduleDetailRefresh(false);
        }
        return;
      }
      if (ev.type === 'call_started') {
        if (ev.toolName === 'zevan__use_project') {
          scheduleDetailRefresh(false);
        }
        return;
      }
      if (ev.type === 'call_finished') {
        const evPid = extractClientScopeProject(ev.clientId);
        const isDirectHit = evPid === curPid;
        const isUseProject = ev.toolName === 'zevan__use_project';
        if (!isDirectHit && !isUseProject) return;
        if (isDirectHit) {
          setLiveProjectCall({
            clientId: ev.clientId,
            clientName: ev.clientName,
            serverId: ev.serverId,
            toolName: ev.toolName,
            durationMs: ev.durationMs,
            ok: ev.ok,
            ts: Math.floor(ev.ts / 1000),
            projectId: curPid,
          });
        }
        scheduleDetailRefresh(isUseProject);
      }
    };

    const unsubscribe = onSubscribeGatewayEvent
      ? onSubscribeGatewayEvent(handleGatewayEvent)
      : subscribeGatewayEvents(handleGatewayEvent);
    return () => {
      unsubscribe();
    };
  }, [loadDetail, onSubscribeGatewayEvent]);

  const toggleProjectTool = async (toolKey: string, exposedName: string, nextEnabled: boolean) => {
    const targetId = activeProjectRef.current;
    const prevDisabledSnapshot = disabledToolsRef.current;
    const wasDisabledByExposed = prevDisabledSnapshot.includes(exposedName);
    const optimisticDisabled = nextEnabled
      ? prevDisabledSnapshot.filter((x) => x !== toolKey && x !== exposedName)
      : Array.from(new Set([...prevDisabledSnapshot, toolKey]));
    disabledToolsRef.current = optimisticDisabled;
    setDisabledTools(optimisticDisabled);
    setTogglingToolKeys((prev) => ({ ...prev, [toolKey]: true }));
    pendingToolWritesByProjectRef.current.set(
      targetId,
      (pendingToolWritesByProjectRef.current.get(targetId) ?? 0) + 1,
    );
    try {
      await enqueueProjectWrite(async (latest) => {
        if (latest.id !== targetId) return;
        const baseDisabled = latest.manifest.disabledTools || [];
        const computedDisabled = nextEnabled
          ? baseDisabled.filter((x) => x !== toolKey && x !== exposedName)
          : Array.from(new Set([...baseDisabled, toolKey]));
        const resp = await updateProject(latest.id, {
          revision: latest.revision,
          newId: latest.id,
          name: latest.manifest.name,
          root: latest.manifest.root,
          note: latest.manifest.note ?? null,
          disabledTools: computedDisabled,
        });
        const updated: ProjectDetail = {
          ...latest,
          revision: resp.revision,
          manifest: {
            ...latest.manifest,
            disabledTools: computedDisabled,
          },
        };
        if (mountedRef.current && activeProjectRef.current === targetId) {
          latestDetailRef.current = updated;
          setDetail(updated);
          if (isFreezeSessionToolsEnabled()) {
            appToast.toolMutationSuccess(
              translate(
                nextEnabled
                  ? 'projects.detail.toolEnabledToast'
                  : 'projects.detail.toolDisabledToast',
              ),
            );
          }
        }
      });
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetId) {
        const rolledBack = nextEnabled
          ? Array.from(
              new Set([
                ...disabledToolsRef.current,
                ...(wasDisabledByExposed ? [exposedName] : [toolKey]),
              ]),
            )
          : disabledToolsRef.current.filter((x) => x !== toolKey);
        disabledToolsRef.current = rolledBack;
        setDisabledTools(rolledBack);
        appToast.error(translate('projects.detail.saveFailed'), getErrorMessage(err));
      }
    } finally {
      const nextPending = Math.max(
        0,
        (pendingToolWritesByProjectRef.current.get(targetId) ?? 0) - 1,
      );
      if (nextPending === 0) {
        pendingToolWritesByProjectRef.current.delete(targetId);
      } else {
        pendingToolWritesByProjectRef.current.set(targetId, nextPending);
      }
      if (mountedRef.current && activeProjectRef.current === targetId) {
        setTogglingToolKeys((prev) => {
          if (!prev[toolKey]) return prev;
          const next = { ...prev };
          delete next[toolKey];
          return next;
        });
        if (nextPending === 0) {
          void loadDetail(targetId);
          onChangedRef.current?.();
        }
      }
    }
  };

  const toggleProjectPinTool = async (
    toolId: string,
    originalName: string,
    nextPinned: boolean,
  ) => {
    const targetId = activeProjectRef.current;
    const inflightKey = `${targetId}::${toolId}`;
    if (inFlightPinIdsRef.current.has(inflightKey)) return;
    inFlightPinIdsRef.current.add(inflightKey);
    setPinningToolIds((prev) => ({ ...prev, [toolId]: true }));
    try {
      await enqueueProjectWrite(async (latest) => {
        if (latest.id !== targetId) return;
        const currentPins = latest.manifest.pinnedTools ?? [];
        const nextPins = togglePinnedToolList(currentPins, toolId, nextPinned);
        const res = await updatePinnedTools({ project: targetId, pinnedTools: nextPins });
        const freshDetail = await fetchProjectDetail(targetId).catch(() => null);
        const updated: ProjectDetail = freshDetail ?? {
          ...latest,
          manifest: {
            ...latest.manifest,
            pinnedTools: res.pinnedTools,
          },
        };
        if (mountedRef.current && activeProjectRef.current === targetId) {
          latestDetailRef.current = updated;
          setDetail(updated);
          appToast.toolMutationSuccess(
            translate(nextPinned ? 'pinTools.toast.pinned' : 'pinTools.toast.unpinned', {
              tool: originalName,
            }),
          );
          void loadDetail(targetId);
          onChangedRef.current?.();
        }
      });
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetId) {
        appToast.error(translate('pinTools.toast.saveFailed'), getErrorMessage(err));
      }
    } finally {
      inFlightPinIdsRef.current.delete(inflightKey);
      if (mountedRef.current && activeProjectRef.current === targetId) {
        setPinningToolIds((prev) => {
          if (!prev[toolId]) return prev;
          const next = { ...prev };
          delete next[toolId];
          return next;
        });
      }
    }
  };

  const previewAgentOptions = useMemo(
    () => buildPreviewAgentOptions(registeredTokens, detail),
    [registeredTokens, detail],
  );

  const groupedPreviewTools = useMemo(
    () =>
      groupPreviewTools({
        preview,
        previewSearch,
        disabledTools,
        detail,
        allUpstreamIconMap,
        projectId,
      }),
    [preview, previewSearch, disabledTools, detail, allUpstreamIconMap, projectId],
  );

  const { mergedOnlineClients, boundClientIds } = useMemo(
    () => mergeProjectOnlineClients(overviewSnapshot, detail, projectId),
    [overviewSnapshot, detail, projectId],
  );

  const projectCanvasServers = useMemo(
    () =>
      buildProjectCanvasServers({
        detail,
        overviewSnapshot,
        preview,
        upstreamStatusMap,
        projectId,
      }),
    [detail, overviewSnapshot, preview, upstreamStatusMap, projectId],
  );

  const exclusiveSummary = useMemo(
    () =>
      buildExclusiveServicesSummary({
        detail,
        upstreamStatusMap,
        overviewSnapshot,
        projectId,
      }),
    [detail, upstreamStatusMap, overviewSnapshot, projectId],
  );

  const { otherProjectsCount, otherUpstreamsCount } = useMemo(() => {
    const others = (overviewSnapshot?.projects || []).filter((p) => p.id !== projectId);
    return {
      otherProjectsCount: others.length,
      otherUpstreamsCount: others.reduce((sum, p) => sum + p.upstreamCount, 0),
    };
  }, [overviewSnapshot?.projects, projectId]);

  const effectiveLatestProjectCall = useMemo(() => {
    if (liveProjectCall && liveProjectCall.projectId === projectId) {
      return liveProjectCall;
    }
    if (
      detail?.recentCall &&
      (!detail.recentCall.projectId || detail.recentCall.projectId === projectId)
    ) {
      return detail.recentCall;
    }
    if (overviewSnapshot?.recentCall && overviewSnapshot.recentCall.projectId === projectId) {
      return overviewSnapshot.recentCall;
    }
    return null;
  }, [liveProjectCall, detail?.recentCall, overviewSnapshot?.recentCall, projectId]);

  const boundServices = useMemo(
    () => resolveDetailBoundServices(detail, projectId),
    [detail, projectId],
  );

  const boundServiceNames = useMemo(
    () => new Set(boundServices.map((svc) => svc.name)),
    [boundServices],
  );

  const { totalEnabledTools, totalEnabledPreviewTokens } = useMemo(() => {
    const summary = summarizePreviewTokens(preview, disabledTools);
    return {
      totalEnabledTools: summary.totalEnabledTools,
      totalEnabledPreviewTokens: summary.totalEstimatedTokens,
    };
  }, [preview, disabledTools]);

  const offlineProjectRemoteCount = useMemo(
    () => countOfflineProjectRemotes(detail, upstreamStatusMap),
    [detail, upstreamStatusMap],
  );

  const disabledUpstreams = useMemo(() => {
    const next = new Set(allDisabledUpstreams);
    for (const svc of boundServices) {
      const projKey = `${projectId}/${svc.name}`;
      const globalKey = `global/${svc.name}`;
      if (!svc.enabled) {
        next.add(projKey);
        next.add(globalKey);
      } else {
        next.delete(projKey);
        next.delete(globalKey);
      }
    }
    return next;
  }, [allDisabledUpstreams, boundServices, projectId]);

  const activePlaygroundTool = useMemo(() => {
    if (!playgroundTool) return null;
    return (
      preview?.tools.find(
        (item) =>
          item.definedIn === playgroundTool.definedIn &&
          item.upstream === playgroundTool.upstream &&
          item.originalName === playgroundTool.originalName,
      ) ?? playgroundTool
    );
  }, [playgroundTool, preview]);

  return {
    detail,
    detailTab,
    setDetailTab: handleDetailTabChange,
    detailError,
    disabledTools,
    disabledUpstreams,
    preview,
    previewAgent,
    registeredTokens,
    previewSearch,
    setPreviewSearch,
    collapsedGroups,
    setCollapsedGroups,
    expandedPreviewTools,
    setExpandedPreviewTools,
    overrideTool,
    setOverrideTool,
    playgroundTool: activePlaygroundTool,
    setPlaygroundTool,
    togglingToolKeys,
    pinningToolIds,
    editDialogOpen,
    setEditDialogOpen,
    snippetOpen,
    setSnippetOpen,
    deleteOpen,
    setDeleteOpen,
    deletingProject,
    setDeletingProject,
    upstreamStatusMap,
    allUpstreams,
    allProjects,
    globalRevision,
    boundServices,
    boundServiceNames,
    overviewSnapshot,
    upstreamFailures,
    rootCopied,
    copyRootPath,
    previewAgentOptions,
    groupedPreviewTools,
    mergedOnlineClients,
    boundClientIds,
    projectCanvasServers,
    exclusiveSummary,
    otherProjectsCount,
    otherUpstreamsCount,
    effectiveLatestProjectCall,
    totalEnabledTools,
    totalEnabledPreviewTokens,
    offlineProjectRemoteCount,
    loadDetail,
    scheduleAutoProbeRefresh,
    handlePreviewAgentChange,
    toggleProjectTool,
    toggleProjectPinTool,
    ...upstreamActions,
  };
}
