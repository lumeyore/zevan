import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ButtonState } from '@/components/motion/button/stateful';
import { SettingsBackupSection } from '@/components/settings/settings-backup-section';
import { SettingsCliSection } from '@/components/settings/settings-cli-section';
import {
  EMPTY_GATEWAY_ERRORS,
  type GatewayDraftValues,
  type GatewayFieldErrors,
  type GatewayTextFieldKey,
  SettingsGatewaySection,
} from '@/components/settings/settings-gateway-section';
import { SettingsGeneralSection } from '@/components/settings/settings-general-section';
import { SettingsNav, type SettingsSectionId } from '@/components/settings/settings-nav';
import { SettingsSkillsSection } from '@/components/settings/settings-skills-section';
import {
  countDirtyRuntimeFields,
  exportAndDownloadBackup,
  formatBackupExportDesc,
  resolveSettingsAboutMeta,
  summarizeBackupImportCounts,
  validateIntSetting,
  validateListenAddress,
} from '@/components/settings-helpers';
import { Button } from '@/components/ui/button';
import {
  type AppConfig,
  type AutostartStatus,
  type BackupMode,
  type BackupPreviewResult,
  getSettings,
  importBackup,
  previewBackup,
  type SettingsResponse,
  syncSessionTools,
  updateAutostart,
} from '@/lib/api';
import { updateCacheProtectionState, useCacheProtectionState } from '@/lib/cache-protection';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import {
  enqueueSettingsWrite,
  mergeSyncedLanguageSettings,
  subscribeLanguageSettingsSynced,
} from '@/lib/locale-sync';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { exportBackupWithSkills } from '@/lib/skills-api';
import { isTauriDesktop } from '@/lib/tauri';
import { appToast } from '@/lib/toast';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';
import { useSettingsUpdater } from '@/pages/settings/use-settings-updater';
import { version as PACKAGE_VERSION } from '../../package.json';

export { validateIntSetting, validateListenAddress };

const DEFAULT_ON_DEMAND_THRESHOLD = 8;

function SettingsTabPanel({
  id,
  active,
  children,
}: {
  id: SettingsSectionId;
  active: SettingsSectionId;
  children: React.ReactNode;
}) {
  const isActive = active === id;
  return (
    <div
      id={`settings-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${id}`}
      hidden={!isActive}
      className={isActive ? 'block zv-tab-enter' : 'hidden'}
    >
      {children}
    </div>
  );
}

function countDirtyGatewayFields(drafts: GatewayDraftValues, cfg: AppConfig): number {
  const baseDirty = countDirtyRuntimeFields(drafts, cfg);
  const thresholdDirty = Number(
    drafts.onDemandThreshold !== String(cfg.onDemandToolThreshold ?? DEFAULT_ON_DEMAND_THRESHOLD),
  );
  return baseDirty + thresholdDirty;
}

