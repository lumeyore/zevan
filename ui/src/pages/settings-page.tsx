import {
  ArrowSquareOut,
  ArrowsClockwise,
  CheckCircle,
  DownloadSimple,
  FloppyDisk,
  GithubLogo,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { SettingsAppearanceCard } from '@/components/settings-appearance-card';
import {
  buildBackupFileName,
  countBackupBucketEntries,
  countDirtyRuntimeFields,
  formatMegabytes,
  formatReleaseDate,
  renderDiffGroup,
  resolveSettingsAboutMeta,
  validateIntSetting,
  validateListenAddress,
} from '@/components/settings-helpers';
import {
  EMPTY_RUNTIME_ERRORS,
  type RuntimeDraftValues,
  type RuntimeFieldErrors,
  type RuntimeFieldKey,
  SETTINGS_ROW_DESC_CLS,
  SETTINGS_ROW_LABEL_CLS,
  SettingsCard,
  SettingsRuntimeCard,
  SettingsToggleRow,
} from '@/components/settings-runtime-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  type AppConfig,
  type AutostartStatus,
  type BackupMode,
  type BackupPreviewResult,
  exportBackup,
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
import { readPageCache, writePageCache } from '@/lib/page-cache';
import {
  type AppUpdateCheckResult,
  checkAppUpdate,
  downloadAppUpdate,
  getCachedAppUpdateCheck,
  hasAutoCheckedAppUpdate,
  installDownloadedUpdate,
  isTauriDesktop,
  markAutoCheckedAppUpdate,
  openExternalUrl,
  subscribeAppUpdateCheck,
  subscribeUpdateDownloadProgress,
  type UpdateDownloadProgress,
} from '@/lib/tauri';
import { appToast } from '@/lib/toast';
import { formatUpdaterError } from '@/lib/updater-error';
import { cn } from '@/lib/utils';
import { version as PACKAGE_VERSION } from '../../package.json';

type UpdateStage =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'download_error'
  | 'check_error';

export { validateIntSetting, validateListenAddress };

export function SettingsPage({
  refreshTrigger,
  onSaved,
  onDirtyChange,
}: {
  refreshTrigger: number;
  onSaved: () => void;
  onDirtyChange?: (dirtyCount: number) => void;
}) {
  const inTauri = isTauriDesktop();
  const { t, plural } = useI18n();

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

  // Application update check and download state
  const [updateStage, setUpdateStage] = useState<UpdateStage>(() => {
    const cached = getCachedAppUpdateCheck();
    if (!cached) return 'idle';
    return cached.hasUpdate ? 'available' : 'up_to_date';
  });
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(() =>
    getCachedAppUpdateCheck(),
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<UpdateDownloadProgress>({
    downloaded: 0,
    total: null,
    percent: null,
  });
  const [installConfirmOpen, setInstallConfirmOpen] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [listenDraft, setListenDraft] = useState(() => data?.config.listen ?? '');
  const [retentionDaysDraft, setRetentionDaysDraft] = useState(() =>
    data ? String(data.config.callLogRetentionDays) : '',
  );
  const [recordPayloadsDraft, setRecordPayloadsDraft] = useState(
    () => data?.config.recordCallPayloads ?? true,
  );
  const [freezeSessionToolsDraft, setFreezeSessionToolsDraft] = useState(
    () => data?.config.freezeSessionTools ?? false,
  );
  const [onDemandToolDiscoveryDraft, setOnDemandToolDiscoveryDraft] = useState(
    () => data?.config.onDemandToolDiscovery ?? true,
  );
  const [syncingTools, setSyncingTools] = useState(false);
  const cacheProtection = useCacheProtectionState();
  const [runtimeErrors, setRuntimeErrors] = useState<RuntimeFieldErrors>(EMPTY_RUNTIME_ERRORS);

  // Redact secrets checkbox state for export
  const [redactOnExport, setRedactOnExport] = useState(true);
  // Export in-progress flag
  const [exportingBackup, setExportingBackup] = useState(false);
  // Import confirmation dialog open state
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  // Filename pending import
  const [pendingFileName, setPendingFileName] = useState('');
  // Parsed backup bundle pending import
  const [pendingBackup, setPendingBackup] = useState<unknown>(null);
  // Active import merge mode
  const [importMode, setImportMode] = useState<BackupMode>('merge');
  // Active import diff preview result
  const [previewResult, setPreviewResult] = useState<BackupPreviewResult | null>(null);
  // Import preflight loading flag
  const [previewLoading, setPreviewLoading] = useState(false);
  // Import submission pending flag
  const [importingBackup, setImportingBackup] = useState(false);
  // Backup file input element ref
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Component mounted flag ref
  const mountedRef = useRef(true);
  // Monotonic sequence for settings fetch requests
  const settingsSeqRef = useRef(0);
  // Monotonic sequence for import preflight requests
  const previewSeqRef = useRef(0);
  // Timer ref for resetting saved status badge
  const saveResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Ref to latest persisted settings snapshot
  const latestDataRef = useRef<SettingsResponse | null>(data);
  // Ref to current live form draft
  const runtimeDrafts: RuntimeDraftValues = {
    listen: listenDraft,
    retentionDays: retentionDaysDraft,
    recordPayloads: recordPayloadsDraft,
    freezeSessionTools: freezeSessionToolsDraft,
    onDemandToolDiscovery: onDemandToolDiscoveryDraft,
  };
  const runtimeDraftsRef = useRef(runtimeDrafts);
  runtimeDraftsRef.current = runtimeDrafts;
  // Re-entrancy guard during full settings save
  const savingAllRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(saveResetTimerRef.current);
    };
  }, []);

  const resetRuntimeDrafts = useCallback((nextCfg: AppConfig) => {
    setListenDraft(nextCfg.listen);
    setRetentionDaysDraft(String(nextCfg.callLogRetentionDays));
    setRecordPayloadsDraft(nextCfg.recordCallPayloads);
    setFreezeSessionToolsDraft(nextCfg.freezeSessionTools);
    setOnDemandToolDiscoveryDraft(nextCfg.onDemandToolDiscovery ?? true);
    setRuntimeErrors(EMPTY_RUNTIME_ERRORS);
  }, []);

  const loadSettings = useCallback(
    async (options?: { forceResetDrafts?: boolean }) => {
      const seq = ++settingsSeqRef.current;
      try {
        const res = await getSettings();
        if (!mountedRef.current || seq !== settingsSeqRef.current) return;
        const prevCfg = latestDataRef.current?.config;
        const hasDirtyDraft =
          !options?.forceResetDrafts &&
          prevCfg !== undefined &&
          countDirtyRuntimeFields(runtimeDraftsRef.current, prevCfg) > 0;

        latestDataRef.current = res;
        writePageCache('settings:data', res);
        updateCacheProtectionState({
          freezeSessionTools: res.freezeSessionTools,
          frozenPendingSessions: res.frozenPendingSessions,
        });
        setLoadError(null);
        setData(res);
        setCfg(res.config);
        if (!hasDirtyDraft) {
          resetRuntimeDrafts(res.config);
        }
        if (res.autostart) {
          setAutostart(res.autostart);
        }
      } catch (err: unknown) {
        if (!mountedRef.current || seq !== settingsSeqRef.current) return;
        const msg = getErrorMessage(err);
        setLoadError(msg);
        appToast.error(translate('settings.loadFailed'), msg);
      }
    },
    [resetRuntimeDrafts],
  );

  useEffect(() => {
    void refreshTrigger;
    void loadSettings();
  }, [refreshTrigger, loadSettings]);

  // Keep local settings revision synchronized after background language writes to avoid 409 conflicts.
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

  // Subscribe to desktop update check and download progress broadcasts
  useEffect(() => {
    if (!inTauri) return;
    const unsubProgress = subscribeUpdateDownloadProgress((progress) => {
      setDownloadProgress(progress);
    });
    const unsubCheck = subscribeAppUpdateCheck((res) => {
      setUpdateInfo(res);
      setUpdateError(null);
      setUpdateStage((prev) =>
        prev === 'downloading' || prev === 'downloaded'
          ? prev
          : res.hasUpdate
            ? 'available'
            : 'up_to_date',
      );
    });
    return () => {
      unsubProgress();
      unsubCheck();
    };
  }, [inTauri]);

  // Silently check for updates on entering Settings when configured
  const autoCheckConfigured = data ? data.config.autoCheckUpdates : false;
  useEffect(() => {
    if (!inTauri || !data || !autoCheckConfigured || hasAutoCheckedAppUpdate()) return;
    let cancelled = false;
    markAutoCheckedAppUpdate();
    void checkAppUpdate()
      .then((res) => {
        if (cancelled) return;
        setUpdateInfo(res);
        setUpdateError(null);
        setUpdateStage(res.hasUpdate ? 'available' : 'up_to_date');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [inTauri, data, autoCheckConfigured]);

  const dirtyFieldCount = cfg ? countDirtyRuntimeFields(runtimeDrafts, cfg) : 0;

  useEffect(() => {
    onDirtyChange?.(dirtyFieldCount);
  }, [dirtyFieldCount, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(0), [onDirtyChange]);

  if (!data || !cfg) {
    if (loadError) {
      return (
        <div className="mx-auto w-full max-w-[780px] rounded-[10px] border border-border bg-card p-6 text-center space-y-3">
          <p className="text-[0.8125rem] font-medium text-foreground">{t('settings.loadFailed')}</p>
          <p className="text-[0.75rem] text-ink-3">{loadError}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void loadSettings({ forceResetDrafts: true })}
          >
            {t('common.retry')}
          </Button>
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-[780px] space-y-4">
        <div className="h-44 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
        <div className="h-32 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
        <div className="h-52 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
      </div>
    );
  }

  const closeToTrayEnabled = cfg.closeToTray;
  const autoCheckUpdatesEnabled = cfg.autoCheckUpdates;
  const { currentVersion, repositoryUrl } = resolveSettingsAboutMeta(
    data,
    updateInfo,
    PACKAGE_VERSION,
  );

  const persistSettingsUpdate = async (buildConfig: (latest: SettingsResponse) => AppConfig) => {
    const { result, updated } = await enqueueSettingsWrite(
      buildConfig,
      () => latestDataRef.current,
    );
    latestDataRef.current = updated;
    updateCacheProtectionState({
      freezeSessionTools: updated.freezeSessionTools,
      frozenPendingSessions: updated.frozenPendingSessions,
    });
    if (mountedRef.current) {
      setData(updated);
      setCfg(updated.config);
    }
    return result;
  };

  const handleToggleAutoCheckUpdates = async (next: boolean) => {
    if (savingAutoCheck) return;
    // Advance fetch sequence so in-flight stale refreshes cannot overwrite the new toggle state
    settingsSeqRef.current += 1;
    const prev = autoCheckUpdatesEnabled;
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
      if (mountedRef.current) {
        setSavingAutoCheck(false);
      }
    }
  };

  const handleCheckUpdate = async () => {
    if (!inTauri || updateStage === 'checking' || updateStage === 'downloading') return;
    setUpdateStage('checking');
    setUpdateError(null);
    try {
      const res = await checkAppUpdate();
      if (!mountedRef.current) return;
      setUpdateInfo(res);
      setUpdateStage(res.hasUpdate ? 'available' : 'up_to_date');
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setUpdateError(formatUpdaterError(err, t('settings.about.checkFailedTitle')).combined);
      setUpdateStage('check_error');
    }
  };

  const handleDownloadUpdate = async () => {
    if (!inTauri || !updateInfo?.hasUpdate || !updateInfo.canAutoInstall) return;
    if (updateStage === 'downloading') return;
    setUpdateError(null);
    setDownloadProgress({
      downloaded: 0,
      total: updateInfo.downloadSize ?? null,
      percent: 0,
    });
    setUpdateStage('downloading');
    try {
      const downloadedSize = await downloadAppUpdate();
      if (!mountedRef.current) return;
      setDownloadProgress((prev) => ({
        downloaded: downloadedSize || prev.downloaded,
        total: downloadedSize || prev.total,
        percent: 100,
      }));
      setUpdateStage('downloaded');
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setUpdateError(formatUpdaterError(err, t('settings.about.downloadFailedTitle')).combined);
      setUpdateStage('download_error');
    }
  };

  const handleConfirmInstallUpdate = async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    try {
      await installDownloadedUpdate();
      if (!mountedRef.current) return;
      setInstallConfirmOpen(false);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setInstallingUpdate(false);
      setInstallConfirmOpen(false);
      appToast.error(t('settings.about.installFailedTitle'), formatUpdaterError(err).combined);
    }
  };

  const handleOpenExternalLink = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err: unknown) {
      appToast.error(t('settings.about.openLinkFailedTitle'), formatUpdaterError(err).combined);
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
      if (mountedRef.current) {
        setSavingCloseToTray(false);
      }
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
      if (mountedRef.current) {
        setSavingAutostart(false);
      }
    }
  };

  const handleSaveAll = async () => {
    if (savingAllRef.current || saveState === 'loading') return;
    const nextErrors: RuntimeFieldErrors = {
      listen: validateListenAddress(listenDraft),
      retentionDays: validateIntSetting(
        retentionDaysDraft,
        1,
        3650,
        t('settings.runtime.retentionLabel'),
      ),
    };
    if (Object.values(nextErrors).some(Boolean)) {
      setRuntimeErrors(nextErrors);
      return;
    }

    const listenVal = listenDraft.trim();
    const retentionDaysVal = Number(retentionDaysDraft.trim());

    settingsSeqRef.current += 1;
    clearTimeout(saveResetTimerRef.current);
    setRuntimeErrors(EMPTY_RUNTIME_ERRORS);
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
      }));
      if (!mountedRef.current || !res) return;
      setSaveState('success');
      appToast.success(
        res.restartRequired ? t('settings.save.savedRestart') : t('settings.save.saved'),
        res.restartRequired ? t('settings.save.savedRestartDesc') : undefined,
      );
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) {
        onSaved();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSaveState('error');
      appToast.error(t('settings.save.failed'), getErrorMessage(err));
    } finally {
      savingAllRef.current = false;
      if (mountedRef.current) {
        saveResetTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setSaveState('idle');
          }
        }, 1600);
      }
    }
  };

  const handleExportBackup = async () => {
    if (exportingBackup) return;
    setExportingBackup(true);
    try {
      const bundle = await exportBackup(redactOnExport);
      const fileName = buildBackupFileName();
      const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;
      const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      appToast.success(
        t('settings.backup.exportSuccess'),
        redactOnExport
          ? t('settings.backup.exportDescRedacted', { file: fileName })
          : t('settings.backup.exportDescPlain', { file: fileName }),
      );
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
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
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
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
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
      if (!mountedRef.current) return;
      setImportDialogOpen(false);
      setPendingBackup(null);
      const changedServices =
        res.global.added.length +
        res.global.overwritten.length +
        res.projectUpstreams.added.length +
        res.projectUpstreams.overwritten.length;
      const changedProjects = res.projects.added.length + res.projects.overwritten.length;
      appToast.toolMutationSuccess(
        t('settings.backup.importComplete'),
        t('settings.backup.importCompleteDesc', {
          services: changedServices,
          projects: changedProjects,
          dir: res.backupDir,
        }),
      );
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) {
        onSaved();
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('settings.backup.importFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setImportingBackup(false);
      }
    }
  };

  const projectUpstreamTotal = previewResult
    ? countBackupBucketEntries(previewResult.projectUpstreams)
    : 0;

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
      if (mountedRef.current) {
        appToast.error(t('settings.save.syncFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setSyncingTools(false);
      }
    }
  };

  /** Update a runtime text field draft and clear its validation error */
  const handleRuntimeTextChange = (key: RuntimeFieldKey, value: string) => {
    if (key === 'listen') setListenDraft(value);
    else setRetentionDaysDraft(value);
    if (runtimeErrors[key]) {
      setRuntimeErrors((prev) => ({ ...prev, [key]: null }));
    }
  };

  const frozenPendingSessions = cfg.freezeSessionTools ? cacheProtection.frozenPendingSessions : 0;

  return (
    <div className="mx-auto w-full max-w-[780px] space-y-4">
      <SettingsRuntimeCard
        dataDir={data.dataDir}
        drafts={runtimeDrafts}
        errors={runtimeErrors}
        savedFreezeSessionTools={cfg.freezeSessionTools}
        frozenPendingSessions={frozenPendingSessions}
        syncingTools={syncingTools}
        onTextChange={handleRuntimeTextChange}
        onRecordPayloadsChange={setRecordPayloadsDraft}
        onFreezeSessionToolsChange={setFreezeSessionToolsDraft}
        onOnDemandToolDiscoveryChange={setOnDemandToolDiscoveryDraft}
        onSyncTools={() => void handleSyncSessionTools()}
      />

      {/* Desktop persistence & startup card */}
      <SettingsCard
        title={t('settings.desktop.title')}
        right={
          <span className="text-[0.6875rem] text-ink-3">{t('settings.desktop.instantHint')}</span>
        }
      >
        <SettingsToggleRow
          title={t('settings.desktop.closeToTrayTitle')}
          description={t('settings.desktop.closeToTrayDesc')}
          checked={closeToTrayEnabled}
          disabled={savingCloseToTray}
          onCheckedChange={(checked) => void handleToggleCloseToTray(checked)}
        />
        <SettingsToggleRow
          title={t('settings.desktop.autostartTitle')}
          description={
            !autostart.supported && autostart.reason
              ? t('settings.desktop.autostartDescWithReason', { reason: autostart.reason })
              : t('settings.desktop.autostartDesc')
          }
          checked={autostart.enabled}
          disabled={!autostart.supported || savingAutostart}
          onCheckedChange={(checked) => void handleToggleAutostart(checked)}
        />
      </SettingsCard>

      {/* Config backup & migration card */}
      <SettingsCard
        title={t('settings.backup.title')}
        right={<span className="text-[0.6875rem] text-ink-3">{t('settings.backup.badge')}</span>}
      >
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 space-y-1.5">
            <div className={SETTINGS_ROW_LABEL_CLS}>{t('settings.backup.exportTitle')}</div>
            <label
              htmlFor="zevan-backup-redact"
              className="inline-flex cursor-pointer items-center gap-2 select-none text-[0.75rem] text-ink-2 hover:text-foreground"
            >
              <Checkbox
                id="zevan-backup-redact"
                checked={redactOnExport}
                onCheckedChange={(checked) => setRedactOnExport(checked === true)}
                aria-label={t('settings.backup.redactLabel')}
                className="rounded-[6px]"
              />
              <span>{t('settings.backup.redactLabel')}</span>
            </label>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={exportingBackup}
            onClick={() => void handleExportBackup()}
            className="shrink-0"
          >
            <DownloadSimple className="size-3.5" />
            {exportingBackup ? t('settings.backup.exporting') : t('settings.backup.exportBtn')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <div className={SETTINGS_ROW_LABEL_CLS}>{t('settings.backup.importTitle')}</div>
            <div className={SETTINGS_ROW_DESC_CLS}>{t('settings.backup.importDesc')}</div>
          </div>
          <div className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              aria-label={t('settings.backup.selectFileAria')}
              className="hidden"
              onChange={(e) => void handleSelectBackupFile(e)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={previewLoading || importingBackup}
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadSimple className="size-3.5" />
              {previewLoading && !importDialogOpen
                ? t('settings.backup.previewing')
                : t('settings.backup.importBtn')}
            </Button>
          </div>
        </div>
      </SettingsCard>

      {/* Appearance Preferences card (language, theme, font size, font picker) */}
      <SettingsAppearanceCard />

      {/* About & updates card */}
      <SettingsCard
        title={t('settings.about.title')}
        right={
          !inTauri ? (
            <span className="text-[0.6875rem] text-ink-3">{t('settings.about.browserMode')}</span>
          ) : undefined
        }
      >
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-foreground">
                <span>{t('settings.about.currentVersion')}</span>
                <Badge variant="secondary" className="font-mono text-[0.6875rem] tabular-nums">
                  v{currentVersion}
                </Badge>
              </div>
              <div className="mt-0.5 text-[0.71875rem] text-ink-3">
                {!inTauri ? (
                  t('settings.about.browserHint')
                ) : updateStage === 'checking' ? (
                  t('settings.about.checking')
                ) : updateStage === 'up_to_date' ? (
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                    <span>{t('settings.about.upToDate')}</span>
                  </span>
                ) : updateStage === 'available' && updateInfo ? (
                  t('settings.about.newVersionFound', { version: updateInfo.latestVersion })
                ) : updateStage === 'downloading' && updateInfo ? (
                  t('settings.about.downloading', { version: updateInfo.latestVersion })
                ) : updateStage === 'downloaded' && updateInfo ? (
                  t('settings.about.downloadedReady', { version: updateInfo.latestVersion })
                ) : (
                  t('settings.about.inAppHint')
                )}
              </div>
            </div>

            {inTauri ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  updateStage === 'checking' || updateStage === 'downloading' || installingUpdate
                }
                onClick={() => void handleCheckUpdate()}
                className="shrink-0"
              >
                <ArrowsClockwise
                  className={cn('size-3.5', updateStage === 'checking' && 'animate-spin')}
                />
                {updateStage === 'checking'
                  ? t('settings.about.checkingBtn')
                  : t('settings.about.checkUpdateBtn')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleOpenExternalLink(`${repositoryUrl}/releases`)}
                className="shrink-0"
              >
                <ArrowSquareOut className="size-3.5" />
                {t('settings.about.goReleasesBtn')}
              </Button>
            )}
          </div>

          {inTauri && updateStage === 'available' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-border-strong bg-card-subtle p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="info" className="font-mono tabular-nums">
                    v{updateInfo.latestVersion}
                  </Badge>
                  <span className="text-[0.78125rem] font-semibold text-foreground">
                    {t('settings.about.availableLabel')}
                  </span>
                  {formatReleaseDate(updateInfo.pubDate) && (
                    <span className="text-[0.6875rem] tabular-nums text-ink-3">
                      {t('settings.about.publishedAt', {
                        date: formatReleaseDate(updateInfo.pubDate) || '',
                      })}
                    </span>
                  )}
                  {updateInfo.downloadSize && updateInfo.downloadSize > 0 && (
                    <span className="text-[0.6875rem] tabular-nums text-ink-3">
                      · {formatMegabytes(updateInfo.downloadSize)}
                    </span>
                  )}
                </div>
              </div>

              {updateInfo.notes?.trim() && (
                <div className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-[7px] border border-border bg-card px-3 py-2 text-[0.75rem] leading-relaxed text-ink-2">
                  {updateInfo.notes.trim()}
                </div>
              )}

              {!updateInfo.canAutoInstall && (
                <p className="text-[0.71875rem] leading-relaxed text-ink-3">
                  {t('settings.about.unsignedHint')}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {updateInfo.canAutoInstall ? (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => void handleDownloadUpdate()}
                  >
                    <DownloadSimple className="size-3.5" />
                    {t('settings.about.downloadBtn')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                  >
                    <ArrowSquareOut className="size-3.5" />
                    {t('settings.about.downloadFromReleasesBtn')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                >
                  <ArrowSquareOut className="size-3.5" />
                  {t('settings.about.viewReleaseNotesBtn')}
                </Button>
              </div>
            </div>
          )}

          {inTauri && updateStage === 'downloading' && updateInfo && (
            <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle p-3">
              <div className="flex items-center justify-between gap-2 text-[0.75rem]">
                <span className="font-medium text-foreground">
                  {t('settings.about.downloadingPackage', { version: updateInfo.latestVersion })}
                </span>
                <span className="font-mono text-[0.71875rem] tabular-nums text-ink-2">
                  {formatMegabytes(downloadProgress.downloaded)}
                  {downloadProgress.total && downloadProgress.total > 0
                    ? ` / ${formatMegabytes(downloadProgress.total)}`
                    : ''}
                  {downloadProgress.percent != null
                    ? ` (${Math.round(downloadProgress.percent)}%)`
                    : ''}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-[6px] bg-secondary">
                <div
                  className="h-full rounded-[6px] bg-primary transition-[width] duration-150"
                  style={{
                    width: `${Math.min(100, Math.max(4, downloadProgress.percent ?? 8))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {inTauri && updateStage === 'downloaded' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-emerald-500/25 bg-emerald-500/8 p-3">
              <div className="flex items-center gap-2 text-[0.78125rem] font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle weight="fill" className="size-4 shrink-0" />
                <span>
                  {t('settings.about.verifiedReady', { version: updateInfo.latestVersion })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={installingUpdate}
                  onClick={() => setInstallConfirmOpen(true)}
                >
                  <DownloadSimple className="size-3.5" />
                  {installingUpdate
                    ? t('settings.about.preparingInstall')
                    : t('settings.about.installAndRestart')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={installingUpdate}
                  onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                >
                  <ArrowSquareOut className="size-3.5" />
                  {t('settings.about.viewReleaseNotesBtn')}
                </Button>
              </div>
            </div>
          )}

          {inTauri && updateStage === 'download_error' && (
            <div className="space-y-2 rounded-[8px] border border-destructive/30 bg-destructive/8 p-3">
              <div className="flex items-start gap-2 text-[0.75rem] text-destructive">
                <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
                <span>{updateError || t('settings.about.downloadFailedFallback')}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleDownloadUpdate()}
                >
                  <ArrowsClockwise className="size-3.5" />
                  {t('settings.about.redownloadBtn')}
                </Button>
                {updateInfo && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                  >
                    <ArrowSquareOut className="size-3.5" />
                    {t('settings.about.downloadFromReleasesBtn')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {inTauri && updateStage === 'check_error' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-destructive/30 bg-destructive/8 px-3 py-2 text-[0.75rem] text-destructive">
              <div className="flex items-center gap-2 min-w-0">
                <WarningCircle weight="fill" className="size-4 shrink-0" />
                <span className="break-all">
                  {updateError || t('settings.about.checkFailedFallback')}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleCheckUpdate()}
                className="shrink-0"
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
        </div>

        {inTauri && (
          <SettingsToggleRow
            title={t('settings.about.autoCheckTitle')}
            description={t('settings.about.autoCheckDesc')}
            checked={autoCheckUpdatesEnabled}
            disabled={savingAutoCheck}
            onCheckedChange={(checked) => void handleToggleAutoCheckUpdates(checked)}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <span className="text-[0.75rem] text-ink-3">{t('settings.about.openSourceRepo')}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void handleOpenExternalLink(repositoryUrl)}
          >
            <GithubLogo className="size-3.5" />
            {t('settings.about.repoHomeBtn')}
            <ArrowSquareOut className="size-3 text-ink-3" />
          </Button>
        </div>
      </SettingsCard>

      {(dirtyFieldCount > 0 || saveState !== 'idle') && (
        <div className="sticky bottom-2 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-border-strong bg-popover px-4 py-2.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)]">
          <span className="text-[0.78125rem] font-medium tabular-nums text-foreground">
            {dirtyFieldCount > 0
              ? plural(dirtyFieldCount, {
                  one: t('shell.dirtyNav.titleOne'),
                  other: t('shell.dirtyNav.title', { count: dirtyFieldCount }),
                })
              : saveState === 'success'
                ? t('settings.save.barSaved')
                : t('settings.save.barSyncing')}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={dirtyFieldCount === 0 || saveState === 'loading'}
              onClick={() => resetRuntimeDrafts(cfg)}
              className="h-7.5 rounded-[7px] px-3 text-[0.75rem]"
            >
              {t('settings.save.discardBtn')}
            </Button>
            <StatefulButton
              size="sm"
              state={saveState}
              loadingText={t('settings.save.savingBtn')}
              successText={t('settings.save.savedBtn')}
              errorText={t('settings.save.saveErrorBtn')}
              icon={<FloppyDisk weight="fill" className="size-3.5" />}
              onClick={() => void handleSaveAll()}
              className="h-7.5 rounded-[7px] px-3.5 text-[0.75rem]"
            >
              {t('common.save')}
            </StatefulButton>
          </div>
        </div>
      )}

      <Dialog
        open={importDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && importingBackup) return;
          setImportDialogOpen(nextOpen);
        }}
      >
        <DialogContent className="max-w-[32rem]">
          <DialogHeader>
            <DialogTitle>{t('settings.backup.dialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('settings.backup.dialogDescPrefix')}{' '}
              <span className="rounded-[6px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.71875rem] text-foreground">
                {pendingFileName || 'backup.json'}
              </span>
              {t('settings.backup.dialogDescSuffix')}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <div
                role="radiogroup"
                aria-label={t('settings.backup.modeAria')}
                className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
              >
                {(
                  [
                    ['merge', t('settings.backup.modeMerge')],
                    ['overwrite', t('settings.backup.modeOverwrite')],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={importMode === mode}
                    disabled={importingBackup}
                    onClick={() => void handleSwitchImportMode(mode)}
                    className={cn(
                      'rounded-[6px] px-3 py-1.5 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                      importMode === mode
                        ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                        : 'text-ink-2 hover:text-foreground',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="text-[0.71875rem] text-ink-3">
                {importMode === 'merge'
                  ? t('settings.backup.modeMergeDesc')
                  : t('settings.backup.modeOverwriteDesc')}
              </div>
            </div>

            {previewResult && previewResult.redactedFieldCount > 0 && (
              <div className="flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.75rem] leading-relaxed text-amber-800 dark:text-amber-200">
                <WarningCircle
                  weight="fill"
                  className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-300"
                />
                <span>
                  {t('settings.backup.redactedNoticePrefix', {
                    count: previewResult.redactedFieldCount,
                  })}
                  <code className="rounded-[6px] bg-amber-500/15 px-1 py-0.5 font-mono text-[0.6875rem]">
                    &lt;REDACTED&gt;
                  </code>
                  {t('settings.backup.redactedNoticeSuffix')}
                </span>
              </div>
            )}

            {previewResult && (
              <div
                className={cn(
                  'max-h-[16.5rem] space-y-2 overflow-y-auto pr-0.5 pb-3 transition-opacity',
                  previewLoading && 'opacity-55',
                )}
              >
                {renderDiffGroup(t('settings.backup.groupGlobal'), previewResult.global)}
                {renderDiffGroup(t('settings.backup.groupProjects'), previewResult.projects)}
                {projectUpstreamTotal > 0 &&
                  renderDiffGroup(
                    t('settings.backup.groupProjectUpstreams'),
                    previewResult.projectUpstreams,
                  )}
              </div>
            )}
          </div>

          <DialogFooter className="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={importingBackup}
              onClick={() => setImportDialogOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={
                importingBackup ||
                previewLoading ||
                !previewResult ||
                previewResult.mode !== importMode
              }
              onClick={() => void handleConfirmImport()}
            >
              {importingBackup
                ? t('settings.backup.importing')
                : t('settings.backup.confirmImport')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={installConfirmOpen}
        onOpenChange={setInstallConfirmOpen}
        destructive={false}
        title={t('settings.about.installConfirmTitle', {
          version: updateInfo?.latestVersion || '',
        })}
        description={t('settings.about.installConfirmDesc')}
        confirmText={t('settings.about.installAndRestart')}
        busyText={t('settings.about.installStoppingGateway')}
        busy={installingUpdate}
        onConfirm={handleConfirmInstallUpdate}
      />
    </div>
  );
}
