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

/** 管理项目详情页专属服务的单测、批量测、启停切换、图标修改与离线重检 */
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
          `${displayName} 握手通过 (${formatDuration(res.durationMs)})`,
          `已缓存 ${res.tools.length} 项工具`,
        );
      } else {
        setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
        appToast.error(`${displayName} 连接失败`, formatConnectionError(res.error).summary);
      }

      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
      appToast.error('测试连接异常', getErrorMessage(err));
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

  // 批量测试当前项目下所有已启用且待连接的专属服务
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
        appToast.success(`已完成 ${passed} 项待连接服务测试`, `共获取 ${totalTools} 项可用工具`);
      } else if (passed > 0) {
        appToast.info(
          `测试完成：${passed} 项通过，${failed} 项失败`,
          `已获取 ${totalTools} 项工具`,
        );
      } else {
        appToast.error(`${failed} 项待连接服务均连接失败`, '请检查服务命令、端点或认证配置');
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

  // 行内切换项目专属服务的启用/停用状态
  const handleToggleProjectUpstreamEnabled = async (
    uname: string,
    displayName: string,
    nextEnabled: boolean,
  ) => {
    const targetProjectId = projectId;
    if (togglingUpstreamsRef.current.has(uname)) return;
    togglingUpstreamsRef.current.add(uname);
    setTogglingUpstreams((prev) => ({ ...prev, [uname]: true }));

    // 乐观更新本地 manifest 与状态映射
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
        appToast.toolMutationSuccess(`已启用 ${displayName}，正在后台获取工具目录…`);
      } else {
        appToast.toolMutationSuccess(
          nextEnabled ? `已启用 ${displayName}` : `已停用 ${displayName}`,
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
        appToast.error('切换服务启停失败', getErrorMessage(err));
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

  // 读取未脱敏详情后打开编辑抽屉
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
        appToast.error('读取服务详情失败', getErrorMessage(err));
      }
    },
    [projectId, mountedRef, activeProjectRef],
  );

  // 读取未脱敏明文与最新 revision 后持久化更新服务图标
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
          ? `已将 ${targetName} 图标更新为「${meta.name}」`
          : `已将 ${targetName} 恢复为默认图标`,
      );
      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        appToast.error('更新服务图标失败', getErrorMessage(err));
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
      appToast.error('重检离线服务失败', getErrorMessage(err));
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
