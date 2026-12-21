import { Copy, DownloadSimple, TerminalWindow } from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_WRAP_ROW_CLS,
  SettingsSectionGroup,
} from '@/components/settings/settings-section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { clearPageCache } from '@/lib/page-cache';
import {
  type CliPathStatus,
  type CliSkillStatus,
  type CliSkillTargetInfo,
  getCliPathStatus,
  getCliSkillStatus,
  installCliSkill,
  installCliToPath,
  uninstallCliFromPath,
} from '@/lib/settings-v3-api';
import { isTauriDesktop } from '@/lib/tauri';
import { appToast } from '@/lib/toast';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

const VERIFY_COMMAND = 'zevan status --json';

function formatTargetLabel(
  target: CliSkillTargetInfo,
  v3t: ReturnType<typeof useSettingsV3Text>,
): string {
  if (target.targetId === 'shared') {
    return v3t('cli.skillUniversalTarget');
  }
  return target.displayName || target.targetId;
}

type CliSkillActionMode = 'install' | 'update' | 'sync' | 'resync';

export interface SettingsCliSectionProps {
  refreshTrigger: number;
  active?: boolean;
  onSaved: () => void;
}

/** CLI & AI settings panel managing zevan PATH registration and built-in zevan-cli skill */
export function SettingsCliSection({
  refreshTrigger,
  active = true,
  onSaved,
}: SettingsCliSectionProps) {
  const inTauri = isTauriDesktop();
  const v3t = useSettingsV3Text();
  const isMounted = useIsMounted();

  const [pathStatus, setPathStatus] = useState<CliPathStatus | null>(null);
  const [pathLoading, setPathLoading] = useState(false);
  const [pathBusy, setPathBusy] = useState(false);

  const [skillStatus, setSkillStatus] = useState<CliSkillStatus | null>(null);
  const [skillLoading, setSkillLoading] = useState(false);
  const [skillBusy, setSkillBusy] = useState(false);
  const [activeSkillAction, setActiveSkillAction] = useState<CliSkillActionMode>('install');

  const loadStatuses = useCallback(async () => {
    if (inTauri) {
      setPathLoading(true);
      getCliPathStatus()
        .then((res) => {
          if (isMounted()) setPathStatus(res);
        })
        .catch(() => {
          if (isMounted()) setPathStatus({ binaryFound: false, binaryPath: null, inPath: false });
        })
        .finally(() => {
          if (isMounted()) setPathLoading(false);
        });
    }

    setSkillLoading(true);
    getCliSkillStatus()
      .then((res) => {
        if (isMounted()) setSkillStatus(res);
      })
      .catch((err: unknown) => {
        if (isMounted()) {
          appToast.error(v3t('cli.skillLoadFailed'), getErrorMessage(err));
        }
      })
      .finally(() => {
        if (isMounted()) setSkillLoading(false);
      });
  }, [inTauri, isMounted, v3t]);

  useEffect(() => {
    if (!active) return;
    void refreshTrigger;
    void loadStatuses();
  }, [active, refreshTrigger, loadStatuses]);

  const handleTogglePath = async () => {
    if (!inTauri || pathBusy) return;
    setPathBusy(true);
    try {
      const next = pathStatus?.inPath ? await uninstallCliFromPath() : await installCliToPath();
      if (!isMounted()) return;
      setPathStatus(next);
      if (next.inPath) {
        appToast.success(v3t('cli.pathAddedToast'), v3t('cli.pathAddedToastDesc'));
      } else {
        appToast.success(v3t('cli.pathRemovedToast'));
      }
    } catch (err: unknown) {
      if (isMounted()) {
        appToast.error(v3t('cli.pathUpdateFailed'), getErrorMessage(err));
      }
    } finally {
      if (isMounted()) setPathBusy(false);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd);
      appToast.success(v3t('cli.copyVerifyCopied', { cmd }));
    } catch (err: unknown) {
      appToast.error(v3t('cli.copyFailed'), getErrorMessage(err));
    }
  };

  const cliInPath = Boolean(inTauri && pathStatus?.inPath);
  const cliBinaryFound = Boolean(inTauri && pathStatus?.binaryFound);
  const installedTargets = skillStatus?.installedTargets ?? [];
  const missingDedicatedTargets = skillStatus?.missingDedicatedTargets ?? [];
  const skillInstalled = Boolean(
    skillStatus?.installedInUniversal ||
      skillStatus?.installedInLibrary ||
      installedTargets.length > 0,
  );
  const hasMissingTargets = missingDedicatedTargets.length > 0;
  const versionOutdated = Boolean(
    skillStatus?.installedVersion && skillStatus.installedVersion !== skillStatus.builtinVersion,
  );
  const needsVersionUpdate =
    skillInstalled &&
    (versionOutdated || Boolean(skillStatus && !skillStatus.upToDate && !hasMissingTargets));
  const skillNeedsSync = skillInstalled && hasMissingTargets;
  const skillNeedsAction =
    !skillInstalled || hasMissingTargets || Boolean(skillStatus && !skillStatus.upToDate);
  const skillActionMode: CliSkillActionMode = !skillInstalled
    ? 'install'
    : needsVersionUpdate
      ? 'update'
      : hasMissingTargets
        ? 'sync'
        : 'resync';
  const showTargetChips = installedTargets.length > 0 || missingDedicatedTargets.length > 0;

  const handleInstallSkill = async () => {
    if (skillBusy) return;
    const actionMode = skillActionMode;
    setActiveSkillAction(actionMode);
    setSkillBusy(true);
    try {
      const next = await installCliSkill();
      if (!isMounted()) return;
      setSkillStatus(next);
      clearPageCache('skills:');
      const version = next.installedVersion || next.builtinVersion;
      appToast.success(
        actionMode === 'install'
          ? v3t('cli.skillInstalledToast')
          : actionMode === 'update'
            ? v3t('cli.skillUpdatedToast', { version })
            : v3t('cli.skillSyncedToast'),
      );
      onSaved();
    } catch (err: unknown) {
      if (isMounted()) {
        const failKey =
          actionMode === 'install'
            ? 'cli.skillFailed'
            : actionMode === 'update'
              ? 'cli.skillUpdateFailed'
              : 'cli.skillSyncFailed';
        appToast.error(v3t(failKey), getErrorMessage(err));
      }
    } finally {
      if (isMounted()) setSkillBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <SettingsSectionGroup title={v3t('cli.cardTitle')}>
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('cli.pathTitle')}</span>
              {!inTauri ? (
                <Badge variant="secondary">{v3t('cli.pathBrowserOnly')}</Badge>
              ) : cliInPath ? (
                <Badge variant="success" dot>
                  {v3t('cli.pathInPath')}
                </Badge>
              ) : pathStatus && !pathStatus.binaryFound ? (
                <Badge variant="warning">{v3t('cli.pathNotFound')}</Badge>
              ) : (
                <Badge variant="secondary">{v3t('cli.pathNotInPath')}</Badge>
              )}
            </div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>
              {!inTauri ? v3t('cli.pathBrowserNotice') : v3t('cli.pathDesc')}
            </div>
            {inTauri && pathStatus?.binaryPath && (
              <div
                title={pathStatus.binaryPath}
                className="inline-block max-w-full truncate rounded-[5px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-3"
              >
                {pathStatus.binaryPath}
              </div>
            )}
            {inTauri && pathStatus && !pathStatus.binaryFound && (
              <div className="text-[0.6875rem] text-amber-700 dark:text-amber-300">
                {v3t('cli.pathBinaryMissingHint')}
              </div>
            )}
          </div>

          {inTauri && (
            <div className="flex shrink-0 items-center gap-2">
              {cliInPath && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopyCommand(VERIFY_COMMAND)}
                >
                  <Copy className="size-3.5" aria-hidden="true" />
                  <span>{v3t('cli.copyVerifyBtn')}</span>
                </Button>
              )}
              <Button
                type="button"
                variant={cliInPath ? 'outline' : 'default'}
                size="sm"
                disabled={pathLoading || pathBusy || (!cliInPath && !cliBinaryFound)}
                onClick={() => void handleTogglePath()}
              >
                <TerminalWindow className="size-3.5" aria-hidden="true" />
                <span>
                  {pathBusy
                    ? v3t('cli.pathUpdating')
                    : cliInPath
                      ? v3t('cli.pathRemoveBtn')
                      : v3t('cli.pathAddBtn')}
                </span>
              </Button>
            </div>
          )}
        </div>

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('cli.skillTitle')}</span>
              {skillNeedsSync ? (
                <Badge variant="warning" dot>
                  {v3t('cli.skillNeedsSync')}
                </Badge>
              ) : skillInstalled ? (
                <Badge variant="success" dot>
                  {v3t('cli.skillInstalled')}
                </Badge>
              ) : (
                <Badge variant="secondary">{v3t('cli.skillNotInstalled')}</Badge>
              )}
              {skillStatus && (
                <Badge
                  variant={skillInstalled && versionOutdated ? 'warning' : 'outline'}
                  className="font-mono tabular-nums"
                >
                  {skillInstalled && skillStatus.installedVersion && versionOutdated
                    ? v3t('cli.skillUpgradeHint', {
                        installed: skillStatus.installedVersion,
                        builtin: skillStatus.builtinVersion,
                      })
                    : v3t('cli.skillUpToDate', {
                        version: skillStatus.installedVersion || skillStatus.builtinVersion,
                      })}
                </Badge>
              )}
            </div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{v3t('cli.skillDesc')}</div>
            {showTargetChips && (
              <div
                className="flex flex-wrap items-center gap-1.5 pt-1"
                data-testid="cli-skill-targets"
              >
                {installedTargets.map((target) => (
                  <span
                    key={target.targetId}
                    title={target.path}
                    data-cli-skill-target={target.targetId}
                    data-cli-skill-target-state="installed"
                    className="inline-flex items-center gap-1.5 rounded-[5px] border border-border bg-card-subtle px-1.5 py-0.5 text-[0.6875rem] leading-snug text-ink-2"
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-[#19c5b1]"
                      aria-hidden="true"
                    />
                    <span>{formatTargetLabel(target, v3t)}</span>
                  </span>
                ))}
                {missingDedicatedTargets.map((target) => (
                  <span
                    key={`missing-${target.targetId}`}
                    title={target.path}
                    data-cli-skill-target={target.targetId}
                    data-cli-skill-target-state="missing"
                    className="inline-flex items-center gap-1.5 rounded-[5px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[0.6875rem] leading-snug text-amber-800 dark:bg-amber-500/14 dark:text-amber-300"
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-amber-500"
                      aria-hidden="true"
                    />
                    <span>
                      {v3t('cli.skillMissingTarget', { name: formatTargetLabel(target, v3t) })}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="shrink-0">
            <Button
              type="button"
              variant={skillNeedsAction ? 'default' : 'outline'}
              size="sm"
              disabled={skillLoading || skillBusy}
              onClick={() => void handleInstallSkill()}
            >
              <DownloadSimple className="size-3.5" aria-hidden="true" />
              <span>
                {skillBusy
                  ? activeSkillAction === 'install'
                    ? v3t('cli.skillInstalling')
                    : activeSkillAction === 'update'
                      ? v3t('cli.skillUpdating')
                      : v3t('cli.skillSyncing')
                  : skillActionMode === 'install'
                    ? v3t('cli.skillInstallBtn')
                    : skillActionMode === 'update'
                      ? v3t('cli.skillUpdateBtn')
                      : skillActionMode === 'sync'
                        ? v3t('cli.skillSyncBtn')
                        : v3t('cli.skillResyncBtn')}
              </span>
            </Button>
          </div>
        </div>
      </SettingsSectionGroup>
    </div>
  );
}
