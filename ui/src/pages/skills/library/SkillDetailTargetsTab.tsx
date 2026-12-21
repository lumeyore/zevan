import { FolderOpen, Folders, Trash } from '@phosphor-icons/react';
import { useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  SkillBoundaryTooltips,
  type SkillRowActionItem,
  SkillRowActionsMenu,
  UniversalDirIcon,
} from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import {
  formatInstallFallbackReason,
  notifySkillInstallOutcome,
  runSkillTaskWithToast,
} from '@/lib/skill-boundary';
import {
  installSkill,
  repairSkillInstall,
  type SkillInstallDto,
  type SkillSummaryDto,
  syncSkillInstall,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';
import {
  buildConflictDialogTarget,
  type InstallConflictDialogTarget,
  SkillInstallConflictDialog,
} from './SkillInstallConflictDialog';

export interface UnmanagedSkillLocationItem {
  targetId: string;
  targetLabel: string;
  path: string;
  sameContent: boolean;
  isSymlink: boolean;
  targetKind?: 'shared' | 'client' | 'project';
  targetClientId?: string | null;
  iconId?: string | null;
}

type RawUnmanagedSkillLocation = Partial<UnmanagedSkillLocationItem> & { targetName?: string };

function resolveTargetDisplayName(
  params: {
    targetKind?: string | null;
    targetId: string;
    rawName?: string | null;
  },
  t: TranslateFn,
): string {
  if (params.targetKind === 'shared' || params.targetId === 'shared') {
    return t('skills.common.sharedDir');
  }
  return params.rawName?.trim() || params.targetId;
}

/** Normalizes raw backend `unmanagedLocations` entries into typed UI items. */
export function normalizeUnmanagedLocations(raw: unknown): UnmanagedSkillLocationItem[] {
  if (!Array.isArray(raw)) return [];
  return (raw as RawUnmanagedSkillLocation[]).flatMap((item) => {
    const targetId = item.targetId?.trim();
    const path = item.path?.trim();
    if (!targetId || !path) return [];
    const targetLabel = item.targetLabel?.trim() || item.targetName?.trim() || targetId;
    return [
      {
        targetId,
        targetLabel,
        path,
        sameContent: Boolean(item.sameContent),
        isSymlink: Boolean(item.isSymlink),
        targetKind: item.targetKind,
        targetClientId: item.targetClientId,
        iconId: item.iconId,
      },
    ];
  });
}

/** Executes forced symlink takeover for an unmanaged location and returns any reported conflict. */
export async function takeOverUnmanagedLocation(
  skillId: string,
  item: UnmanagedSkillLocationItem,
  onDone: () => Promise<void>,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
) {
  const targetKind = item.targetKind ?? (item.targetId === 'shared' ? 'shared' : 'client');
  const res = await installSkill(skillId, {
    targetKind,
    targetId: item.targetId,
    targetClientId: item.targetClientId ?? (targetKind === 'client' ? item.targetId : null),
    forceOverwrite: true,
  });
  if (res.conflict) return res.conflict;
  await onDone();
  const displayTarget = resolveTargetDisplayName(
    { targetKind, targetId: item.targetId, rawName: item.targetLabel },
    t,
  );
  notifySkillInstallOutcome(
    t('skills.targets.takeOverSuccess' as MessageKey, { target: displayTarget }),
    res.fallbackReason,
    t,
  );
  return null;
}

/** Builds the conflict dialog descriptor for taking over an unmanaged directory as a symlink */
export function buildTakeOverConflictTarget(
  skill: Pick<SkillSummaryDto, 'id' | 'dirName' | 'displayName' | 'variantNote'>,
  target: UnmanagedSkillLocationItem | null,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): InstallConflictDialogTarget | null {
  if (!target) return null;
  const displayTarget = resolveTargetDisplayName(
    { targetKind: target.targetKind, targetId: target.targetId, rawName: target.targetLabel },
    t,
  );
  return {
    skillId: skill.id,
    skillName: skill.dirName,
    skillDisplayName: skill.displayName || skill.dirName,
    skillVariantNote: skill.variantNote ?? null,
    targetLabel: displayTarget,
    targetPath: target.path,
    sameContent: target.sameContent,
    title: t('skills.targets.takeOverConfirmTitle' as MessageKey, {
      name: skill.dirName,
      target: displayTarget,
    }),
    description: t(
      target.sameContent
        ? ('skills.install.conflictSameContentNote' as MessageKey)
        : ('skills.install.conflictDiffContentNote' as MessageKey),
    ),
    confirmText: t('skills.targets.takeOverBtn' as MessageKey),
  };
}

export interface SkillDetailTargetsTabProps {
  skill: SkillSummaryDto;
  unmanagedLocations?: readonly UnmanagedSkillLocationItem[];
  onOpenDirectory: (path: string) => void;
  onTakeOverLocation?: (item: UnmanagedSkillLocationItem) => Promise<void> | void;
  onOpenInstallModal?: () => void;
  onOpenProjectInstall?: () => void;
  onSyncAllStale: () => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
}

const ICON_CLS = 'size-3.5';

function getStatusDotClass(health: string): string {
  if (health === 'broken') return 'bg-destructive';
  if (health === 'stale') return 'bg-amber-500';
  return 'bg-emerald-500';
}

/** Minimal install targets tab showing managed and unmanaged local destinations with takeover support. */
export function SkillDetailTargetsTab({
  skill,
  unmanagedLocations,
  onOpenDirectory,
  onTakeOverLocation,
  onSyncAllStale,
  onRefresh,
}: SkillDetailTargetsTabProps) {
  const { t } = useI18n();
  const [busyInstallId, setBusyInstallId] = useState<string | null>(null);
  const [takingOverKey, setTakingOverKey] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SkillInstallDto | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [takeOverTarget, setTakeOverTarget] = useState<UnmanagedSkillLocationItem | null>(null);
  const [takeOverBusy, setTakeOverBusy] = useState(false);
  const [fallbackConflict, setFallbackConflict] = useState<InstallConflictDialogTarget | null>(
    null,
  );

  const staleCount = skill.installs.filter((inst) => inst.health === 'stale').length;
  const unmanaged = unmanagedLocations ?? [];
  const showEmpty = skill.installs.length === 0 && unmanaged.length === 0;

  const runTargetTask = (
    setBusy: (v: boolean) => void,
    task: () => Promise<void>,
    errorKey:
      | 'skills.library.actionFailed'
      | 'skills.library.removeFailed'
      | 'skills.project.syncFailed'
      | 'skills.project.repairFailed' = 'skills.library.actionFailed',
  ) => runSkillTaskWithToast(t(errorKey), task, setBusy);

  const runTargetMaintenance = async (
    inst: SkillInstallDto,
    run: (id: string) => Promise<{ fallbackReason?: string | null }>,
    toastKey: 'skills.library.syncedToast' | 'skills.library.repairedToast',
    errorKey: 'skills.project.syncFailed' | 'skills.project.repairFailed',
  ) => {
    if (busyInstallId) return;
    await runTargetTask(
      (busy) => setBusyInstallId(busy ? inst.id : null),
      async () => {
        const res = await run(inst.id);
        await onRefresh();
        const displayTarget = resolveTargetDisplayName(
          { targetKind: inst.targetKind, targetId: inst.targetId, rawName: inst.targetName },
          t,
        );
        notifySkillInstallOutcome(t(toastKey, { target: displayTarget }), res.fallbackReason, t);
      },
      errorKey,
    );
  };

  const handleSyncOne = (inst: SkillInstallDto) =>
    runTargetMaintenance(
      inst,
      syncSkillInstall,
      'skills.library.syncedToast',
      'skills.project.syncFailed',
    );

  const handleRepairOne = (inst: SkillInstallDto) =>
    runTargetMaintenance(
      inst,
      repairSkillInstall,
      'skills.library.repairedToast',
      'skills.project.repairFailed',
    );

  const handleConfirmRemove = async () => {
    if (!removeTarget || removeBusy) return;
    const target = removeTarget;
    await runTargetTask(
      setRemoveBusy,
      async () => {
        await uninstallSkill(skill.id, {
          targetKind: target.targetKind,
          targetId: target.targetId,
          targetClientId: target.targetClientId || null,
        });
        setRemoveTarget(null);
        await onRefresh();
        const displayTarget = resolveTargetDisplayName(
          {
            targetKind: target.targetKind,
            targetId: target.targetId,
            rawName: target.targetName,
          },
          t,
        );
        appToast.success(t('skills.library.removedToast', { target: displayTarget }));
      },
      'skills.library.removeFailed',
    );
  };

  const handleTakeOver = async (item: UnmanagedSkillLocationItem) => {
    if (takingOverKey) return;
    if (onTakeOverLocation) {
      const itemKey = `${item.targetId}:${item.path}`;
      setTakingOverKey(itemKey);
      try {
        await onTakeOverLocation(item);
      } finally {
        setTakingOverKey(null);
      }
      return;
    }
    setTakeOverTarget(item);
  };

  const handleConfirmTakeOver = async () => {
    if (!takeOverTarget || takeOverBusy) return;
    const item = takeOverTarget;
    await runTargetTask(setTakeOverBusy, async () => {
      const conflict = await takeOverUnmanagedLocation(
        skill.id,
        item,
        async () => {
          await onRefresh();
        },
        t,
      );
      setTakeOverTarget(null);
      if (!conflict) return;
      setFallbackConflict(
        buildConflictDialogTarget({
          skillId: skill.id,
          skillName: skill.dirName,
          skillDisplayName: skill.displayName || skill.dirName,
          skillVariantNote: skill.variantNote ?? null,
          skillContentHash: skill.contentHash,
          targetLabel: resolveTargetDisplayName(
            { targetKind: item.targetKind, targetId: item.targetId, rawName: item.targetLabel },
            t,
          ),
          conflict,
          t,
        }),
      );
    });
  };

  const renderTargetIcon = (params: {
    targetKind?: string;
    targetId: string;
    targetClientId?: string | null;
    label: string;
    iconId?: string | null;
  }) => {
    const isSharedIcon = params.targetKind === 'shared' || params.targetId === 'shared';
    const isProjectUniversal =
      params.targetKind === 'project' &&
      (!params.targetClientId || params.targetClientId === 'shared');
    if (isSharedIcon) {
      return <UniversalDirIcon size={16} className="shrink-0 text-foreground" />;
    }
    if (isProjectUniversal) {
      return (
        <span className="grid size-[18px] shrink-0 place-items-center rounded-[5px] border border-border bg-card text-ink-2">
          <Folders className="size-3" />
        </span>
      );
    }
    return (
      <ClientAvatar
        name={params.label}
        clientKind={params.iconId || params.targetClientId || params.targetId}
        size="xs"
      />
    );
  };

  return (
    <div data-detail-targets-tab="true" className="space-y-4 px-5 py-4">
      {staleCount > 0 ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            data-targets-sync-all="true"
            onClick={() => void onSyncAllStale()}
          >
            {t('skills.detail.syncStaleBtn', { count: staleCount })}
          </Button>
        </div>
      ) : null}

      {showEmpty ? (
        <div
          data-targets-empty-box="true"
          className="rounded-[10px] border border-border bg-card-subtle/50 px-4 py-10 text-center text-[0.78125rem] text-ink-3"
        >
          {t('skills.detail.targetsEmpty')}
        </div>
      ) : null}

      {skill.installs.length > 0 ? (
        <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
          {skill.installs.map((inst) => {
            const isStale = inst.health === 'stale';
            const isBroken = inst.health === 'broken';
            const rowBusy = busyInstallId === inst.id;
            const statusVariant = isBroken ? 'danger' : isStale ? 'warning' : null;

            const menuItems: SkillRowActionItem[] = [
              {
                id: 'open-dir',
                label: t('skills.common.openContainingDir'),
                icon: <FolderOpen className={ICON_CLS} />,
                onClick: () => onOpenDirectory(inst.targetPath),
              },
              {
                id: 'remove',
                label: t('skills.common.remove'),
                icon: <Trash className={ICON_CLS} />,
                onClick: () => setRemoveTarget(inst),
                danger: true,
                dividerBefore: true,
              },
            ];

            return (
              <div
                key={inst.id}
                data-install-target-row={inst.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {renderTargetIcon({
                      targetKind: inst.targetKind,
                      targetId: inst.targetId,
                      targetClientId: inst.targetClientId,
                      label: resolveTargetDisplayName(
                        {
                          targetKind: inst.targetKind,
                          targetId: inst.targetId,
                          rawName: inst.targetName,
                        },
                        t,
                      ),
                      iconId: inst.iconId,
                    })}
                    <span className="truncate text-[0.8125rem] font-medium text-foreground">
                      {resolveTargetDisplayName(
                        {
                          targetKind: inst.targetKind,
                          targetId: inst.targetId,
                          rawName: inst.targetName,
                        },
                        t,
                      )}
                    </span>
                    <span
                      aria-hidden="true"
                      data-target-health-dot={inst.health}
                      className={cn(
                        'size-[6px] shrink-0 rounded-full',
                        getStatusDotClass(inst.health),
                      )}
                    />
                    {statusVariant ? (
                      <Badge
                        variant={statusVariant}
                        className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                      >
                        {t(isBroken ? 'skills.strip.statusBroken' : 'skills.strip.statusStale')}
                      </Badge>
                    ) : null}
                    <SkillBoundaryTooltips
                      scopeConflict={inst.scopeConflict}
                      shadowWarning={inst.shadowWarning}
                    />
                  </div>
                  <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[0.71875rem] text-ink-3">
                    <span className="truncate font-mono">{inst.targetPath}</span>
                    {inst.mode === 'copy' ? (
                      <span className="inline-flex shrink-0 items-center gap-1">
                        <span>· {t('skills.common.independentCopy')}</span>
                        {inst.fallbackReason ? (
                          <InfoTooltip
                            content={formatInstallFallbackReason(inst.fallbackReason, t)}
                            ariaLabel={t('skills.detail.fallbackReasonAria')}
                            side="top"
                          />
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {isStale || isBroken ? (
                    <Button
                      type="button"
                      size="xs"
                      disabled={rowBusy}
                      data-target-sync-btn={isStale ? inst.id : undefined}
                      data-target-repair-btn={isBroken ? inst.id : undefined}
                      onClick={() => void (isBroken ? handleRepairOne(inst) : handleSyncOne(inst))}
                    >
                      {t(isBroken ? 'skills.common.fixLink' : 'skills.detail.syncTargetBtn')}
                    </Button>
                  ) : null}
                  <SkillRowActionsMenu items={menuItems} />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {unmanaged.length > 0 ? (
        <div data-unmanaged-locations-section="true" className="space-y-2">
          <div className="space-y-0.5">
            <h4 className="text-[0.78125rem] font-semibold text-foreground">
              {t('skills.targets.unmanagedSectionTitle' as MessageKey)}
            </h4>
            <p className="text-[0.71875rem] text-ink-3">
              {t('skills.targets.unmanagedSectionHint' as MessageKey)}
            </p>
          </div>
          <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
            {unmanaged.map((item) => {
              const itemKey = `${item.targetId}:${item.path}`;
              return (
                <div
                  key={itemKey}
                  data-unmanaged-location-row={item.targetId}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {renderTargetIcon({
                        targetKind: item.targetKind,
                        targetId: item.targetId,
                        targetClientId: item.targetClientId,
                        label: resolveTargetDisplayName(
                          {
                            targetKind: item.targetKind,
                            targetId: item.targetId,
                            rawName: item.targetLabel,
                          },
                          t,
                        ),
                        iconId: item.iconId,
                      })}
                      <span className="truncate text-[0.8125rem] font-medium text-foreground">
                        {resolveTargetDisplayName(
                          {
                            targetKind: item.targetKind,
                            targetId: item.targetId,
                            rawName: item.targetLabel,
                          },
                          t,
                        )}
                      </span>
                      {item.isSymlink ? (
                        <Badge
                          variant="outline"
                          className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                        >
                          {t('skills.local.modeExternalSymlink')}
                        </Badge>
                      ) : null}
                      {!item.sameContent ? (
                        <Badge
                          variant="warning"
                          className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                        >
                          {t('skills.common.differentVersion')}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-1 flex min-w-0 items-center text-[0.71875rem] text-ink-3">
                      <span className="truncate font-mono">{item.path}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-unmanaged-open-dir={item.targetId}
                      onClick={() => onOpenDirectory(item.path)}
                    >
                      <FolderOpen className={ICON_CLS} />
                      <span>{t('skills.common.openDir')}</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={takingOverKey !== null}
                      data-unmanaged-takeover-btn={item.targetId}
                      onClick={() => void handleTakeOver(item)}
                    >
                      {t('skills.targets.takeOverBtn' as MessageKey)}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setRemoveTarget(null);
        }}
        title={t('skills.detail.removeTargetTitle', {
          name: skill.dirName,
          target: removeTarget
            ? resolveTargetDisplayName(
                {
                  targetKind: removeTarget.targetKind,
                  targetId: removeTarget.targetId,
                  rawName: removeTarget.targetName,
                },
                t,
              )
            : '',
        })}
        description={t(
          removeTarget?.mode === 'copy'
            ? 'skills.detail.removeTargetDescCopy'
            : 'skills.detail.removeTargetDescLink',
        )}
        confirmText={t('skills.common.remove')}
        busy={removeBusy}
        destructive
        onConfirm={handleConfirmRemove}
      />

      <SkillInstallConflictDialog
        conflict={
          fallbackConflict ??
          (takeOverTarget ? buildTakeOverConflictTarget(skill, takeOverTarget, t) : null)
        }
        busy={takeOverBusy}
        onDismiss={() => {
          if (fallbackConflict) setFallbackConflict(null);
          else if (!takeOverBusy) setTakeOverTarget(null);
        }}
        onConfirm={handleConfirmTakeOver}
        onDriftResolved={async () => {
          setFallbackConflict(null);
          setTakeOverTarget(null);
          await onRefresh();
        }}
      />
    </div>
  );
}
