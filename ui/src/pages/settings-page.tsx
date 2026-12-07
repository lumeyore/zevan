import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  ArrowsClockwise,
  CheckCircle,
  DownloadSimple,
  FloppyDisk,
  GithubLogo,
  Minus,
  Plus,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { FontSelector } from '@/components/font-selector';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  buildBackupFileName,
  formatMegabytes,
  formatReleaseDate,
  renderDiffGroup,
  validateIntSetting,
  validateListenAddress,
} from '@/components/settings-helpers';
import {
  type RuntimeDraftValues,
  type RuntimeFieldErrors,
  type RuntimeFieldKey,
  SETTINGS_ROW_DESC_CLS,
  SETTINGS_ROW_LABEL_CLS,
  SettingsCard,
  SettingsRuntimeCard,
  SettingsToggleRow,
} from '@/components/settings-runtime-card';
import { ThemeSegmented } from '@/components/theme-segmented';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Input } from '@/components/ui/input';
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
  updateSettings,
} from '@/lib/api';
import { updateCacheProtectionState, useCacheProtectionState } from '@/lib/cache-protection';
import { getErrorMessage } from '@/lib/format';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { createSerialWriteQueue } from '@/lib/serial-queue';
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
import { DEFAULT_FONT_SIZE, MAX_FONT_SIZE, MIN_FONT_SIZE, useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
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

const DEFAULT_REPOSITORY_URL = 'https://github.com/lumeyore/zevan';

const EMPTY_RUNTIME_ERRORS: RuntimeFieldErrors = {
  listen: null,
  retentionDays: null,
};

/** 统计基础运行表单草稿与已落盘配置的差异项数 */
function countDirtyRuntimeFields(drafts: RuntimeDraftValues, cfg: AppConfig): number {
  return (
    Number(drafts.listen !== cfg.listen) +
    Number(drafts.retentionDays !== String(cfg.callLogRetentionDays)) +
    Number(drafts.recordPayloads !== cfg.recordCallPayloads) +
    Number(drafts.freezeSessionTools !== cfg.freezeSessionTools)
  );
}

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
  const { customFont, setCustomFont, fontSize, setFontSize, resetTypography } = useTheme();
  const inTauri = isTauriDesktop();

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

  // 应用更新检查与下载状态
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
  const [fontSizeDraft, setFontSizeDraft] = useState<string>(String(fontSize));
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
  const [syncingTools, setSyncingTools] = useState(false);
  const cacheProtection = useCacheProtectionState();
  const [runtimeErrors, setRuntimeErrors] = useState<RuntimeFieldErrors>(EMPTY_RUNTIME_ERRORS);

  // 导出脱敏勾选态
  const [redactOnExport, setRedactOnExport] = useState(true);
  // 导出执行中状态
  const [exportingBackup, setExportingBackup] = useState(false);
  // 导入确认弹窗开关
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  // 待导入文件名
  const [pendingFileName, setPendingFileName] = useState('');
  // 待导入配置包对象
  const [pendingBackup, setPendingBackup] = useState<unknown>(null);
  // 当前导入合并模式
  const [importMode, setImportMode] = useState<BackupMode>('merge');
  // 当前差异预览结果
  const [previewResult, setPreviewResult] = useState<BackupPreviewResult | null>(null);
  // 导入预检加载态
  const [previewLoading, setPreviewLoading] = useState(false);
  // 导入提交中状态
  const [importingBackup, setImportingBackup] = useState(false);
  // 备份文件输入框引用
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // 组件挂载态标记
  const mountedRef = useRef(true);
  // 设置拉取请求递增序号
  const settingsSeqRef = useRef(0);
  // 预检请求递增序号
  const previewSeqRef = useRef(0);
  // 保存状态重置定时器引用
  const saveResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 最新已落盘设置快照引用
  const latestDataRef = useRef<SettingsResponse | null>(data);
  // 表单草稿实时引用
  const runtimeDrafts: RuntimeDraftValues = {
    listen: listenDraft,
    retentionDays: retentionDaysDraft,
    recordPayloads: recordPayloadsDraft,
    freezeSessionTools: freezeSessionToolsDraft,
  };
  const runtimeDraftsRef = useRef(runtimeDrafts);
  runtimeDraftsRef.current = runtimeDrafts;
  // 全量保存提交中防重入标记
  const savingAllRef = useRef(false);

  const enqueueSettingsWrite = useMemo(
    () => createSerialWriteQueue(() => latestDataRef.current),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(saveResetTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setFontSizeDraft(String(fontSize));
  }, [fontSize]);

  const resetRuntimeDrafts = useCallback((nextCfg: AppConfig) => {
    setListenDraft(nextCfg.listen);
    setRetentionDaysDraft(String(nextCfg.callLogRetentionDays));
    setRecordPayloadsDraft(nextCfg.recordCallPayloads);
    setFreezeSessionToolsDraft(nextCfg.freezeSessionTools);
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
        appToast.error('加载设置失败', msg);
      }
    },
    [resetRuntimeDrafts],
  );

  useEffect(() => {
    void refreshTrigger;
    void loadSettings();
  }, [refreshTrigger, loadSettings]);

  // 订阅桌面端更新检查与下载进度推送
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

  // 进入设置页按配置静默检查更新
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

  const dirtyFieldCount = useMemo(
    () =>
      cfg
        ? countDirtyRuntimeFields(
            {
              listen: listenDraft,
              retentionDays: retentionDaysDraft,
              recordPayloads: recordPayloadsDraft,
              freezeSessionTools: freezeSessionToolsDraft,
            },
            cfg,
          )
        : 0,
    [cfg, listenDraft, retentionDaysDraft, recordPayloadsDraft, freezeSessionToolsDraft],
  );

  useEffect(() => {
    onDirtyChange?.(dirtyFieldCount);
  }, [dirtyFieldCount, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(0), [onDirtyChange]);

  if (!data || !cfg) {
    if (loadError) {
      return (
        <div className="mx-auto w-full max-w-[780px] rounded-[10px] border border-border bg-card p-6 text-center space-y-3">
          <p className="text-[0.8125rem] font-medium text-foreground">加载设置失败</p>
          <p className="text-[0.75rem] text-ink-3">{loadError}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void loadSettings({ forceResetDrafts: true })}
          >
            重试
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
  const currentVersion = (data.version || updateInfo?.currentVersion || PACKAGE_VERSION).replace(
    /^v/i,
    '',
  );
  const repositoryUrl = (data.repositoryUrl || DEFAULT_REPOSITORY_URL).replace(/\/+$/, '');

  const persistSettingsUpdate = (buildConfig: (latest: SettingsResponse) => AppConfig) =>
    enqueueSettingsWrite(async (latest) => {
      const nextCfg = buildConfig(latest);
      const res = await updateSettings({ revision: latest.revision, config: nextCfg });
      const updated: SettingsResponse = {
        ...latest,
        revision: res.revision,
        freezeSessionTools: nextCfg.freezeSessionTools,
        frozenPendingSessions: nextCfg.freezeSessionTools ? latest.frozenPendingSessions : 0,
        config: nextCfg,
      };
      latestDataRef.current = updated;
      writePageCache('settings:data', updated);
      updateCacheProtectionState({
        freezeSessionTools: updated.freezeSessionTools,
        frozenPendingSessions: updated.frozenPendingSessions,
      });
      if (mountedRef.current) {
        setData(updated);
        setCfg(nextCfg);
      }
      return res;
    });

  const handleToggleAutoCheckUpdates = async (next: boolean) => {
    if (savingAutoCheck) return;
    // 推进请求序号防止在途旧刷新响应覆写新开关状态
    settingsSeqRef.current += 1;
    const prev = autoCheckUpdatesEnabled;
    setSavingAutoCheck(true);
    setCfg((cur) => (cur ? { ...cur, autoCheckUpdates: next } : cur));
    try {
      await persistSettingsUpdate((latest) => ({ ...latest.config, autoCheckUpdates: next }));
      if (!mountedRef.current) return;
      appToast.success(next ? '已开启启动时自动检查更新' : '已关闭启动时自动检查更新');
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCfg((cur) => (cur ? { ...cur, autoCheckUpdates: prev } : cur));
      appToast.error('更新自动检查设置失败', getErrorMessage(err));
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
      setUpdateError(getErrorMessage(err, '检查更新失败'));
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
      setUpdateError(getErrorMessage(err, '下载更新包失败'));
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
      appToast.error('安装更新失败', getErrorMessage(err));
    }
  };

  const handleOpenExternalLink = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err: unknown) {
      appToast.error('打开外部链接失败', getErrorMessage(err));
    }
  };

  const handleToggleCloseToTray = async (next: boolean) => {
    if (savingCloseToTray) return;
    settingsSeqRef.current += 1;
    const prev = cfg.closeToTray;
    setSavingCloseToTray(true);
    setCfg((cur) => (cur ? { ...cur, closeToTray: next } : cur));
    try {
      // 基于已落盘配置仅更新 closeToTray，不提交草稿项
      await persistSettingsUpdate((latest) => ({ ...latest.config, closeToTray: next }));
      if (!mountedRef.current) return;
      appToast.success(
        next ? '已开启关闭窗口最小化到系统托盘' : '已关闭最小化到系统托盘',
        next ? '点击窗口关闭按钮将保持后台运行' : '点击窗口关闭按钮将直接退出 Zevan',
      );
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCfg((cur) => (cur ? { ...cur, closeToTray: prev } : cur));
      appToast.error('切换最小化到托盘失败', getErrorMessage(err));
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
        res.enabled ? '已开启开机自动启动' : '已关闭开机自动启动',
        res.enabled ? '登录系统后将静默启动并驻留系统托盘' : undefined,
      );
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setAutostart(prev);
      appToast.error('设置开机自动启动失败', getErrorMessage(err));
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
      retentionDays: validateIntSetting(retentionDaysDraft, 1, 3650, '日志保留'),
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
      }));
      if (!mountedRef.current || !res) return;
      setSaveState('success');
      appToast.success(
        res.restartRequired ? '配置已保存（需重启生效）' : '网关设置已保存',
        res.restartRequired ? '监听地址已变更，请重启 Zevan' : undefined,
      );
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) {
        onSaved();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSaveState('error');
      appToast.error('保存配置失败', getErrorMessage(err));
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

  const commitFontSizeDraft = (raw: string) => {
    const num = Number(raw);
    if (Number.isFinite(num) && raw.trim() !== '') {
      const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(num)));
      setFontSize(clamped);
      setFontSizeDraft(String(clamped));
    } else {
      setFontSizeDraft(String(fontSize));
    }
  };

  const isCustomTypography = customFont.trim() !== '' || fontSize !== DEFAULT_FONT_SIZE;

  /** 导出并下载配置包 */
  const handleExportBackup = async () => {
    if (exportingBackup) return;
    setExportingBackup(true);
    try {
      // 请求后端导出数据
      const bundle = await exportBackup(redactOnExport);
      const fileName = buildBackupFileName();
      const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;
      // 触发浏览器文件下载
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
        '已导出配置包',
        redactOnExport
          ? `${fileName}（敏感字段已脱敏）`
          : `${fileName}（包含明文凭据，请妥善保管）`,
      );
    } catch (err: unknown) {
      appToast.error('导出配置包失败', getErrorMessage(err));
    } finally {
      setExportingBackup(false);
    }
  };

  /** 选择并预检备份文件 */
  const handleSelectBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    // 读取并解析文件内容
    let parsed: unknown = null;
    try {
      const rawText = await file.text();
      parsed = JSON.parse(rawText);
    } catch {
      appToast.error('解析配置包失败', '请选择合法的 UTF-8 JSON 配置文件');
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      appToast.error('解析配置包失败', '配置包根节点必须为 JSON 对象');
      return;
    }

    // 拉取默认合并预览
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
        appToast.error('配置包预检未通过', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  /** 切换模式刷新预览 */
  const handleSwitchImportMode = async (nextMode: BackupMode) => {
    if (nextMode === importMode || !pendingBackup || importingBackup) return;
    const prevMode = importMode;
    setImportMode(nextMode);
    // 刷新对应模式预览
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
        appToast.error('刷新差异预览失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  /** 确认执行配置导入 */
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
      // 提交导入并刷新状态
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
        '配置包导入完成',
        `更新 ${changedServices} 个服务、${changedProjects} 个项目（原配置已备份至 ${res.backupDir}）`,
      );
      await loadSettings({ forceResetDrafts: true });
      if (mountedRef.current) {
        onSaved();
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('导入配置包失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setImportingBackup(false);
      }
    }
  };

  // 计算项目专属服务数
  const projectUpstreamTotal = previewResult
    ? previewResult.projectUpstreams.added.length +
      previewResult.projectUpstreams.overwritten.length +
      previewResult.projectUpstreams.skipped.length
    : 0;

  /** 手动推送当前冻结中的在线会话工具更新 */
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
      appToast.success(`已同步 ${res.synced} 个进行中的对话`);
      onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('同步工具列表失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setSyncingTools(false);
      }
    }
  };

  /** 更新基础运行文本字段草稿并清除对应校验错误 */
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
        onSyncTools={() => void handleSyncSessionTools()}
      />

      {/* 桌面常驻与启动卡片，切换即时生效 */}
      <SettingsCard
        title="桌面常驻与启动"
        right={<span className="text-[0.6875rem] text-ink-3">即时生效</span>}
      >
        <SettingsToggleRow
          title="关闭窗口时最小化到系统托盘"
          description="关窗保留后台网关，可从托盘退出"
          checked={closeToTrayEnabled}
          disabled={savingCloseToTray}
          onCheckedChange={(checked) => void handleToggleCloseToTray(checked)}
        />
        <SettingsToggleRow
          title="开机自动启动（静默驻留托盘）"
          description={`登录后后台静默启动${!autostart.supported && autostart.reason ? `（${autostart.reason}）` : ''}`}
          checked={autostart.enabled}
          disabled={!autostart.supported || savingAutostart}
          onCheckedChange={(checked) => void handleToggleAutostart(checked)}
        />
      </SettingsCard>

      {/* 卡片 3.5：配置备份与迁移 */}
      <SettingsCard
        title="配置备份与迁移"
        right={<span className="text-[0.6875rem] text-ink-3">安全迁移</span>}
      >
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 space-y-1.5">
            <div className={SETTINGS_ROW_LABEL_CLS}>导出服务与项目配置（不含令牌密钥）</div>
            <label
              htmlFor="zevan-backup-redact"
              className="inline-flex cursor-pointer items-center gap-2 select-none text-[0.75rem] text-ink-2 hover:text-foreground"
            >
              <Checkbox
                id="zevan-backup-redact"
                checked={redactOnExport}
                onCheckedChange={(checked) => setRedactOnExport(checked === true)}
                aria-label="脱敏敏感字段（环境变量、请求头与 URL 凭据）"
                className="rounded-[6px]"
              />
              <span>脱敏敏感字段（环境变量、请求头与 URL 凭据）</span>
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
            {exportingBackup ? '导出中…' : '导出配置包'}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <div className={SETTINGS_ROW_LABEL_CLS}>配置导入</div>
            <div className={SETTINGS_ROW_DESC_CLS}>导入服务与项目配置，不清空现有项</div>
          </div>
          <div className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              aria-label="选择配置备份 JSON 文件"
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
              {previewLoading && !importDialogOpen ? '预检中…' : '导入配置包'}
            </Button>
          </div>
        </div>
      </SettingsCard>

      {/* 卡片 4：外观偏好 */}
      <SettingsCard
        title="外观偏好"
        right={
          isCustomTypography ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                resetTypography();
                appToast.info('已恢复默认外观');
              }}
            >
              <ArrowCounterClockwise className="size-3.5" />
              恢复默认
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
          <div className={SETTINGS_ROW_LABEL_CLS}>主题</div>
          <ThemeSegmented className="w-[14rem]" />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
          <div className="flex items-baseline gap-2">
            <span className={SETTINGS_ROW_LABEL_CLS}>字号</span>
            <span className="text-[0.71875rem] tabular-nums text-ink-3">
              {MIN_FONT_SIZE}–{MAX_FONT_SIZE}px
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="减小字号"
              disabled={fontSize <= MIN_FONT_SIZE}
              onClick={() => setFontSize(fontSize - 1)}
            >
              <Minus className="size-3.5" weight="bold" />
            </Button>
            <Input
              type="number"
              min={MIN_FONT_SIZE}
              max={MAX_FONT_SIZE}
              value={fontSizeDraft}
              onChange={(e) => {
                const val = e.target.value;
                setFontSizeDraft(val);
                const n = Number(val);
                if (Number.isFinite(n) && n >= MIN_FONT_SIZE && n <= MAX_FONT_SIZE) {
                  setFontSize(n);
                }
              }}
              onBlur={() => commitFontSizeDraft(fontSizeDraft)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitFontSizeDraft(fontSizeDraft);
              }}
              aria-label="字号像素值"
              className="w-16 text-center tabular-nums"
            />
            <span className="w-5 text-[0.75rem] text-ink-2">px</span>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="增大字号"
              disabled={fontSize >= MAX_FONT_SIZE}
              onClick={() => setFontSize(fontSize + 1)}
            >
              <Plus className="size-3.5" weight="bold" />
            </Button>
          </div>
        </div>

        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className={SETTINGS_ROW_LABEL_CLS}>字体</div>
            {customFont.trim() && (
              <Button variant="ghost" size="xs" onClick={() => setCustomFont('')}>
                恢复默认
              </Button>
            )}
          </div>

          <FontSelector value={customFont} onChange={setCustomFont} />
        </div>
      </SettingsCard>

      {/* 卡片 5：关于与版本更新 */}
      <SettingsCard
        title="关于与版本更新"
        right={
          !inTauri ? <span className="text-[0.6875rem] text-ink-3">浏览器模式</span> : undefined
        }
      >
        {/* 当前版本与检查更新操作行 */}
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-foreground">
                <span>当前版本</span>
                <Badge variant="secondary" className="font-mono text-[0.6875rem] tabular-nums">
                  v{currentVersion}
                </Badge>
              </div>
              <div className="mt-0.5 text-[0.71875rem] text-ink-3">
                {!inTauri ? (
                  '浏览器模式，桌面端请从 Releases 下载'
                ) : updateStage === 'checking' ? (
                  '正在检查新版本…'
                ) : updateStage === 'up_to_date' ? (
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                    <span>已是最新版本</span>
                  </span>
                ) : updateStage === 'available' && updateInfo ? (
                  `发现新版本 v${updateInfo.latestVersion}`
                ) : updateStage === 'downloading' && updateInfo ? (
                  `正在下载 v${updateInfo.latestVersion}…`
                ) : updateStage === 'downloaded' && updateInfo ? (
                  `v${updateInfo.latestVersion} 已就绪，可安装重启`
                ) : (
                  '支持应用内检查与升级'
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
                {updateStage === 'checking' ? '检查中…' : '检查更新'}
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
                前往 GitHub Releases
              </Button>
            )}
          </div>

          {/* 状态：发现新版本 */}
          {inTauri && updateStage === 'available' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-border-strong bg-card-subtle p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="info" className="font-mono tabular-nums">
                    v{updateInfo.latestVersion}
                  </Badge>
                  <span className="text-[0.78125rem] font-semibold text-foreground">
                    发现可用新版本
                  </span>
                  {formatReleaseDate(updateInfo.pubDate) && (
                    <span className="text-[0.6875rem] tabular-nums text-ink-3">
                      发布于 {formatReleaseDate(updateInfo.pubDate)}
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
                  当前构建未注入签名公钥，请前往 Releases 页面下载对应安装包手动覆盖升级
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
                    下载更新包
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                  >
                    <ArrowSquareOut className="size-3.5" />
                    前往 Releases 下载
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                >
                  <ArrowSquareOut className="size-3.5" />
                  查看完整日志
                </Button>
              </div>
            </div>
          )}

          {/* 状态 3：下载中 */}
          {inTauri && updateStage === 'downloading' && updateInfo && (
            <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle p-3">
              <div className="flex items-center justify-between gap-2 text-[0.75rem]">
                <span className="font-medium text-foreground">
                  正在下载 v{updateInfo.latestVersion} 更新包…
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

          {/* 状态 4：下载完成 */}
          {inTauri && updateStage === 'downloaded' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-emerald-500/25 bg-emerald-500/8 p-3">
              <div className="flex items-center gap-2 text-[0.78125rem] font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle weight="fill" className="size-4 shrink-0" />
                <span>v{updateInfo.latestVersion} 更新包已下载并完成签名校验</span>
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
                  {installingUpdate ? '正在准备安装…' : '安装并重启'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={installingUpdate}
                  onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                >
                  <ArrowSquareOut className="size-3.5" />
                  查看完整日志
                </Button>
              </div>
            </div>
          )}

          {/* 状态 5：下载失败 */}
          {inTauri && updateStage === 'download_error' && (
            <div className="space-y-2 rounded-[8px] border border-destructive/30 bg-destructive/8 p-3">
              <div className="flex items-start gap-2 text-[0.75rem] text-destructive">
                <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
                <span>{updateError || '下载更新包失败，请检查网络连接后重试'}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleDownloadUpdate()}
                >
                  <ArrowsClockwise className="size-3.5" />
                  重新下载
                </Button>
                {updateInfo && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleOpenExternalLink(updateInfo.releaseUrl)}
                  >
                    <ArrowSquareOut className="size-3.5" />
                    前往 Releases 下载
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* 手动检查失败提示 */}
          {inTauri && updateStage === 'check_error' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-destructive/30 bg-destructive/8 px-3 py-2 text-[0.75rem] text-destructive">
              <div className="flex items-center gap-2 min-w-0">
                <WarningCircle weight="fill" className="size-4 shrink-0" />
                <span className="break-all">{updateError || '检查更新失败'}</span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleCheckUpdate()}
                className="shrink-0"
              >
                重试
              </Button>
            </div>
          )}
        </div>

        {/* 桌面端自动检查更新开关 */}
        {inTauri && (
          <SettingsToggleRow
            title="启动时自动检查更新"
            description="启动时静默检查新版本"
            checked={autoCheckUpdatesEnabled}
            disabled={savingAutoCheck}
            onCheckedChange={(checked) => void handleToggleAutoCheckUpdates(checked)}
          />
        )}

        {/* 开源仓库入口 */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <span className="text-[0.75rem] text-ink-3">开源仓库</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void handleOpenExternalLink(repositoryUrl)}
          >
            <GithubLogo className="size-3.5" />
            仓库主页
            <ArrowSquareOut className="size-3 text-ink-3" />
          </Button>
        </div>
      </SettingsCard>

      {/* 脏态或保存反馈期间显示的吸底保存条 */}
      {(dirtyFieldCount > 0 || saveState !== 'idle') && (
        <div className="sticky bottom-2 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-border-strong bg-popover px-4 py-2.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)]">
          <span className="text-[0.78125rem] font-medium tabular-nums text-foreground">
            {dirtyFieldCount > 0
              ? `基础运行有 ${dirtyFieldCount} 项未保存修改`
              : saveState === 'success'
                ? '基础运行设置已保存'
                : '正在同步基础运行设置'}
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
              放弃
            </Button>
            <StatefulButton
              size="sm"
              state={saveState}
              loadingText="保存中"
              successText="已保存"
              errorText="保存失败"
              icon={<FloppyDisk weight="fill" className="size-3.5" />}
              onClick={() => void handleSaveAll()}
              className="h-7.5 rounded-[7px] px-3.5 text-[0.75rem]"
            >
              保存
            </StatefulButton>
          </div>
        </div>
      )}

      {/* 配置包导入二次确认弹窗 */}
      <Dialog
        open={importDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && importingBackup) return;
          setImportDialogOpen(nextOpen);
        }}
      >
        <DialogContent className="max-w-[32rem]">
          <DialogHeader>
            <DialogTitle>确认导入配置包</DialogTitle>
            <DialogDescription>
              已解析备份文件{' '}
              <span className="rounded-[6px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.71875rem] text-foreground">
                {pendingFileName || 'backup.json'}
              </span>
              ，导入前将自动快照备份本机现有配置。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {/* 导入模式分段切换 */}
            <div className="space-y-1.5">
              <div
                role="radiogroup"
                aria-label="导入合并模式"
                className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
              >
                {(
                  [
                    ['merge', '增量合并（默认）'],
                    ['overwrite', '覆盖同名项'],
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
                  ? '仅导入本机不存在的项，保留已有同名配置。'
                  : '覆盖同名项，不删除本机其他配置。'}
              </div>
            </div>

            {/* 脱敏占位符温和提示 */}
            {previewResult && previewResult.redactedFieldCount > 0 && (
              <div className="flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.75rem] leading-relaxed text-amber-800 dark:text-amber-200">
                <WarningCircle
                  weight="fill"
                  className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-300"
                />
                <span>
                  包含 {previewResult.redactedFieldCount} 处脱敏占位符（
                  <code className="rounded-[6px] bg-amber-500/15 px-1 py-0.5 font-mono text-[0.6875rem]">
                    &lt;REDACTED&gt;
                  </code>
                  ），导入后请到对应服务补填密钥
                </span>
              </div>
            )}

            {/* 差异预览明细区 */}
            {previewResult && (
              <div
                className={cn(
                  'max-h-[16.5rem] space-y-2 overflow-y-auto pr-0.5 pb-3 transition-opacity',
                  previewLoading && 'opacity-55',
                )}
              >
                {renderDiffGroup('全局服务', previewResult.global)}
                {renderDiffGroup('项目配置', previewResult.projects)}
                {projectUpstreamTotal > 0 &&
                  renderDiffGroup('项目专属服务', previewResult.projectUpstreams)}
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
              取消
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
              {importingBackup ? '导入中…' : '确认导入'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 安装更新并重启二次确认弹窗 */}
      <ConfirmDialog
        open={installConfirmOpen}
        onOpenChange={setInstallConfirmOpen}
        destructive={false}
        title={`安装 Zevan v${updateInfo?.latestVersion || ''} 并重启`}
        description="安装前将安全停止本机 MCP 网关与全部托管子进程，覆盖更新完成后自动重新启动桌面端。"
        confirmText="安装并重启"
        busyText="正在停止网关…"
        busy={installingUpdate}
        onConfirm={handleConfirmInstallUpdate}
      />
    </div>
  );
}
