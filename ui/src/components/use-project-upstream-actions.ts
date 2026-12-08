import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { ButtonState } from '@/components/motion/button/stateful';
import { resolveUpstreamIconMeta } from '@/components/upstream-icon';
import {
  fetchUpstreamDetail,
  type ProjectDetail,
  recheckOfflineUpstreams,
  testUpstreamConnection,
  type UpstreamDef,
  type UpstreamDetail,
  updateUpstream,
} from '@/lib/api';
import { formatConnectionError, formatDuration, getErrorMessage } from '@/lib/format';
import { formatPlural, translate } from '@/lib/locale-store';
import { appToast, notifyRecheckOfflineResult } from '@/lib/toast';

export interface ProjectUpstreamActionsOptions {
  projectId: string;
  mountedRef: MutableRefObject<boolean>;
  activeProjectRef: MutableRefObject<string>;
  latestDetailRef: MutableRefObject<ProjectDetail | null>;
  setDetail: React.Dispatch<React.SetStateAction<ProjectDetail | null>>;
  loadDetail: (targetId?: string) => Promise<void>;
  scheduleAutoProbeRefresh: (targetId: string) => void;
  onChanged?: () => void;
}

/** Manage single/batch tests, enable toggles, icon updates, and offline rechecks for project services */
export function useProjectUpstreamActions({
  projectId,
  mountedRef,
  activeProjectRef,
  latestDetailRef,
  setDetail,
  loadDetail,
  scheduleAutoProbeRefresh,
  onChanged,
}: ProjectUpstreamActionsOptions) {
  const [togglingUpstreams, setTogglingUpstreams] = useState<Record<string, boolean>>({});
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingUpstream, setEditingUpstream] = useState<UpstreamDetail | null>(null);
  const [iconPickerTarget, setIconPickerTarget] = useState<{
    name: string;
    icon?: string | null;
  } | null>(null);
  const [savingUpstreamIcon, setSavingUpstreamIcon] = useState(false);
  const [testStates, setTestStates] = useState<Record<string, ButtonState>>({});
  const [batchTestingUnprobed, setBatchTestingUnprobed] = useState(false);
  const [recheckingOffline, setRecheckingOffline] = useState(false);

  const upstreamEditSeqRef = useRef(0);
  const batchTestingRef = useRef(false);
  const togglingUpstreamsRef = useRef<Set<string>>(new Set());
  const testResetTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const clearTestResetTimers = useCallback(() => {
    for (const timer of Object.values(testResetTimersRef.current)) {
      clearTimeout(timer);
    }
    testResetTimersRef.current = {};
  }, []);

  useEffect(() => {
    return () => {
      clearTestResetTimers();
    };
  }, [clearTestResetTimers]);

  useEffect(() => {
    void projectId;
    clearTestResetTimers();
    batchTestingRef.current = false;
    togglingUpstreamsRef.current.clear();
    setTogglingUpstreams({});
    setTestStates({});
    setBatchTestingUnprobed(false);
    setRecheckingOffline(false);
    setIconPickerTarget(null);
  }, [projectId, clearTestResetTimers]);

  const handleTestProjectUpstream = async (uname: string, displayName: string) => {
    const targetProjectId = projectId;
    if (testResetTimersRef.current[uname]) {
      clearTimeout(testResetTimersRef.current[uname]);
      delete testResetTimersRef.current[uname];
    }
    setTestStates((prev) => ({ ...prev, [uname]: 'loading' }));

    try {
      const res = await testUpstreamConnection({ scope: targetProjectId, name: uname });
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

      if (res.ok) {
        setTestStates((prev) => ({ ...prev, [uname]: 'success' }));
        appToast.success(
          translate('projects.actions.handshakePassed', {
            name: displayName,
            duration: formatDuration(res.durationMs),
          }),
          formatPlural(res.tools.length, {
            one: translate('projects.actions.cachedToolsOne'),
            other: translate('projects.actions.cachedToolsOther'),
          }),
        );
      } else {
        setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
        appToast.error(
          translate('projects.actions.connectFailed', { name: displayName }),
          formatConnectionError(res.error).summary,
        );
      }

      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
      appToast.error(translate('projects.actions.testException'), getErrorMessage(err));
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        testResetTimersRef.current[uname] = setTimeout(() => {
          delete testResetTimersRef.current[uname];
          if (mountedRef.current && activeProjectRef.current === targetProjectId) {
            setTestStates((prev) => ({ ...prev, [uname]: 'idle' }));
          }
        }, 1600);
      }
    }
  };

  // Batch-test all enabled pending project-scoped services
  const handleBatchTestUnprobed = async (unprobedNames: string[]) => {
    if (batchTestingRef.current || unprobedNames.length === 0) return;
    const targetProjectId = projectId;
    batchTestingRef.current = true;
    setBatchTestingUnprobed(true);
    setTestStates((prev) => {
      const next = { ...prev };
      for (const uname of unprobedNames) {
        next[uname] = 'loading';
      }
      return next;
    });

    try {
      const results = await Promise.all(
        unprobedNames.map(async (uname) => {
          try {
            const res = await testUpstreamConnection({ scope: targetProjectId, name: uname });
            return { uname, ok: res.ok, toolCount: res.tools.length };
          } catch {
            return { uname, ok: false, toolCount: 0 };
          }
        }),
      );
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

      let passed = 0;
      let failed = 0;
      let totalTools = 0;
      setTestStates((prev) => {
        const next = { ...prev };
        for (const r of results) {
          if (r.ok) {
            passed += 1;
            totalTools += r.toolCount;
            next[r.uname] = 'success';
          } else {
            failed += 1;
            next[r.uname] = 'error';
          }
        }
        return next;
      });

      if (failed === 0) {
        appToast.success(
          formatPlural(passed, {
            one: translate('projects.actions.batchAllPassedOne'),
            other: translate('projects.actions.batchAllPassedOther'),
          }),
          formatPlural(totalTools, {
            one: translate('projects.actions.batchTotalToolsOne'),
            other: translate('projects.actions.batchTotalToolsOther'),
          }),
        );
      } else if (passed > 0) {
        appToast.info(
          translate('projects.actions.batchPartialTitle', { passed, failed }),
          formatPlural(totalTools, {
            one: translate('projects.actions.batchPartialToolsOne'),
            other: translate('projects.actions.batchPartialToolsOther'),
          }),
        );
      } else {
        appToast.error(
          formatPlural(failed, {
            one: translate('projects.actions.batchAllFailedOne'),
            other: translate('projects.actions.batchAllFailedOther'),
          }),
          translate('projects.actions.batchCheckConfigHint'),
        );
      }

      await loadDetail(targetProjectId);
      onChanged?.();
    } finally {
      batchTestingRef.current = false;
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setBatchTestingUnprobed(false);
        for (const uname of unprobedNames) {
          if (testResetTimersRef.current[uname]) {
            clearTimeout(testResetTimersRef.current[uname]);
          }
          testResetTimersRef.current[uname] = setTimeout(() => {
            delete testResetTimersRef.current[uname];
            if (mountedRef.current && activeProjectRef.current === targetProjectId) {
              setTestStates((prev) => ({ ...prev, [uname]: 'idle' }));
            }
          }, 1600);
        }
      }
    }
  };

  // Toggle enabled/disabled state inline for a project-scoped service
  const handleToggleProjectUpstreamEnabled = async (
    uname: string,
    displayName: string,
    nextEnabled: boolean,
  ) => {
    const targetProjectId = projectId;
    if (togglingUpstreamsRef.current.has(uname)) return;
    togglingUpstreamsRef.current.add(uname);
    setTogglingUpstreams((prev) => ({ ...prev, [uname]: true }));

    // Optimistically update local manifest and status map
    const prevDetailSnapshot = latestDetailRef.current;
    setDetail((prev) => {
      if (!prev?.manifest.upstreams?.[uname]) return prev;
      return {
        ...prev,
        manifest: {
          ...prev.manifest,
          upstreams: {
            ...prev.manifest.upstreams,
            [uname]: {
              ...prev.manifest.upstreams[uname],
              enabled: nextEnabled,
            },
          },
        },
      };
    });

    try {
      const upDetail = await fetchUpstreamDetail(targetProjectId, uname);
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

      const nextDefinition: UpstreamDef = {
        ...upDetail.definition,
        enabled: nextEnabled,
      };
      const res = await updateUpstream(targetProjectId, uname, {
        revision: upDetail.revision,
        definition: nextDefinition,
      });
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

      const isRemote =
        upDetail.definition.transport === 'http' || upDetail.definition.transport === 'sse';
      const autoProbing = res?.autoProbing ?? (nextEnabled && isRemote);
      if (autoProbing) {
        appToast.toolMutationSuccess(
          translate('projects.actions.enabledAutoProbe', { name: displayName }),
        );
      } else {
        appToast.toolMutationSuccess(
          translate(
            nextEnabled ? 'projects.actions.enabledService' : 'projects.actions.disabledService',
            { name: displayName },
          ),
        );
      }
      await loadDetail(targetProjectId);
      onChanged?.();
      if (autoProbing) {
        scheduleAutoProbeRefresh(targetProjectId);
      }
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        if (prevDetailSnapshot) {
          setDetail(prevDetailSnapshot);
        }
        appToast.error(translate('projects.actions.toggleFailed'), getErrorMessage(err));
      }
    } finally {
      togglingUpstreamsRef.current.delete(uname);
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setTogglingUpstreams((prev) => {
          if (!prev[uname]) return prev;
          const next = { ...prev };
          delete next[uname];
          return next;
        });
      }
    }
  };

  // Fetch unredacted detail before opening the edit drawer
  const handleOpenEditUpstream = useCallback(
    async (uname: string) => {
      const targetProjectId = projectId;
      const reqSeq = ++upstreamEditSeqRef.current;
      try {
        const upDetail = await fetchUpstreamDetail(targetProjectId, uname);
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetProjectId ||
          reqSeq !== upstreamEditSeqRef.current
        ) {
          return;
        }
        setEditingUpstream(upDetail);
        setSheetOpen(true);
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetProjectId ||
          reqSeq !== upstreamEditSeqRef.current
        ) {
          return;
        }
        appToast.error(translate('projects.actions.loadDetailFailed'), getErrorMessage(err));
      }
    },
    [projectId, mountedRef, activeProjectRef],
  );

  // Fetch unredacted config and latest revision before persisting service icon update
  const handleSaveProjectUpstreamIcon = async (nextIcon: string | undefined) => {
    if (!iconPickerTarget || savingUpstreamIcon) return;
    const targetProjectId = projectId;
    const targetName = iconPickerTarget.name;
    setSavingUpstreamIcon(true);
    try {
      const upDetail = await fetchUpstreamDetail(targetProjectId, targetName);
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      const nextDefinition = {
        ...upDetail.definition,
        icon: nextIcon,
      };
      if (!nextIcon) {
        delete nextDefinition.icon;
      }
      await updateUpstream(targetProjectId, targetName, {
        revision: upDetail.revision,
        definition: nextDefinition,
      });
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      setIconPickerTarget(null);
      const meta = resolveUpstreamIconMeta(nextIcon);
      appToast.success(
        nextIcon
          ? translate('projects.actions.iconUpdated', { name: targetName, icon: meta.name })
          : translate('projects.actions.iconReset', { name: targetName }),
      );
      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        appToast.error(translate('projects.actions.iconUpdateFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setSavingUpstreamIcon(false);
      }
    }
  };

  const handleRecheckProjectOffline = async () => {
    if (recheckingOffline) return;
    const targetProjectId = projectId;
    setRecheckingOffline(true);
    try {
      const res = await recheckOfflineUpstreams(targetProjectId);
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      await loadDetail(targetProjectId);
      onChanged?.();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      appToast.error(translate('projects.actions.recheckFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setRecheckingOffline(false);
      }
    }
  };

  const openAddUpstreamSheet = () => {
    setEditingUpstream(null);
    setSheetOpen(true);
  };

  return {
    togglingUpstreams,
    sheetOpen,
    setSheetOpen,
    editingUpstream,
    iconPickerTarget,
    setIconPickerTarget,
    savingUpstreamIcon,
    testStates,
    batchTestingUnprobed,
    recheckingOffline,
    openAddUpstreamSheet,
    handleTestProjectUpstream,
    handleBatchTestUnprobed,
    handleToggleProjectUpstreamEnabled,
    handleOpenEditUpstream,
    handleSaveProjectUpstreamIcon,
    handleRecheckProjectOffline,
  };
}
