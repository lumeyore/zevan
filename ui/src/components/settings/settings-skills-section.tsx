import { ArrowCounterClockwise, FolderOpen, Trash } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_ROW_CLS,
  SETTINGS_COMPACT_WRAP_ROW_CLS,
  SettingsSectionGroup,
} from '@/components/settings/settings-section-card';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getSettings } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import type { SkillInstallMode } from '@/lib/generated';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { formatSnapshotBytes } from '@/lib/settings-v3-api';
import { isSafeManagedDirPath, pickSafeManagedDirectory } from '@/lib/skill-boundary';
import { openLocalPathWithFallback, pickSkillDirectory, revealDirectory } from '@/lib/skills-api';
import {
  clearAllSkillVersions,
  getSkillVersionStats,
  type SkillsConfigWithRetention,
  type SkillVersionRetentionLimit,
  type SkillVersionStats,
} from '@/lib/skills-v030-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

const RETENTION_OPTIONS: readonly SkillVersionRetentionLimit[] = [10, 20, 50];
const DEFAULT_MAX_VERSIONS_PER_SKILL: SkillVersionRetentionLimit = 20;

function normalizeRetentionLimit(val?: number): SkillVersionRetentionLimit {
  if (val === 10 || val === 20 || val === 50) return val;
  return DEFAULT_MAX_VERSIONS_PER_SKILL;
}

function normalizeVersionStats(
  raw: Partial<SkillVersionStats> | null | undefined,
): SkillVersionStats {
  const safeNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    totalVersions: safeNum(raw?.totalVersions),
    skillCount: safeNum(raw?.skillCount),
    totalBytes: safeNum(raw?.totalBytes),
    blobsBytes: safeNum(raw?.blobsBytes),
    dbBytes: safeNum(raw?.dbBytes),
  };
}

export interface SettingsSkillsSectionProps {
  skills: SkillsConfigWithRetention;
  dataDir: string;
  active?: boolean;
  refreshTrigger?: number;
  onPersistSkills: (nextSkills: SkillsConfigWithRetention) => Promise<void>;
  onSaved: () => void;
}

