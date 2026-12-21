import { type MutableRefObject, useCallback, useState } from 'react';
import { resolveUpstreamIconMeta } from '@/components/upstream-icon';
import type { LatestUpstreamMeta } from '@/components/use-upstream-tool-autosave';
import {
  cleanOrphanedOverrides,
  deleteUpstream,
  fetchUpstreamDetail,
  type ProjectScope,
  restartUpstream,
  type ServiceOverridesListResponse,
  sleepUpstream,
  startUpstream,
  testUpstreamConnection,
  type UpstreamDef,
  updateUpstream,
} from '@/lib/api';
import { formatConnectionError, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { buildCheckedMapFromDetail } from '@/lib/tool-trim';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { UpstreamDetailV3 } from './mcp-v3-api';

interface UseMcpServerActionsOptions {
  selectedDetail: UpstreamDetailV3 | null;
  serviceOverrides: ServiceOverridesListResponse | null;
  latestMetaByKeyRef: MutableRefObject<Map<string, LatestUpstreamMeta>>;
  flushTools: () => Promise<void>;
  refreshAfterMutation: (scope?: string, name?: string) => Promise<void>;
  closeDetail: () => void;
}

/** Encapsulates MCP service lifecycle, scope, client visibility, icon, and delete mutations */
export function useMcpServerActions({
  selectedDetail,
  serviceOverrides,
  latestMetaByKeyRef,
  flushTools,
  refreshAfterMutation,
  closeDetail,
}: UseMcpServerActionsOptions) {
  const { locale, t, plural } = useI18n();
  const text = useMcpV3Text(locale);

  const [busyNames, setBusyNames] = useState<Set<string>>(() => new Set());
  const [lifecycleBusy, setLifecycleBusy] = useState<'start' | 'sleep' | 'restart' | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [savingIcon, setSavingIcon] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cleaningOrphaned, setCleaningOrphaned] = useState(false);

  const setServiceBusy = useCallback((name: string, busy: boolean) => {
    setBusyNames((prev) => {
      const next = new Set(prev);
      if (busy) next.add(name);
      else next.delete(name);
      return next;
    });
  }, []);

  const updateDefinitionForService = async (
    scope: string,
    name: string,
    mutate: (def: UpstreamDef) => UpstreamDef,
  ): Promise<boolean> => {
    const key = `${scope}/${name}`;
    await flushTools();
    let baseDetail =
      selectedDetail && `${selectedDetail.scope}/${selectedDetail.name}` === key
        ? selectedDetail
        : null;
    if (!baseDetail) {
      baseDetail = (await fetchUpstreamDetail(scope, name)) as UpstreamDetailV3;
    }
    const latestMeta = latestMetaByKeyRef.current.get(key);
    const effectiveRevision = latestMeta?.revision ?? baseDetail.revision;
    const effectiveDef = latestMeta?.definition ?? baseDetail.definition;
    const nextDefinition = mutate(effectiveDef);
    const res = await updateUpstream(scope, name, {
      revision: effectiveRevision,
      definition: nextDefinition,
    });
    const nextRevision = res?.revision || effectiveRevision;
    latestMetaByKeyRef.current.set(key, {
      revision: nextRevision,
      definition: nextDefinition,
      serverCheckedMap: latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(baseDetail),
    });
    await refreshAfterMutation(scope, name);
    return true;
  };

  const handleSleepOrWake = async (svc: {
    scope: string;
    name: string;
    status: string;
    health?: string;
    enabled?: boolean;
  }) => {
    const isRunning = resolveUpstreamHealth(svc) === 'running';
    setServiceBusy(svc.name, true);
    setLifecycleBusy(isRunning ? 'sleep' : 'start');
    try {
      await flushTools();
      if (isRunning) {
        await sleepUpstream(svc.scope, svc.name);
        appToast.success(t('upstreams.page.sleptService', { name: svc.name }));
      } else {
        await startUpstream(svc.scope, svc.name);
        appToast.success(t('upstreams.page.startedService', { name: svc.name }));
      }
      await refreshAfterMutation(svc.scope, svc.name);
    } catch (err: unknown) {
      appToast.error(
        t(isRunning ? 'upstreams.page.sleepFailed' : 'upstreams.page.startFailed'),
        getErrorMessage(err),
      );
    } finally {
      setServiceBusy(svc.name, false);
      setLifecycleBusy(null);
    }
  };

  const handleReconnect = async (svc: {
    scope: string;
    name: string;
    transport?: string;
    managed?: boolean;
  }) => {
    setServiceBusy(svc.name, true);
    setReconnecting(true);
    try {
      await flushTools();
      const isManaged = svc.managed || svc.transport === 'stdio';
      if (isManaged) {
        await restartUpstream(svc.scope, svc.name);
        appToast.success(fmtMcpText(text.toasts.reconnectOk, { name: svc.name }));
      } else {
        const res = await testUpstreamConnection({ scope: svc.scope, name: svc.name });
        if (res.ok) {
          appToast.success(fmtMcpText(text.toasts.reconnectOk, { name: svc.name }));
        } else {
          appToast.error(
            fmtMcpText(text.toasts.reconnectFailed, { name: svc.name }),
            formatConnectionError(res.error).summary,
          );
        }
      }
      await refreshAfterMutation(svc.scope, svc.name);
    } catch (err: unknown) {
      appToast.error(
        fmtMcpText(text.toasts.reconnectFailed, { name: svc.name }),
        getErrorMessage(err),
      );
    } finally {
      setServiceBusy(svc.name, false);
      setReconnecting(false);
    }
  };

  const handleSaveScopeForService = async (
    svc: { scope: string; name: string },
    nextScope: ProjectScope,
  ): Promise<boolean> => {
    setServiceBusy(svc.name, true);
    try {
      await updateDefinitionForService(svc.scope, svc.name, (base) => ({
        ...base,
        projectScope: nextScope,
      }));
      const toastKey =
        nextScope.mode === 'all'
          ? 'upstreams.projectScope.savedGlobal'
          : nextScope.mode === 'unassigned'
            ? 'upstreams.projectScope.savedUnbound'
            : 'upstreams.projectScope.savedProjects';
      appToast.toolMutationSuccess(t(toastKey, { name: svc.name }));
      return true;
    } catch (err: unknown) {
      appToast.error(t('upstreamsForm.actions.saveFailedToast'), getErrorMessage(err));
      return false;
    } finally {
      setServiceBusy(svc.name, false);
    }
  };

  const handleSaveClientsForService = async (
    svc: { scope: string; name: string },
    nextAgents: { only: string[] },
  ): Promise<boolean> => {
    setServiceBusy(svc.name, true);
    try {
      await updateDefinitionForService(svc.scope, svc.name, (base) => ({
        ...base,
        agents: nextAgents,
      }));
      appToast.toolMutationSuccess(t('upstreams.visibility.updatedToast'));
      return true;
    } catch (err: unknown) {
      appToast.error(t('upstreams.visibility.updateFailedToast'), getErrorMessage(err));
      return false;
    } finally {
      setServiceBusy(svc.name, false);
    }
  };

  const handleToggleEnableForService = async (
    svc: { scope: string; name: string; enabled?: boolean },
    nextEnabled?: boolean,
  ) => {
    const targetEnabled = nextEnabled ?? svc.enabled === false;
    setServiceBusy(svc.name, true);
    setTogglingEnabled(true);
    try {
      await updateDefinitionForService(svc.scope, svc.name, (base) => ({
        ...base,
        enabled: targetEnabled,
      }));
      appToast.toolMutationSuccess(
        t(targetEnabled ? 'upstreams.page.enabledToast' : 'upstreams.page.disabledToast'),
      );
    } catch (err: unknown) {
      appToast.error(t('upstreams.page.toggleFailed'), getErrorMessage(err));
    } finally {
      setServiceBusy(svc.name, false);
      setTogglingEnabled(false);
    }
  };

  const handleSaveIcon = async (nextIcon: string | undefined) => {
    if (!selectedDetail || savingIcon) return;
    setSavingIcon(true);
    try {
      await updateDefinitionForService(selectedDetail.scope, selectedDetail.name, (base) => {
        const next: UpstreamDef = { ...base, icon: nextIcon };
        if (!nextIcon) delete next.icon;
        return next;
      });
      const meta = resolveUpstreamIconMeta(nextIcon);
      appToast.success(
        nextIcon
          ? t('upstreams.page.iconUpdated', { name: selectedDetail.name, icon: meta.name })
          : t('upstreams.page.iconReset', { name: selectedDetail.name }),
      );
    } catch (err: unknown) {
      appToast.error(t('upstreams.page.iconUpdateFailed'), getErrorMessage(err));
    } finally {
      setSavingIcon(false);
    }
  };

  const handleDeleteSelected = async () => {
    if (!selectedDetail || deleting) return;
    const { scope, name, revision } = selectedDetail;
    setDeleting(true);
    try {
      await flushTools();
      await deleteUpstream(scope, name, revision);
      appToast.success(fmtMcpText(text.detail.deletedToast, { name }));
      closeDetail();
      await refreshAfterMutation();
    } catch (err: unknown) {
      appToast.error(text.detail.deleteFailed, getErrorMessage(err));
    } finally {
      setDeleting(false);
    }
  };

  const handleCleanOrphanedOverrides = async () => {
    if (!selectedDetail || cleaningOrphaned) return;
    setCleaningOrphaned(true);
    try {
      const res = await cleanOrphanedOverrides(
        selectedDetail.scope,
        selectedDetail.name,
        serviceOverrides?.revision,
      );
      appToast.success(
        plural(
          res.removed,
          {
            one: t('upstreams.page.cleanedOrphanedOne'),
            other: t('upstreams.page.cleanedOrphanedOther'),
          },
          { count: res.removed },
        ),
      );
      await refreshAfterMutation(selectedDetail.scope, selectedDetail.name);
    } catch (err: unknown) {
      appToast.error(t('upstreams.page.cleanOrphanedFailed'), getErrorMessage(err));
    } finally {
      setCleaningOrphaned(false);
    }
  };

  return {
    busyNames,
    lifecycleBusy,
    reconnecting,
    togglingEnabled,
    savingIcon,
    deleting,
    cleaningOrphaned,
    handleSleepOrWake,
    handleReconnect,
    handleSaveScopeForService,
    handleSaveClientsForService,
    handleToggleEnableForService,
    handleSaveIcon,
    handleDeleteSelected,
    handleCleanOrphanedOverrides,
  };
}
