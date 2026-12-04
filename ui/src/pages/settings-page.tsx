import {
  ArrowCounterClockwise,
  ArrowRight,
  ArrowSquareOut,
  ArrowsClockwise,
  CheckCircle,
  DownloadSimple,
  FloppyDisk,
  GithubLogo,
  Key,
  Minus,
  Plus,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { FontSelector } from '@/components/font-selector';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { ThemeSegmented } from '@/components/theme-segmented';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label } from '@/components/ui/input';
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
  apiRequest,
  type BackupDiffBucket,
  type BackupMode,
  type BackupPreviewResult,
  exportBackup,
  importBackup,
  previewBackup,
  type SettingsResponse,
  updateAutostart,
} from '@/lib/api';
import { preloadAvailableSystemFonts } from '@/lib/fonts';
import { getErrorMessage } from '@/lib/format';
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

/** 格式化字节大小为 MB 文本 */
function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 提取发行日期的年月日片段 */
function formatReleaseDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : trimmed;
}

type RuntimeFieldKey = 'listen' | 'idleStop' | 'sessionIdle' | 'toolNameBudget' | 'retentionDays';

type RuntimeFieldErrors = Record<RuntimeFieldKey, string | null>;

const EMPTY_RUNTIME_ERRORS: RuntimeFieldErrors = {
  listen: null,
  idleStop: null,
  sessionIdle: null,
  toolNameBudget: null,
  retentionDays: null,
};

/** 校验本机回环监听地址与端口范围 */
export function validateListenAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写监听地址（如 127.0.0.1:18765）';
  }
  const match = /^127\.0\.0\.1:(\d+)$/.exec(trimmed);
  if (!match) {
    return '须为 127.0.0.1 回环地址加端口（如 127.0.0.1:18765）';
  }
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return '监听端口须为 1 到 65535 之间的整数';
  }
  return null;
}

/** 校验基础运行整数参数范围 */
export function validateIntSetting(
  raw: string,
  min: number,
  max: number | null,
  label: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return `请填写${label}`;
  }
  if (!/^\d+$/.test(trimmed)) {
    return `${label}须为整数`;
  }
  const num = Number(trimmed);
  if (max !== null && (num < min || num > max)) {
    return `${label}须在 ${min} 到 ${max} 之间`;
  }
  if (num < min) {
    return `${label}须不小于 ${min}`;
  }
  return null;
}

/** 生成备份导出文件名 */
function buildBackupFileName(): string {
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `zevan-backup-${yyyy}${mm}${dd}.json`;
}