function resolveDefaultStoreDir(dataDir: string): string {
  const trimmed = dataDir.replace(/[\\/]+$/, '');
  if (!trimmed) return 'skills';
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}skills`;
}

function isTauriDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Skills settings panel rendering library storage preferences and historical snapshot management */
export function SettingsSkillsSection({
  skills,
  dataDir,
  active = true,
  refreshTrigger = 0,
  onPersistSkills,
  onSaved,
}: SettingsSkillsSectionProps) {
  const { t } = useI18n();

  const [pending, setPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [dirDialogOpen, setDirDialogOpen] = useState(false);
  const [dirInput, setDirInput] = useState('');
  const [dirError, setDirError] = useState<string | null>(null);
  const [versionStats, setVersionStats] = useState<SkillVersionStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [statsLoadFailed, setStatsLoadFailed] = useState(false);
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearingSnapshots, setClearingSnapshots] = useState(false);
  const isMounted = useIsMounted();
  const pickingRef = useRef(false);
  const statsSeqRef = useRef(0);
  const skillsRef = useRef(skills);
  skillsRef.current = skills;

  const busy = pending || picking;
  const defaultStoreDir = resolveDefaultStoreDir(dataDir);
  const resolvedStoreDir = skills.storeDir?.trim() || defaultStoreDir;
  const maxVersionsPerSkill = normalizeRetentionLimit(skills.maxVersionsPerSkill);

  const loadVersionStats = useCallback(async () => {
    const seq = ++statsSeqRef.current;
    setLoadingStats(true);
    try {
      const raw = await getSkillVersionStats();
      if (!isMounted() || seq !== statsSeqRef.current) return;
      setVersionStats(normalizeVersionStats(raw));
      setStatsLoadFailed(false);
    } catch {
      if (!isMounted() || seq !== statsSeqRef.current) return;
      setStatsLoadFailed(true);
    } finally {
      if (isMounted() && seq === statsSeqRef.current) {
        setLoadingStats(false);
      }
    }
  }, [isMounted]);

  useEffect(() => {
    if (!active) return;
    void refreshTrigger;
    void loadVersionStats();
  }, [active, refreshTrigger, loadVersionStats]);

  useEffect(() => {
    if (!dirDialogOpen) return;
    setDirInput(resolvedStoreDir);
    setDirError(null);
  }, [dirDialogOpen, resolvedStoreDir]);

  const applyPatch = async (patch: Partial<SkillsConfigWithRetention>): Promise<boolean> => {
    setPending(true);
    try {
      const latest = await getSettings().catch(() => null);
      const base: SkillsConfigWithRetention = latest?.config?.skills ?? skillsRef.current;
      await onPersistSkills({ ...base, ...patch });
      clearPageCache('skills:');
      appToast.success(t('settings.skills.savedToast'));
      onSaved();
      return true;
    } catch (err: unknown) {
      appToast.error(t('settings.skills.saveFailed'), getErrorMessage(err));
      return false;
    } finally {
      if (isMounted()) setPending(false);
    }
  };

  const handleRetentionChange = async (next: SkillVersionRetentionLimit) => {
    if (busy || maxVersionsPerSkill === next) return;
    const ok = await applyPatch({ maxVersionsPerSkill: next });
    if (ok && isMounted()) {
      void loadVersionStats();
    }
  };

  const handleConfirmClearSnapshots = async () => {
    if (clearingSnapshots) return;
    setClearingSnapshots(true);
    try {
      const res = await clearAllSkillVersions();
      if (!isMounted()) return;
      setClearDialogOpen(false);
      clearPageCache('skills:');
      setVersionStats({
        totalVersions: 0,
        skillCount: 0,
        totalBytes: 0,
        blobsBytes: 0,
        dbBytes: 0,
      });
      setStatsLoadFailed(false);
      appToast.success(
        t('settings.skills.versions.clearedToast', {
          versions: res.deletedVersions,
          size: formatSnapshotBytes(res.freedBytes),
        }),
      );
      onSaved();
      void loadVersionStats();
    } catch (err: unknown) {
      if (isMounted()) {
        appToast.error(t('settings.skills.versions.clearFailed'), getErrorMessage(err));
      }
    } finally {
      if (isMounted()) setClearingSnapshots(false);
    }
  };

  const handleOpenStoreDir = () => openLocalPathWithFallback(resolvedStoreDir, revealDirectory, t);

  const handlePickStoreDir = async () => {
    if (busy || pickingRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      await pickSafeManagedDirectory({
        initialDir: resolvedStoreDir,
        pick: pickSkillDirectory,
        isDesktop: isTauriDesktopRuntime(),
        t,
        errorTitle: t('settings.skills.saveFailed'),
        onPicked: async (clean, unsafeMsg) => {
          if (unsafeMsg) {
            appToast.error(unsafeMsg);
            return;
          }
          await applyPatch({ storeDir: clean });
        },
        onBrowserFallback: () => setDirDialogOpen(true),
      });
    } finally {
      pickingRef.current = false;
      if (isMounted()) setPicking(false);
    }
  };

  const handleSaveManualDir = async () => {
    const trimmed = dirInput.trim();
    const failDir = (msg: string) => {
      setDirError(msg);
      appToast.error(msg);
    };
    if (!trimmed) return failDir(t('settings.skills.changeDirRequired'));
    if (!isSafeManagedDirPath(trimmed)) return failDir(t('skills.clients.globalDirUnsafe'));
    setDirError(null);
    const ok = await applyPatch({ storeDir: trimmed });
    if (ok) {
      setDirDialogOpen(false);
    }
  };

  const handleResetStoreDir = async () => {
    const ok = await applyPatch({ storeDir: null });
    if (ok) {
      setDirDialogOpen(false);
    }
  };

  const handleModeChange = (mode: SkillInstallMode) => {
    if (busy || skills.defaultInstallMode === mode) return;
    void applyPatch({ defaultInstallMode: mode });
  };

  return (
    <div className="space-y-5">
      <SettingsSectionGroup title={t('settings.skills.cardTitle')}>
        {/* Row 1: Default install mode */}
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={SETTINGS_COMPACT_LABEL_CLS}>
              {t('settings.skills.installModeLabel')}
            </span>
            <InfoTooltip
              content={t('settings.skills.installModeTooltip')}
              ariaLabel={t('settings.skills.installModeTooltipAria')}
            />
          </div>

          <div
            role="radiogroup"
            aria-label={t('settings.skills.installModeAria')}
            className="inline-flex shrink-0 items-center rounded-[8px] border border-border bg-muted/60 p-0.5 dark:border-white/[0.11] dark:bg-[#0f1015]"
          >
            {(['link', 'copy'] as const).map((mode) => {
              const active = skills.defaultInstallMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  onClick={() => handleModeChange(mode)}
                  className={cn(
                    'cursor-pointer rounded-[6px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                    active
                      ? 'bg-card text-foreground dark:bg-[#2a2e39] dark:text-[#f4f5f7]'
                      : 'text-ink-2 hover:text-foreground',
                  )}
                >
                  {t(mode === 'link' ? 'skills.settingsModeLink' : 'skills.common.independentCopy')}
                </button>
              );
            })}
          </div>
        </div>

        {/* Row 2: Skill storage directory */}
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.skills.storeDirLabel')}</div>
            <div title={resolvedStoreDir} className="truncate font-mono text-[0.75rem] text-ink-3">
              {resolvedStoreDir}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {Boolean(skills.storeDir) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={t('common.resetDefault')}
                title={t('common.resetDefault')}
                className="h-7 rounded-[7px] px-2 text-[0.75rem] text-ink-2"
                onClick={() => void handleResetStoreDir()}
              >
                <ArrowCounterClockwise className="size-3.5" aria-hidden="true" />
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
              onClick={() => void handleOpenStoreDir()}
            >
              <FolderOpen className="size-3.5" aria-hidden="true" />
              <span>{t('skills.common.openDir')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
              onClick={() => void handlePickStoreDir()}
            >
              <span>{t('settings.skills.changeDirBtn')}</span>
            </Button>
          </div>
        </div>

        {/* Row 3: Exclude project skills from Git */}
        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={SETTINGS_COMPACT_LABEL_CLS}>
              {t('settings.skills.gitExcludeLabel')}
            </span>
            <InfoTooltip
              content={t('settings.skills.gitExcludeTooltip')}
              ariaLabel={t('settings.skills.gitExcludeTooltipAria')}
            />
          </div>

          <DesktopSwitch
            checked={skills.gitExclude}
            disabled={busy}
            ariaLabel={t('settings.skills.gitExcludeLabel')}
            onCheckedChange={(checked: boolean) => void applyPatch({ gitExclude: checked })}
          />
        </div>
      </SettingsSectionGroup>

      <SettingsSectionGroup title={t('settings.skills.versions.groupTitle')}>
        {/* Row 1: Max retained historical versions per skill */}
        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={SETTINGS_COMPACT_LABEL_CLS}>
              {t('settings.skills.versions.retentionLabel')}
            </span>
            <InfoTooltip
              content={t('settings.skills.versions.retentionTooltip')}
              ariaLabel={t('settings.skills.versions.retentionTooltipAria')}
            />
          </div>

          <Select
            value={String(maxVersionsPerSkill)}
            disabled={busy}
            onValueChange={(next) => {
              const parsed = Number(next);
              if (parsed === 10 || parsed === 20 || parsed === 50) {
                void handleRetentionChange(parsed);
              }
            }}
          >
            <SelectTrigger
              data-skills-retention-select="true"
              aria-label={t('settings.skills.versions.retentionAria')}
              className="h-7.5 min-w-[6.75rem] tabular-nums"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" className="min-w-[7rem] rounded-[9px]">
              {RETENTION_OPTIONS.map((count) => (
                <SelectItem key={count} value={String(count)} className="rounded-[6px]">
                  {t('settings.skills.versions.retentionOption', { count })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Row 2: Snapshot storage usage and one-click clear */}
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>
              {t('settings.skills.versions.usageLabel')}
            </div>
            <div
              data-skills-version-usage="true"
              className={cn(SETTINGS_COMPACT_DESC_CLS, 'tabular-nums')}
            >
              {loadingStats && !versionStats
                ? t('settings.skills.versions.loading')
                : statsLoadFailed && !versionStats
                  ? t('settings.skills.versions.loadFailed')
                  : !versionStats ||
                      (versionStats.totalVersions === 0 && versionStats.totalBytes === 0)
                    ? t('settings.skills.versions.empty')
                    : versionStats.totalVersions === 0
                      ? t('settings.skills.versions.orphanSummary', {
                          size: formatSnapshotBytes(versionStats.totalBytes),
                        })
                      : t('settings.skills.versions.summary', {
                          versions: versionStats.totalVersions,
                          skills: versionStats.skillCount,
                          size: formatSnapshotBytes(versionStats.totalBytes),
                        })}
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            data-skills-clear-snapshots-btn="true"
            disabled={
              clearingSnapshots ||
              loadingStats ||
              !versionStats ||
              (versionStats.totalVersions === 0 && versionStats.totalBytes === 0)
            }
            onClick={() => setClearDialogOpen(true)}
            className="h-7 shrink-0 rounded-[7px] px-2.5 text-[0.75rem] text-destructive hover:border-destructive/40 hover:bg-destructive/8 hover:text-destructive"
          >
            <Trash className="size-3.5" aria-hidden="true" />
            <span>{t('settings.skills.versions.clearBtn')}</span>
          </Button>
        </div>
      </SettingsSectionGroup>

      <ConfirmDialog
        open={clearDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !clearingSnapshots) setClearDialogOpen(false);
        }}
        destructive
        title={t('settings.skills.versions.clearDialogTitle')}
        description={t('settings.skills.versions.clearDialogDesc')}
        confirmText={t('settings.skills.versions.clearConfirmBtn')}
        busyText={t('settings.skills.versions.clearingBtn')}
        busy={clearingSnapshots}
        onConfirm={handleConfirmClearSnapshots}
      />

      {/* Browser fallback dialog when native OS directory picker is unavailable */}
      <Dialog open={dirDialogOpen} onOpenChange={setDirDialogOpen}>
        <DialogContent className="max-w-[460px] rounded-[12px]">
          <DialogHeader>
            <DialogTitle>{t('settings.skills.changeDirDialogTitle')}</DialogTitle>
            <DialogDescription>{t('settings.skills.changeDirDialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Input
              value={dirInput}
              error={Boolean(dirError)}
              onChange={(e) => {
                setDirInput(e.target.value);
                if (dirError) setDirError(null);
              }}
              placeholder={t('settings.skills.changeDirPlaceholder')}
              className="h-8 rounded-[8px] font-mono text-[0.78125rem]"
            />
            <FieldError message={dirError} />
          </div>

          <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
            <div>
              {Boolean(skills.storeDir) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleResetStoreDir()}
                >
                  <ArrowCounterClockwise className="size-3.5" aria-hidden="true" />
                  <span>{t('common.resetDefault')}</span>
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setDirDialogOpen(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button type="button" disabled={busy} onClick={() => void handleSaveManualDir()}>
                {busy ? t('skills.files.saving') : t('common.save')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