export function SettingsPage({
  refreshTrigger,
  onSaved,
  onDirtyChange,
  initialSection = 'general',
}: {
  refreshTrigger: number;
  onSaved: () => void;
  onDirtyChange?: (dirtyCount: number) => void;
  initialSection?: SettingsSectionId;
}) {
  const inTauri = isTauriDesktop();
  const { t, plural } = useI18n();
  const v3t = useSettingsV3Text();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);

  // Sync active tab when deep-link target section changes
  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection]);
  const [data, setData] = useState<SettingsResponse | null>(
    () => readPageCache<SettingsResponse>('settings:data') ?? null,
  );
  const [cfg, setCfg] = useState<AppConfig | null>(() => data?.config ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [autostart, setAutostart] = useState<AutostartStatus>(
    () => data?.autostart ?? { supported: false, enabled: false },
  );
  const [savingCloseToTray, setSavingCloseToTray] = useState(false);
  const [savingAutostart, setSavingAutostart] = useState(false);
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);
  const [saveState, setSaveState] = useState<ButtonState>('idle');

  const updater = useSettingsUpdater(inTauri, Boolean(data?.config.autoCheckUpdates));

  const [listenDraft, setListenDraft] = useState(() => data?.config.listen ?? '');
  const [retentionDaysDraft, setRetentionDaysDraft] = useState(() =>
    data ? String(data.config.callLogRetentionDays) : '',
  );
  const [onDemandThresholdDraft, setOnDemandThresholdDraft] = useState(() =>
    data ? String(data.config.onDemandToolThreshold ?? DEFAULT_ON_DEMAND_THRESHOLD) : '8',
  );
  const [recordPayloadsDraft, setRecordPayloadsDraft] = useState(
    () => data?.config.recordCallPayloads ?? true,
  );
  const [freezeSessionToolsDraft, setFreezeSessionToolsDraft] = useState(
    () => data?.config.freezeSessionTools ?? false,
  );
  const [onDemandToolDiscoveryDraft, setOnDemandToolDiscoveryDraft] = useState(
    () => data?.config.onDemandToolDiscovery ?? false,
  );
  const [syncingTools, setSyncingTools] = useState(false);
  const cacheProtection = useCacheProtectionState();
  const [gatewayErrors, setGatewayErrors] = useState<GatewayFieldErrors>(EMPTY_GATEWAY_ERRORS);

  const [redactOnExport, setRedactOnExport] = useState(true);
  const [includeSkillsOnExport, setIncludeSkillsOnExport] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [pendingFileName, setPendingFileName] = useState('');
  const [pendingBackup, setPendingBackup] = useState<unknown>(null);
  const [importMode, setImportMode] = useState<BackupMode>('merge');
  const [previewResult, setPreviewResult] = useState<BackupPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [importingBackup, setImportingBackup] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const settingsSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const saveResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestDataRef = useRef<SettingsResponse | null>(data);
  const savingAllRef = useRef(false);

  const gatewayDrafts: GatewayDraftValues = {
    listen: listenDraft,
    retentionDays: retentionDaysDraft,
    onDemandThreshold: onDemandThresholdDraft,
    recordPayloads: recordPayloadsDraft,
    freezeSessionTools: freezeSessionToolsDraft,
    onDemandToolDiscovery: onDemandToolDiscoveryDraft,
  };
  const gatewayDraftsRef = useRef(gatewayDrafts);
  gatewayDraftsRef.current = gatewayDrafts;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(saveResetTimerRef.current);
    };
  }, []);

  const resetGatewayDrafts = useCallback((nextCfg: AppConfig) => {
    setListenDraft(nextCfg.listen);
    setRetentionDaysDraft(String(nextCfg.callLogRetentionDays));
    setOnDemandThresholdDraft(String(nextCfg.onDemandToolThreshold ?? DEFAULT_ON_DEMAND_THRESHOLD));
    setRecordPayloadsDraft(nextCfg.recordCallPayloads);
    setFreezeSessionToolsDraft(nextCfg.freezeSessionTools);
    setOnDemandToolDiscoveryDraft(nextCfg.onDemandToolDiscovery ?? false);
    setGatewayErrors(EMPTY_GATEWAY_ERRORS);
  }, []);

  const loadSettings = useCallback(
    async (options?: { forceResetDrafts?: boolean; preserveDrafts?: boolean }) => {
      const seq = ++settingsSeqRef.current;
      try {
        const res = await getSettings();
        if (!mountedRef.current || seq !== settingsSeqRef.current) return;
        const prevCfg = latestDataRef.current?.config;
        const hasDirtyDraft =
          !options?.forceResetDrafts &&
          (options?.preserveDrafts ||
            (prevCfg !== undefined &&
              countDirtyGatewayFields(gatewayDraftsRef.current, prevCfg) > 0));

        latestDataRef.current = res;
        writePageCache('settings:data', res);
        updateCacheProtectionState(res);
        setLoadError(null);
        setData(res);
        setCfg(res.config);
        if (!hasDirtyDraft) resetGatewayDrafts(res.config);
        if (res.autostart) setAutostart(res.autostart);
      } catch (err: unknown) {
        if (!mountedRef.current || seq !== settingsSeqRef.current) return;
        const msg = getErrorMessage(err);
        setLoadError(msg);
        appToast.error(translate('settings.loadFailed'), msg);
      }
    },
    [resetGatewayDrafts],
  );

  useEffect(() => {
    void refreshTrigger;
    void loadSettings();
  }, [refreshTrigger, loadSettings]);

  useEffect(
    () =>
      subscribeLanguageSettingsSynced((updated) => {
        if (!mountedRef.current) return;
        const merged = mergeSyncedLanguageSettings(latestDataRef.current, updated);
        latestDataRef.current = merged;
        setData(merged);
        setCfg((cur) => (cur ? { ...cur, language: updated.config.language } : merged.config));
      }),
    [],
  );

  const dirtyFieldCount = cfg ? countDirtyGatewayFields(gatewayDrafts, cfg) : 0;

  useEffect(() => {
    onDirtyChange?.(dirtyFieldCount);
  }, [dirtyFieldCount, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(0), [onDirtyChange]);

  if (!data || !cfg) {
    if (loadError) {
      return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden">
          <div className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)]">
            <div className="mx-auto w-full max-w-[780px] px-5 pt-4 pb-8">
              <div className="zv-panel space-y-3 rounded-[10px] p-6 text-center">
                <p className="text-[0.8125rem] font-medium text-foreground">
                  {t('settings.loadFailed')}
                </p>
                <p className="text-[0.75rem] text-ink-3">{loadError}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void loadSettings({ forceResetDrafts: true })}
                >
                  {t('common.retry')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <div className="zv-header-bar flex h-[38px] shrink-0 items-center justify-center px-5">
          <div className="h-4 w-[360px] max-w-full animate-pulse rounded-[5px] bg-card-subtle" />
        </div>
        <div className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)]">
          <div className="mx-auto w-full max-w-[780px] space-y-5 px-5 pt-4 pb-8">
            <div className="zv-panel h-44 animate-pulse rounded-[10px]" />
            <div className="zv-panel h-32 animate-pulse rounded-[10px]" />
          </div>
        </div>
      </div>
    );
  }

  const { currentVersion, repositoryUrl } = resolveSettingsAboutMeta(
    data,
    updater.updateInfo,
    PACKAGE_VERSION,
  );

  const persistSettingsUpdate = async (buildConfig: (latest: SettingsResponse) => AppConfig) => {
    const { result, updated } = await enqueueSettingsWrite(
      buildConfig,
      () => latestDataRef.current,
    );
    latestDataRef.current = updated;
    writePageCache('settings:data', updated);
    updateCacheProtectionState(updated);
    if (mountedRef.current) {
      setData(updated);
      setCfg(updated.config);
    }
    return result;
  };

  const handleToggleAutoCheckUpdates = async (next: boolean) => {
    if (savingAutoCheck) return;
    settingsSeqRef.current += 1;
    const prev = cfg.autoCheckUpdates;
    setSavingAutoCheck(true);
    setCfg((cur) => (cur ? { ...cur, autoCheckUpdates: next } : cur));
    try {
      await persistSettingsUpdate((latest) => ({ ...latest.config, autoCheckUpdates: next }));
      if (!mountedRef.current) return;
      appToast.success(
        next
          ? t('settings.about.autoCheckEnabledToast')
          : t('settings.about.autoCheckDisabledToast'),
      );
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCfg((cur) => (cur ? { ...cur, autoCheckUpdates: prev } : cur));
      appToast.error(t('settings.about.autoCheckFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setSavingAutoCheck(false);
    }
  };

  const handleToggleCloseToTray = async (next: boolean) => {
    if (savingCloseToTray) return;
    settingsSeqRef.current += 1;
    const prev = cfg.closeToTray;
    setSavingCloseToTray(true);
    setCfg((cur) => (cur ? { ...cur, closeToTray: next } : cur));
    try {
      await persistSettingsUpdate((latest) => ({ ...latest.config, closeToTray: next }));
      if (!mountedRef.current) return;
      appToast.success(
        next
          ? t('settings.desktop.closeToTrayEnabledToast')
          : t('settings.desktop.closeToTrayDisabledToast'),
        next
          ? t('settings.desktop.closeToTrayEnabledDesc')
          : t('settings.desktop.closeToTrayDisabledDesc'),
      );
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCfg((cur) => (cur ? { ...cur, closeToTray: prev } : cur));
      appToast.error(t('settings.desktop.closeToTrayFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setSavingCloseToTray(false);
    }
  };

  const handleToggleAutostart = async (next: boolean) => {
    if (savingAutostart || !autostart.supported) return;
    settingsSeqRef.current += 1;
    const prev = autostart;
    setSavingAutostart(true);
    setAutostart({ ...autostart, enabled: next });
    try {
      const res = await updateAutostart(next);
      if (!mountedRef.current) return;
      const nextAutostart: AutostartStatus = {
        supported: res.supported,
        enabled: res.enabled,
        reason: res.reason,
      };
      setAutostart(nextAutostart);
      if (latestDataRef.current) {
        const updated = { ...latestDataRef.current, autostart: nextAutostart };
        latestDataRef.current = updated;
        writePageCache('settings:data', updated);
      }
      appToast.success(
        res.enabled
          ? t('settings.desktop.autostartEnabledToast')
          : t('settings.desktop.autostartDisabledToast'),
        res.enabled ? t('settings.desktop.autostartEnabledDesc') : undefined,
      );
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setAutostart(prev);
      appToast.error(t('settings.desktop.autostartFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setSavingAutostart(false);
    }
  };

  const handleSaveGateway = async () => {
    if (savingAllRef.current || saveState === 'loading') return;
    const nextErrors: GatewayFieldErrors = {
      listen: validateListenAddress(listenDraft),
      retentionDays: validateIntSetting(
        retentionDaysDraft,
        1,
        3650,
        t('settings.runtime.retentionLabel'),
      ),
      onDemandThreshold: validateIntSetting(
        onDemandThresholdDraft,
        1,
        200,
        v3t('gateway.thresholdLabel'),
      ),
    };
    if (Object.values(nextErrors).some(Boolean)) {
      setGatewayErrors(nextErrors);
      return;
    }

    const listenVal = listenDraft.trim();
    const retentionDaysVal = Number(retentionDaysDraft.trim());
    const onDemandThresholdVal = Number(onDemandThresholdDraft.trim());

    settingsSeqRef.current += 1;
    clearTimeout(saveResetTimerRef.current);
    setGatewayErrors(EMPTY_GATEWAY_ERRORS);
    savingAllRef.current = true;
    setSaveState('loading');
    try {
      const res = await persistSettingsUpdate((latest) => ({
        ...latest.config,
        listen: listenVal,
        callLogRetentionDays: retentionDaysVal,
        recordCallPayloads: recordPayloadsDraft,
        freezeSessionTools: freezeSessionToolsDraft,
        onDemandToolDiscovery: onDemandToolDiscoveryDraft,
        onDemandToolThreshold: onDemandThresholdVal,
      }));
      if (!mountedRef.current || !res) return;
      setSaveState('success');
      appToast.success(
        res.restartRequired ? t('settings.save.savedRestart') : t('settings.save.saved'),
        res.restartRequired ? t('settings.save.savedRestartDesc') : undefined,
      );
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSaveState('error');
      appToast.error(t('settings.save.failed'), getErrorMessage(err));
    } finally {
      savingAllRef.current = false;
      if (mountedRef.current) {
        saveResetTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setSaveState('idle');
        }, 1600);
      }
    }
  };

  const handleExportBackup = async () => {
    if (exportingBackup) return;
    setExportingBackup(true);
    try {
      const desc = await exportAndDownloadBackup({
        redact: redactOnExport,
        includeSkills: includeSkillsOnExport,
        exporter: exportBackupWithSkills,
        buildDesc: (file, skillsCount) =>
          formatBackupExportDesc({
            plainDesc: t('settings.backup.exportDescPlain', { file }),
            redactedDesc: t('settings.backup.exportDescRedacted', { file }),
            redact: redactOnExport,
            skillsCount,
            skillsSuffix: t('settings.backup.exportDescSkillsSuffix', { count: skillsCount }),
          }),
      });
      appToast.success(t('settings.backup.exportSuccess'), desc);
    } catch (err: unknown) {
      appToast.error(t('settings.backup.exportFailed'), getErrorMessage(err));
    } finally {
      setExportingBackup(false);
    }
  };

  const handleSelectBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    let parsed: unknown = null;
    try {
      const rawText = await file.text();
      parsed = JSON.parse(rawText);
    } catch {
      appToast.error(t('settings.backup.parseFailed'), t('settings.backup.invalidJsonDesc'));
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      appToast.error(t('settings.backup.parseFailed'), t('settings.backup.rootMustBeObject'));
      return;
    }

    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    try {
      const preview = await previewBackup(parsed, 'merge');
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPendingFileName(file.name);
      setPendingBackup(parsed);
      setImportMode('merge');
      setPreviewResult(preview);
      setImportDialogOpen(true);
    } catch (err: unknown) {
      if (mountedRef.current && seq === previewSeqRef.current) {
        appToast.error(t('settings.backup.previewFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) setPreviewLoading(false);
    }
  };

  const handleSwitchImportMode = async (nextMode: BackupMode) => {
    if (nextMode === importMode || !pendingBackup || importingBackup) return;
    const prevMode = importMode;
    setImportMode(nextMode);
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    try {
      const preview = await previewBackup(pendingBackup, nextMode);
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreviewResult(preview);
    } catch (err: unknown) {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setImportMode(prevMode);
        setPreviewResult((cur) => (cur?.mode === prevMode ? cur : null));
        appToast.error(t('settings.backup.refreshPreviewFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) setPreviewLoading(false);
    }
  };

  const handleConfirmImport = async () => {
    if (
      !pendingBackup ||
      importingBackup ||
      previewLoading ||
      !previewResult ||
      previewResult.mode !== importMode
    ) {
      return;
    }
    settingsSeqRef.current += 1;
    setImportingBackup(true);
    try {
      const res = await importBackup(pendingBackup, importMode);
      clearPageCache('skills:');
      if (!mountedRef.current) return;
      setImportDialogOpen(false);
      setPendingBackup(null);
      const counts = summarizeBackupImportCounts(res);
      const importDesc =
        counts.skills > 0
          ? t('settings.backup.importCompleteDescWithSkills', {
              services: counts.services,
              projects: counts.projects,
              skills: counts.skills,
              dir: res.backupDir,
            })
          : t('settings.backup.importCompleteDesc', {
              services: counts.services,
              projects: counts.projects,
              dir: res.backupDir,
            });
      appToast.toolMutationSuccess(t('settings.backup.importComplete'), importDesc);
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('settings.backup.importFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) setImportingBackup(false);
    }
  };

  const handleSyncSessionTools = async () => {
    if (syncingTools) return;
    setSyncingTools(true);
    try {
      const res = await syncSessionTools();
      if (!mountedRef.current) return;
      updateCacheProtectionState({ frozenPendingSessions: 0 });
      if (latestDataRef.current) {
        const updated = { ...latestDataRef.current, frozenPendingSessions: 0 };
        latestDataRef.current = updated;
        writePageCache('settings:data', updated);
        setData(updated);
      }
      appToast.success(
        plural(res.synced, {
          one: t('settings.save.syncSuccessOne'),
          other: t('settings.save.syncSuccess', { count: res.synced }),
        }),
      );
      onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) appToast.error(t('settings.save.syncFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setSyncingTools(false);
    }
  };

  const handleGatewayTextChange = (key: GatewayTextFieldKey, value: string) => {
    if (key === 'listen') setListenDraft(value);
    else if (key === 'retentionDays') setRetentionDaysDraft(value);
    else setOnDemandThresholdDraft(value);
    if (gatewayErrors[key]) {
      setGatewayErrors((prev) => ({ ...prev, [key]: null }));
    }
  };

  const frozenPendingSessions = cfg.freezeSessionTools ? cacheProtection.frozenPendingSessions : 0;

  return (
    <div data-settings-layout="top-tabs" className="flex h-full min-h-0 flex-col overflow-hidden">
      <header
        data-settings-pinned-bar="true"
        className="zv-header-bar relative flex h-[44px] shrink-0 items-stretch justify-center border-b px-5"
      >
        <SettingsNav
          activeSection={activeSection}
          gatewayDirtyCount={dirtyFieldCount}
          onSelect={setActiveSection}
        />

        {dirtyFieldCount > 0 && activeSection !== 'gateway' ? (
          <button
            type="button"
            data-settings-dirty-pill="true"
            onClick={() => setActiveSection('gateway')}
            className="absolute top-1/2 right-5 inline-flex shrink-0 -translate-y-1/2 cursor-pointer items-center gap-1.5 rounded-[6px] border border-amber-500/30 bg-amber-500/8 px-2 py-1 text-[0.71875rem] font-medium tabular-nums text-amber-700 transition-colors hover:bg-amber-500/14 dark:text-amber-300"
          >
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            <span>{v3t('gateway.saveBarDirty', { count: dirtyFieldCount })}</span>
          </button>
        ) : null}
      </header>

      <div
        data-settings-scrollport="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)]"
      >
        <div data-settings-content="true" className="mx-auto w-full max-w-[780px] px-5 pt-4 pb-8">
          <SettingsTabPanel id="general" active={activeSection}>
            <SettingsGeneralSection
              inTauri={inTauri}
              closeToTrayEnabled={cfg.closeToTray}
              savingCloseToTray={savingCloseToTray}
              autostart={autostart}
              savingAutostart={savingAutostart}
              autoCheckUpdatesEnabled={cfg.autoCheckUpdates}
              savingAutoCheck={savingAutoCheck}
              currentVersion={currentVersion}
              repositoryUrl={repositoryUrl}
              updateStage={updater.updateStage}
              updateInfo={updater.updateInfo}
              updateError={updater.updateError}
              downloadProgress={updater.downloadProgress}
              installConfirmOpen={updater.installConfirmOpen}
              installingUpdate={updater.installingUpdate}
              onToggleCloseToTray={(checked) => void handleToggleCloseToTray(checked)}
              onToggleAutostart={(checked) => void handleToggleAutostart(checked)}
              onToggleAutoCheckUpdates={(checked) => void handleToggleAutoCheckUpdates(checked)}
              onCheckUpdate={() => void updater.handleCheckUpdate()}
              onDownloadUpdate={() => void updater.handleDownloadUpdate()}
              onOpenInstallConfirm={updater.setInstallConfirmOpen}
              onConfirmInstallUpdate={() => void updater.handleConfirmInstallUpdate()}
              onOpenExternalLink={(url) => void updater.handleOpenExternalLink(url)}
            />
          </SettingsTabPanel>

          <SettingsTabPanel id="gateway" active={activeSection}>
            <SettingsGatewaySection
              drafts={gatewayDrafts}
              errors={gatewayErrors}
              dirtyFieldCount={dirtyFieldCount}
              saveState={saveState}
              savedFreezeSessionTools={cfg.freezeSessionTools}
              frozenPendingSessions={frozenPendingSessions}
              syncingTools={syncingTools}
              globalPinnedCount={cfg.pinnedTools?.length ?? 0}
              onTextChange={handleGatewayTextChange}
              onRecordPayloadsChange={setRecordPayloadsDraft}
              onFreezeSessionToolsChange={setFreezeSessionToolsDraft}
              onOnDemandToolDiscoveryChange={setOnDemandToolDiscoveryDraft}
              onSyncTools={() => void handleSyncSessionTools()}
              onGlobalPinsSaved={() => {
                latestDataRef.current = null;
                void loadSettings({ preserveDrafts: true });
                onSaved();
              }}
              onReset={() => resetGatewayDrafts(cfg)}
              onSave={() => void handleSaveGateway()}
            />
          </SettingsTabPanel>

          <SettingsTabPanel id="skills" active={activeSection}>
            <SettingsSkillsSection
              skills={cfg.skills}
              dataDir={data.dataDir}
              active={activeSection === 'skills'}
              refreshTrigger={refreshTrigger}
              onPersistSkills={async (nextSkills) => {
                settingsSeqRef.current += 1;
                await persistSettingsUpdate((latest) => ({ ...latest.config, skills: nextSkills }));
              }}
              onSaved={onSaved}
            />
          </SettingsTabPanel>

          <SettingsTabPanel id="cli" active={activeSection}>
            <SettingsCliSection
              refreshTrigger={refreshTrigger}
              active={activeSection === 'cli'}
              onSaved={onSaved}
            />
          </SettingsTabPanel>

          <SettingsTabPanel id="backup" active={activeSection}>
            <SettingsBackupSection
              dataDir={data.dataDir}
              refreshTrigger={refreshTrigger}
              active={activeSection === 'backup'}
              redactOnExport={redactOnExport}
              includeSkillsOnExport={includeSkillsOnExport}
              exportingBackup={exportingBackup}
              importDialogOpen={importDialogOpen}
              pendingFileName={pendingFileName}
              importMode={importMode}
              previewResult={previewResult}
              previewLoading={previewLoading}
              importingBackup={importingBackup}
              fileInputRef={fileInputRef}
              onRedactOnExportChange={setRedactOnExport}
              onIncludeSkillsOnExportChange={setIncludeSkillsOnExport}
              onExportBackup={() => void handleExportBackup()}
              onSelectBackupFile={(e) => void handleSelectBackupFile(e)}
              onImportDialogOpenChange={setImportDialogOpen}
              onSwitchImportMode={(mode) => void handleSwitchImportMode(mode)}
              onConfirmImport={() => void handleConfirmImport()}
              onRemoteRestored={() => {
                void loadSettings({ forceResetDrafts: true });
                onSaved();
              }}
              onLogsCleared={onSaved}
            />
          </SettingsTabPanel>
        </div>
      </div>
    </div>
  );
}