/** 渲染单组差异明细 */
function renderDiffGroup(title: string, bucket: BackupDiffBucket) {
  // 判断当前组是否为空
  const total = bucket.added.length + bucket.overwritten.length + bucket.skipped.length;
  return (
    <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[0.75rem] font-semibold text-foreground">{title}</span>
        <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] tabular-nums">
          <span className="rounded-[6px] bg-emerald-500/12 px-1.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
            新增 {bucket.added.length}
          </span>
          <span className="rounded-[6px] bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
            覆盖 {bucket.overwritten.length}
          </span>
          <span className="rounded-[6px] bg-secondary px-1.5 py-0.5 font-medium text-ink-2">
            跳过 {bucket.skipped.length}
          </span>
        </div>
      </div>

      {total === 0 ? (
        <div className="text-[0.71875rem] text-ink-3">备份包未包含此类项</div>
      ) : (
        <div className="space-y-1.5 text-[0.71875rem]">
          {bucket.added.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">新增：</span>
              {bucket.added.map((item) => (
                <span
                  key={`add-${item}`}
                  className="rounded-[6px] border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-emerald-700 dark:text-emerald-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.overwritten.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">覆盖：</span>
              {bucket.overwritten.map((item) => (
                <span
                  key={`over-${item}`}
                  className="rounded-[6px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-amber-700 dark:text-amber-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.skipped.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">跳过：</span>
              {bucket.skipped.map((item) => (
                <span
                  key={`skip-${item}`}
                  className="rounded-[6px] border border-border bg-card px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-2"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SettingsPage({
  refreshTrigger,
  onSaved,
  onNavigateTokens,
}: {
  refreshTrigger: number;
  onSaved: () => void;
  onNavigateTokens?: () => void;
}) {
  const { customFont, setCustomFont, fontSize, setFontSize, resetTypography } = useTheme();
  const inTauri = isTauriDesktop();

  const [data, setData] = useState<SettingsResponse | null>(null);
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [autostart, setAutostart] = useState<AutostartStatus>({
    supported: false,
    enabled: false,
  });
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
  const [listenDraft, setListenDraft] = useState('');
  const [idleStopDraft, setIdleStopDraft] = useState('');
  const [sessionIdleDraft, setSessionIdleDraft] = useState('');
  const [toolNameBudgetDraft, setToolNameBudgetDraft] = useState('');
  const [retentionDaysDraft, setRetentionDaysDraft] = useState('');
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
  const latestDataRef = useRef<SettingsResponse | null>(null);
  // 表单草稿实时引用
  const runtimeDraftsRef = useRef({
    listen: '',
    idleStop: '',
    sessionIdle: '',
    toolNameBudget: '',
    retentionDays: '',
  });
  runtimeDraftsRef.current = {
    listen: listenDraft,
    idleStop: idleStopDraft,
    sessionIdle: sessionIdleDraft,
    toolNameBudget: toolNameBudgetDraft,
    retentionDays: retentionDaysDraft,
  };
  // 全量保存提交中防重入标记
  const savingAllRef = useRef(false);

  const enqueueSettingsWrite = useMemo(
    () => createSerialWriteQueue(() => latestDataRef.current),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    preloadAvailableSystemFonts();
    return () => {
      mountedRef.current = false;
      clearTimeout(saveResetTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setFontSizeDraft(String(fontSize));
  }, [fontSize]);

  const loadSettings = useCallback(async (options?: { forceResetDrafts?: boolean }) => {
    const seq = ++settingsSeqRef.current;
    try {
      const res = await apiRequest<SettingsResponse>('/settings');
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      const prevCfg = latestDataRef.current?.config;
      const hasDirtyDraft =
        !options?.forceResetDrafts &&
        prevCfg !== undefined &&
        (runtimeDraftsRef.current.listen !== prevCfg.listen ||
          runtimeDraftsRef.current.idleStop !== String(prevCfg.idleStopMinutes) ||
          runtimeDraftsRef.current.sessionIdle !== String(prevCfg.sessionIdleMinutes) ||
          runtimeDraftsRef.current.toolNameBudget !== String(prevCfg.toolNameBudget) ||
          runtimeDraftsRef.current.retentionDays !== String(prevCfg.callLogRetentionDays));

      latestDataRef.current = res;
      setLoadError(null);
      setData(res);
      setCfg(res.config);
      if (!hasDirtyDraft) {
        setListenDraft(res.config.listen);
        setIdleStopDraft(String(res.config.idleStopMinutes));
        setSessionIdleDraft(String(res.config.sessionIdleMinutes));
        setToolNameBudgetDraft(String(res.config.toolNameBudget));
        setRetentionDaysDraft(String(res.config.callLogRetentionDays));
        setRuntimeErrors(EMPTY_RUNTIME_ERRORS);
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
  }, []);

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

  const handleToggleAutoCheckUpdates = async (next: boolean) => {
    if (savingAutoCheck) return;
    // 推进请求序号防止在途旧刷新响应覆写新开关状态
    settingsSeqRef.current += 1;
    const prev = autoCheckUpdatesEnabled;
    setSavingAutoCheck(true);
    setCfg((cur) => (cur ? { ...cur, autoCheckUpdates: next } : cur));
    try {
      await enqueueSettingsWrite(async (latest) => {
        const nextSavedCfg: AppConfig = {
          ...latest.config,
          autoCheckUpdates: next,
        };
        const res = await apiRequest<{ ok: boolean; revision: string; restartRequired: boolean }>(
          '/settings',
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: latest.revision,
              config: nextSavedCfg,
            }),
          },
        );
        const updated: SettingsResponse = {
          ...latest,
          revision: res.revision,
          config: nextSavedCfg,
        };
        latestDataRef.current = updated;
        if (!mountedRef.current) return;
        setData(updated);
        setCfg(nextSavedCfg);
      });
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
      await enqueueSettingsWrite(async (latest) => {
        const nextSavedCfg: AppConfig = {
          ...latest.config,
          closeToTray: next,
        };
        const res = await apiRequest<{ ok: boolean; revision: string; restartRequired: boolean }>(
          '/settings',
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: latest.revision,
              config: nextSavedCfg,
            }),
          },
        );
        const updated: SettingsResponse = {
          ...latest,
          revision: res.revision,
          config: nextSavedCfg,
        };
        latestDataRef.current = updated;
        if (!mountedRef.current) return;
        setData(updated);
        setCfg(nextSavedCfg);
      });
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
      setAutostart({
        supported: res.supported,
        enabled: res.enabled,
        reason: res.reason,
      });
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
      idleStop: validateIntSetting(idleStopDraft, 1, 1440, '实例空闲回收'),
      sessionIdle: validateIntSetting(sessionIdleDraft, 1, 1440, '会话超时'),
      toolNameBudget: validateIntSetting(toolNameBudgetDraft, 16, 64, '工具名长度上限'),
      retentionDays: validateIntSetting(retentionDaysDraft, 1, 3650, '日志保留'),
    };
    if (Object.values(nextErrors).some(Boolean)) {
      setRuntimeErrors(nextErrors);
      return;
    }

    const listenVal = listenDraft.trim();
    const idleStopVal = Number(idleStopDraft.trim());
    const sessionIdleVal = Number(sessionIdleDraft.trim());
    const toolNameBudgetVal = Number(toolNameBudgetDraft.trim());
    const retentionDaysVal = Number(retentionDaysDraft.trim());

    settingsSeqRef.current += 1;
    clearTimeout(saveResetTimerRef.current);
    setRuntimeErrors(EMPTY_RUNTIME_ERRORS);
    savingAllRef.current = true;
    setSaveState('loading');
    try {
      const res = await enqueueSettingsWrite(async (latest) => {
        const nextCfg: AppConfig = {
          ...latest.config,
          listen: listenVal,
          idleStopMinutes: idleStopVal,
          sessionIdleMinutes: sessionIdleVal,
          toolNameBudget: toolNameBudgetVal,
          callLogRetentionDays: retentionDaysVal,
        };
        const resp = await apiRequest<{ ok: boolean; revision: string; restartRequired: boolean }>(
          '/settings',
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: latest.revision,
              config: nextCfg,
            }),
          },
        );
        const updated: SettingsResponse = {
          ...latest,
          revision: resp.revision,
          config: nextCfg,
        };
        latestDataRef.current = updated;
        if (mountedRef.current) {
          setData(updated);
          setCfg(nextCfg);
        }
        return resp;
      });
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
      appToast.success(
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

  return (
    <div className="mx-auto w-full max-w-[780px] space-y-4">
      {/* 卡片 1：基础运行 */}
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <span className="text-[0.8125rem] font-semibold text-foreground">基础运行</span>
          <span className="truncate font-mono text-[0.71875rem] text-ink-3">{data.dataDir}</span>
        </div>

        <div className="divide-y divide-border">
          <div className="flex items-start justify-between gap-4 px-4 py-3">
            <div className="pt-1">
              <Label required className="text-[0.8125rem] font-medium text-foreground">
                监听地址
              </Label>
              <div className="mt-0.5 text-[0.71875rem] text-ink-3">修改后需重启</div>
            </div>
            <div className="flex flex-col items-end gap-1">
              <Input
                value={listenDraft}
                error={Boolean(runtimeErrors.listen)}
                onChange={(e) => {
                  setListenDraft(e.target.value);
                  if (runtimeErrors.listen) {
                    setRuntimeErrors((prev) => ({ ...prev, listen: null }));
                  }
                }}
                placeholder="127.0.0.1:18765"
                className="w-[12.5rem] font-mono text-[0.75rem]"
              />
              <FieldError message={runtimeErrors.listen} className="text-right" />
            </div>
          </div>

          <div className="flex items-start justify-between gap-4 px-4 py-3">
            <Label required className="pt-1.5 text-[0.8125rem] font-medium text-foreground">
              实例空闲回收
            </Label>
            <div className="flex flex-col items-end gap-1 shrink-0">
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  step={1}
                  value={idleStopDraft}
                  error={Boolean(runtimeErrors.idleStop)}
                  onChange={(e) => {
                    setIdleStopDraft(e.target.value);
                    if (runtimeErrors.idleStop) {
                      setRuntimeErrors((prev) => ({ ...prev, idleStop: null }));
                    }
                  }}
                  className="w-24 text-right tabular-nums"
                />
                <span className="w-8 shrink-0 text-left text-[0.75rem] text-ink-2">分钟</span>
              </div>
              <FieldError message={runtimeErrors.idleStop} className="text-right" />
            </div>
          </div>

          <div className="flex items-start justify-between gap-4 px-4 py-3">
            <Label required className="pt-1.5 text-[0.8125rem] font-medium text-foreground">
              会话超时
            </Label>
            <div className="flex flex-col items-end gap-1 shrink-0">
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  step={1}
                  value={sessionIdleDraft}
                  error={Boolean(runtimeErrors.sessionIdle)}
                  onChange={(e) => {
                    setSessionIdleDraft(e.target.value);
                    if (runtimeErrors.sessionIdle) {
                      setRuntimeErrors((prev) => ({ ...prev, sessionIdle: null }));
                    }
                  }}
                  className="w-24 text-right tabular-nums"
                />
                <span className="w-8 shrink-0 text-left text-[0.75rem] text-ink-2">分钟</span>
              </div>
              <FieldError message={runtimeErrors.sessionIdle} className="text-right" />
            </div>
          </div>

          <div className="flex items-start justify-between gap-4 px-4 py-3">
            <Label required className="pt-1.5 text-[0.8125rem] font-medium text-foreground">
              工具名长度上限
            </Label>
            <div className="flex flex-col items-end gap-1 shrink-0">
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={16}
                  max={64}
                  step={1}
                  value={toolNameBudgetDraft}
                  error={Boolean(runtimeErrors.toolNameBudget)}
                  onChange={(e) => {
                    setToolNameBudgetDraft(e.target.value);
                    if (runtimeErrors.toolNameBudget) {
                      setRuntimeErrors((prev) => ({ ...prev, toolNameBudget: null }));
                    }
                  }}
                  className="w-24 text-right tabular-nums"
                />
                <span className="w-8 shrink-0 text-left text-[0.75rem] text-ink-2">字符</span>
              </div>
              <FieldError message={runtimeErrors.toolNameBudget} className="text-right" />
            </div>
          </div>

          <div className="flex items-start justify-between gap-4 px-4 py-3">
            <Label required className="pt-1.5 text-[0.8125rem] font-medium text-foreground">
              日志保留
            </Label>
            <div className="flex flex-col items-end gap-1 shrink-0">
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  step={1}
                  value={retentionDaysDraft}
                  error={Boolean(runtimeErrors.retentionDays)}
                  onChange={(e) => {
                    setRetentionDaysDraft(e.target.value);
                    if (runtimeErrors.retentionDays) {
                      setRuntimeErrors((prev) => ({ ...prev, retentionDays: null }));
                    }
                  }}
                  className="w-24 text-right tabular-nums"
                />
                <span className="w-8 shrink-0 text-left text-[0.75rem] text-ink-2">天</span>
              </div>
              <FieldError message={runtimeErrors.retentionDays} className="text-right" />
            </div>
          </div>
        </div>
      </section>

      {/* 桌面常驻与启动卡片，切换即时生效 */}
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <span className="text-[0.8125rem] font-semibold text-foreground">桌面常驻与启动</span>
          <span className="text-[0.6875rem] text-ink-3">即时生效</span>
        </div>

        <div className="divide-y divide-border">
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[0.8125rem] font-medium text-foreground">
                关闭窗口时最小化到系统托盘
              </div>
              <div className="mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3">
                保持后台 MCP 网关持续运行，避免正在工作的 Agent 断连；可从托盘右键彻底退出
              </div>
            </div>
            <div className="shrink-0">
              <DesktopSwitch
                checked={closeToTrayEnabled}
                disabled={savingCloseToTray}
                onCheckedChange={(checked) => void handleToggleCloseToTray(checked)}
                ariaLabel="关闭窗口时最小化到系统托盘"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[0.8125rem] font-medium text-foreground">
                开机自动启动（静默驻留托盘）
              </div>
              <div className="mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3">
                登录系统后在后台自动启动网关，不弹出主窗口
                {!autostart.supported && autostart.reason ? `（${autostart.reason}）` : ''}
              </div>
            </div>
            <div className="shrink-0">
              <DesktopSwitch
                checked={autostart.enabled}
                disabled={!autostart.supported || savingAutostart}
                onCheckedChange={(checked) => void handleToggleAutostart(checked)}
                ariaLabel="开机自动启动（静默驻留托盘）"
              />
            </div>
          </div>
        </div>
      </section>

      {/* 访问令牌快捷卡片，与独立令牌页共用数据 */}
      <section className="flex items-center justify-between gap-4 rounded-[10px] border border-border bg-card px-4 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Key className="size-4 shrink-0 text-ink-2" />
          <div className="min-w-0">
            <div className="text-[0.8125rem] font-semibold text-foreground">访问令牌</div>
            <div className="text-[0.71875rem] tabular-nums text-ink-3">
              {cfg.entryTokens.length} 个客户端接入令牌
            </div>
          </div>
        </div>
        {onNavigateTokens && (
          <Button variant="outline" size="xs" onClick={onNavigateTokens}>
            前往管理
            <ArrowRight className="size-3" />
          </Button>
        )}
      </section>

      {/* 卡片 3.5：配置备份与迁移 */}
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <span className="text-[0.8125rem] font-semibold text-foreground">配置备份与迁移</span>
          <span className="text-[0.6875rem] text-ink-3">安全迁移</span>
        </div>

        <div className="divide-y divide-border">
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 space-y-1.5">
              <div className="text-[0.8125rem] font-medium text-foreground">
                导出全局服务与项目配置，不含访问令牌与管理密钥
              </div>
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
              <div className="text-[0.8125rem] font-medium text-foreground">从备份包恢复或合并</div>
              <div className="mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3">
                支持增量合并与覆盖同名项，落盘前自动备份当前配置且绝不清空其他现有服务
              </div>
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
        </div>
      </section>

      {/* 卡片 4：外观偏好 */}
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <span className="text-[0.8125rem] font-semibold text-foreground">外观偏好</span>
          {isCustomTypography && (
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
          )}
        </div>

        <div className="divide-y divide-border">
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="text-[0.8125rem] font-medium text-foreground">主题</div>
            <ThemeSegmented layoutId="zevan-settings-theme" className="w-[14rem]" />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="flex items-baseline gap-2">
              <span className="text-[0.8125rem] font-medium text-foreground">字号</span>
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
              <div className="text-[0.8125rem] font-medium text-foreground">字体</div>
              {customFont.trim() && (
                <Button variant="ghost" size="xs" onClick={() => setCustomFont('')}>
                  恢复默认
                </Button>
              )}
            </div>

            <FontSelector value={customFont} onChange={setCustomFont} />
          </div>
        </div>
      </section>

      {/* 卡片 5：关于与版本更新 */}
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.8125rem] font-semibold text-foreground">关于与版本更新</span>
            <Badge variant="secondary" className="font-mono text-[0.6875rem] tabular-nums">
              v{currentVersion}
            </Badge>
          </div>
          {!inTauri && <span className="text-[0.6875rem] text-ink-3">浏览器模式</span>}
        </div>

        <div className="divide-y divide-border">
          {/* 当前版本与检查更新操作行 */}
          <div className="space-y-3 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-foreground">
                  <span>当前版本</span>
                  <span className="font-mono text-[0.78125rem] tabular-nums text-ink-2">
                    v{currentVersion}
                  </span>
                </div>
                <div className="mt-0.5 text-[0.71875rem] text-ink-3">
                  {!inTauri
                    ? '当前为浏览器预览模式，请前往 GitHub Releases 获取桌面安装包'
                    : updateStage === 'checking'
                      ? '正在向 GitHub Releases 检查最新版本…'
                      : updateStage === 'up_to_date'
                        ? '当前已是最新版本'
                        : updateStage === 'available' && updateInfo
                          ? `发现新版本 v${updateInfo.latestVersion}`
                          : updateStage === 'downloading' && updateInfo
                            ? `正在下载 v${updateInfo.latestVersion} 更新包…`
                            : updateStage === 'downloaded' && updateInfo
                              ? `v${updateInfo.latestVersion} 已下载就绪，可立即安装并重启`
                              : '支持应用内检查、验签下载与覆盖升级'}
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

            {/* 状态 1：已是最新 */}
            {inTauri && updateStage === 'up_to_date' && (
              <div className="flex items-center gap-2 rounded-[8px] border border-emerald-500/25 bg-emerald-500/8 px-3 py-2 text-[0.75rem] text-emerald-700 dark:text-emerald-300">
                <CheckCircle weight="fill" className="size-4 shrink-0" />
                <span>Zevan v{updateInfo?.latestVersion || currentVersion} 已是最新版本</span>
              </div>
            )}

            {/* 状态 2：发现新版本 */}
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
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <div className="text-[0.8125rem] font-medium text-foreground">
                  启动时自动检查更新
                </div>
                <div className="mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3">
                  后台静默检测新版本发布，离线或网络异常时不打扰当前工作
                </div>
              </div>
              <div className="shrink-0">
                <DesktopSwitch
                  checked={autoCheckUpdatesEnabled}
                  disabled={savingAutoCheck}
                  onCheckedChange={(checked) => void handleToggleAutoCheckUpdates(checked)}
                  ariaLabel="启动时自动检查更新"
                />
              </div>
            </div>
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
        </div>
      </section>

      {/* 底部保存栏 */}
      <div className="flex items-center justify-between gap-3 rounded-[10px] border border-border bg-card-subtle px-4 py-3">
        <span className="text-[0.75rem] text-ink-3">常驻启动、自动更新与外观偏好即时生效</span>
        <StatefulButton
          size="sm"
          state={saveState}
          loadingText="保存中"
          successText="已保存"
          errorText="保存失败"
          icon={<FloppyDisk weight="fill" className="size-3.5" />}
          onClick={() => void handleSaveAll()}
          className="h-8 rounded-[8px] px-4 text-[0.78125rem]"
        >
          保存设置
        </StatefulButton>
      </div>

      {/* 配置包导入二次确认弹窗 */}
      <Dialog
        open={importDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && importingBackup) return;
          setImportDialogOpen(nextOpen);
        }}
      >
        <DialogContent className="max-w-[32rem] rounded-[10px]">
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
                <button
                  type="button"
                  role="radio"
                  aria-checked={importMode === 'merge'}
                  disabled={importingBackup}
                  onClick={() => void handleSwitchImportMode('merge')}
                  className={cn(
                    'rounded-[6px] px-3 py-1.5 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                    importMode === 'merge'
                      ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                      : 'text-ink-2 hover:text-foreground',
                  )}
                >
                  增量合并（默认）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={importMode === 'overwrite'}
                  disabled={importingBackup}
                  onClick={() => void handleSwitchImportMode('overwrite')}
                  className={cn(
                    'rounded-[6px] px-3 py-1.5 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                    importMode === 'overwrite'
                      ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                      : 'text-ink-2 hover:text-foreground',
                  )}
                >
                  覆盖同名项
                </button>
              </div>
              <div className="text-[0.71875rem] text-ink-3">
                {importMode === 'merge'
                  ? '仅补入本机不存在的全局服务、项目与专属服务，已有同名项原样保留。'
                  : '覆盖同名全局服务、项目与专属服务，未在备份包中出现的本机其他项绝不删除。'}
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
