import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type ProjectDetail,
  recheckOfflineUpstreams,
  testUpstreamConnection,
  updateProjectServices,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { formatPlural, translate } from '@/lib/locale-store';
import { resolveDetailBoundServices } from '@/lib/project-helpers';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { appToast, notifyRecheckOfflineResult } from '@/lib/toast';

export interface ProjectUpstreamActionsOptions {
  projectId: string;
  mountedRef: MutableRefObject<boolean>;
  activeProjectRef: MutableRefObject<string>;
  latestDetailRef: MutableRefObject<ProjectDetail | null>;
  globalRevisionRef: { readonly current: string };
  onDetailUpdated?: (next: ProjectDetail) => void;
  onGlobalRevisionUpdated: (nextRev: string) => void;
  loadDetail: (targetId?: string) => Promise<void>;
  onChanged?: () => void;
}

/** Manage batch probes, offline rechecks, new-service sheet, and service unbinding for a project */
export function useProjectUpstreamActions({
  projectId,
  mountedRef,
  activeProjectRef,
  latestDetailRef,
  globalRevisionRef,
  onDetailUpdated,
  onGlobalRevisionUpdated,
  loadDetail,
  onChanged,
}: ProjectUpstreamActionsOptions) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [batchTestingUnprobed, setBatchTestingUnprobed] = useState(false);
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [removingServices, setRemovingServices] = useState<Record<string, boolean>>({});

  const batchTestingRef = useRef(false);
  const removingServicesRef = useRef<Set<string>>(new Set());
  const pendingRemovalsByProjectRef = useRef<Map<string, number>>(new Map());
  const pendingReloadByProjectRef = useRef<Set<string>>(new Set());

  const enqueueServiceWrite = useMemo(
    () => createSerialWriteQueue(() => latestDetailRef.current),
    [latestDetailRef],
  );

  useEffect(() => {
    void projectId;
    batchTestingRef.current = false;
    removingServicesRef.current.clear();
    setSheetOpen(false);
    setPickerOpen(false);
    setBatchTestingUnprobed(false);
    setRecheckingOffline(false);
    setRemovingServices({});
  }, [projectId]);

  // Batch-test all enabled unconnected services bound to this project
  const handleBatchTestUnprobed = useCallback(
    async (unprobedNames: string[]) => {
      if (batchTestingRef.current || unprobedNames.length === 0) return;
      const targetProjectId = projectId;
      batchTestingRef.current = true;
      setBatchTestingUnprobed(true);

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
        for (const r of results) {
          if (r.ok) {
            passed += 1;
            totalTools += r.toolCount;
          } else {
            failed += 1;
          }
        }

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
        }
      }
    },
    [projectId, mountedRef, activeProjectRef, loadDetail, onChanged],
  );

  // Atomically remove a single bound service from this project via serialized writes
  const handleRemoveServiceFromProject = useCallback(
    async (uname: string, displayName: string) => {
      const targetProjectId = projectId;
      if (removingServicesRef.current.has(uname)) return;
      removingServicesRef.current.add(uname);
      setRemovingServices((prev) => ({ ...prev, [uname]: true }));
      pendingRemovalsByProjectRef.current.set(
        targetProjectId,
        (pendingRemovalsByProjectRef.current.get(targetProjectId) ?? 0) + 1,
      );

      try {
        await enqueueServiceWrite(async (latest) => {
          if (latest.id !== targetProjectId) return;
          const projectName = latest.manifest.name.trim() || targetProjectId;
          const currentNames = resolveDetailBoundServices(latest, targetProjectId).map(
            (s) => s.name,
          );
          if (!currentNames.includes(uname)) return;
          const nextNames = currentNames.filter((name) => name !== uname);
          const res = await updateProjectServices(targetProjectId, {
            serviceNames: nextNames,
            revision: globalRevisionRef.current || null,
          });
          if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

          onGlobalRevisionUpdated(res.globalRevision);
          const remainingSet = new Set(res.serviceNames);
          const nextManifestUpstreams = { ...latest.manifest.upstreams };
          delete nextManifestUpstreams[uname];
          const updatedDetail: ProjectDetail = {
            ...latest,
            services: (latest.services || []).filter((svc) => remainingSet.has(svc.name)),
            manifest: {
              ...latest.manifest,
              upstreams: nextManifestUpstreams,
            },
          };
          latestDetailRef.current = updatedDetail;
          onDetailUpdated?.(updatedDetail);
          pendingReloadByProjectRef.current.add(targetProjectId);

          const becameUnbound = res.transitionedToUnassigned.includes(uname);
          appToast.toolMutationSuccess(
            translate(
              becameUnbound
                ? 'projects.servicesTab.removedToUnboundToast'
                : 'projects.servicesTab.removedToast',
              { name: displayName, project: projectName },
            ),
          );
        });
      } catch (err: unknown) {
        if (mountedRef.current && activeProjectRef.current === targetProjectId) {
          appToast.error(translate('projects.detail.saveFailed'), getErrorMessage(err));
        }
      } finally {
        removingServicesRef.current.delete(uname);
        const nextPending = Math.max(
          0,
          (pendingRemovalsByProjectRef.current.get(targetProjectId) ?? 0) - 1,
        );
        if (nextPending === 0) {
          pendingRemovalsByProjectRef.current.delete(targetProjectId);
        } else {
          pendingRemovalsByProjectRef.current.set(targetProjectId, nextPending);
        }
        if (mountedRef.current && activeProjectRef.current === targetProjectId) {
          setRemovingServices((prev) => {
            if (!prev[uname]) return prev;
            const next = { ...prev };
            delete next[uname];
            return next;
          });
          if (nextPending === 0 && pendingReloadByProjectRef.current.has(targetProjectId)) {
            pendingReloadByProjectRef.current.delete(targetProjectId);
            await loadDetail(targetProjectId);
            onChanged?.();
          }
        }
      }
    },
    [
      projectId,
      mountedRef,
      activeProjectRef,
      latestDetailRef,
      globalRevisionRef,
      onDetailUpdated,
      onGlobalRevisionUpdated,
      enqueueServiceWrite,
      loadDetail,
      onChanged,
    ],
  );

  const handleRecheckProjectOffline = useCallback(async () => {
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
  }, [projectId, recheckingOffline, mountedRef, activeProjectRef, loadDetail, onChanged]);

  const openAddUpstreamSheet = useCallback(() => {
    setSheetOpen(true);
  }, []);

  return {
    sheetOpen,
    setSheetOpen,
    pickerOpen,
    setPickerOpen,
    batchTestingUnprobed,
    recheckingOffline,
    removingServices,
    openAddUpstreamSheet,
    handleBatchTestUnprobed,
    handleRemoveServiceFromProject,
    handleRecheckProjectOffline,
  };
}
