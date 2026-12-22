import { useEffect, useState } from 'react';
import type { UpdateStage } from '@/components/settings/settings-general-section';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import {
  type AppUpdateCheckResult,
  checkAppUpdate,
  downloadAppUpdate,
  getCachedAppUpdateCheck,
  hasAutoCheckedAppUpdate,
  installDownloadedUpdate,
  markAutoCheckedAppUpdate,
  openExternalUrl,
  subscribeAppUpdateCheck,
  subscribeUpdateDownloadProgress,
  type UpdateDownloadProgress,
} from '@/lib/tauri';
import { appToast } from '@/lib/toast';
import { formatUpdaterError } from '@/lib/updater-error';

/** Manage Tauri desktop update checking, downloading, progress events, and install confirmation */
export function useSettingsUpdater(inTauri: boolean, autoCheckReady: boolean) {
  const { t } = useI18n();
  const isMounted = useIsMounted();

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

  useEffect(() => {
    if (!inTauri || !autoCheckReady || hasAutoCheckedAppUpdate()) return;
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
  }, [inTauri, autoCheckReady]);

  const handleCheckUpdate = async () => {
    if (!inTauri || updateStage === 'checking' || updateStage === 'downloading') return;
    setUpdateStage('checking');
    setUpdateError(null);
    try {
      const res = await checkAppUpdate();
      if (!isMounted()) return;
      setUpdateInfo(res);
      setUpdateStage(res.hasUpdate ? 'available' : 'up_to_date');
    } catch (err: unknown) {
      if (!isMounted()) return;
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
      if (!isMounted()) return;
      setDownloadProgress((prev) => ({
        downloaded: downloadedSize || prev.downloaded,
        total: downloadedSize || prev.total,
        percent: 100,
      }));
      setUpdateStage('downloaded');
    } catch (err: unknown) {
      if (!isMounted()) return;
      setUpdateError(formatUpdaterError(err, t('settings.about.downloadFailedTitle')).combined);
      setUpdateStage('download_error');
    }
  };

  const handleConfirmInstallUpdate = async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    try {
      await installDownloadedUpdate();
      if (!isMounted()) return;
      setInstallConfirmOpen(false);
    } catch (err: unknown) {
      if (!isMounted()) return;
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

  return {
    updateStage,
    updateInfo,
    updateError,
    downloadProgress,
    installConfirmOpen,
    installingUpdate,
    setInstallConfirmOpen,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleConfirmInstallUpdate,
    handleOpenExternalLink,
  };
}
