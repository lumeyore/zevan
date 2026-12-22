import { Copy, DownloadSimple, Eye, FolderOpen, Plus, Trash } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';
import { ClientAvatar, ClientIcon } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  type SkillRowActionItem,
  SkillRowActionsMenu,
  UniversalDirIcon,
} from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { resolveClientIconId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { buildNodeMonogram } from '@/lib/palette';
import { doesClientReadGlobalUniversal, runSkillTaskWithToast } from '@/lib/skill-boundary';
import { removeUnmanagedSkill, type SkillClientDto, uninstallSkill } from '@/lib/skills-api';
import { appToast, copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { normalizeSkillDirPath, SHARED_TARGET_ID } from './skill-helpers';

export interface ExternalSkillLocationItem {
  targetId: string;
  targetKind: string;
  targetName: string;
  iconId?: string | null;
  path: string;
  canonicalPath?: string | null;
  isLink: boolean;
  isDanglingLink?: boolean;
  linkTarget?: string | null;
  contentHash: string;
  status?: string;
  isManaged?: boolean;
  installId?: string | null;
  installMode?: string | null;
  librarySkillId?: string | null;
  librarySkillNote?: string | null;
  hasLibraryConflict?: boolean;
  sourceClientId?: string | null;
}

export interface SkillExternalLocationsTabProps {
  skillTitle: string;
  activeDirPath: string;
  locations: readonly ExternalSkillLocationItem[];
  clients?: readonly SkillClientDto[];
  busy?: boolean;
  onSelectLocation: (loc: ExternalSkillLocationItem) => void;
  onOpenDirectory: (dirPath: string) => void;
  onAdoptLocation: (loc: ExternalSkillLocationItem) => void;
  onOpenInstallModal?: () => void;
  onLocationRemoved: (removedPath: string) => void;
}

const ICON_CLS = 'size-3.5';

function isSharedLocation(
  loc: Pick<ExternalSkillLocationItem, 'targetId' | 'targetKind'>,
): boolean {
  return loc.targetKind === 'shared' || loc.targetId === SHARED_TARGET_ID;
}

function isDanglingLocation(
  loc: Pick<ExternalSkillLocationItem, 'isDanglingLink' | 'status'>,
): boolean {
  return Boolean(loc.isDanglingLink) || loc.status === 'broken';
}

function isSolePhysicalCopyOnDisk(
  target: ExternalSkillLocationItem,
  allLocations: readonly ExternalSkillLocationItem[],
): boolean {
  const targetPath = normalizeSkillDirPath(target.path);
  const remaining = allLocations.filter((loc) => loc !== target && !isDanglingLocation(loc));
  if (remaining.length === 0) return true;
  return remaining.every((rem) => {
    if (!rem.isLink) return false;
    const linkTarget = normalizeSkillDirPath(rem.linkTarget);
    const canon = normalizeSkillDirPath(rem.canonicalPath);
    return targetPath.length > 0 && (linkTarget === targetPath || canon === targetPath);
  });
}

/** Displays all physical client/shared locations for an unmanaged skill with switching, adopt, and delete guards. */
export function SkillExternalLocationsTab({
  skillTitle,
  activeDirPath,
  locations,
  clients = [],
  busy = false,
  onSelectLocation,
  onOpenDirectory,
  onAdoptLocation,
  onOpenInstallModal,
  onLocationRemoved,
}: SkillExternalLocationsTabProps) {
  const { t } = useI18n();
  const [removeTarget, setRemoveTarget] = useState<ExternalSkillLocationItem | null>(null);
  const [removing, setRemoving] = useState(false);

  const normalizedActivePath = normalizeSkillDirPath(activeDirPath);

  const { distinctHashes, activeHash, sharedLocation, universalReaders } = useMemo(() => {
    const hashes = new Set<string>();
    let activeContentHash = '';
    let foundShared: ExternalSkillLocationItem | null = null;
    const presentClientIds = new Set<string>();

    for (const loc of locations) {
      if (isSharedLocation(loc)) foundShared = loc;
      else presentClientIds.add(loc.targetId.trim().toLowerCase());
      if (!isDanglingLocation(loc)) {
        const h = loc.contentHash.trim();
        if (h) {
          hashes.add(h);
          if (normalizeSkillDirPath(loc.path) === normalizedActivePath) {
            activeContentHash = h;
          }
        }
      }
    }

    const readers =
      foundShared && !isDanglingLocation(foundShared)
        ? clients.filter(
            (c) =>
              c.targetKind !== 'shared' &&
              c.id !== SHARED_TARGET_ID &&
              c.detected &&
              doesClientReadGlobalUniversal(c) &&
              !presentClientIds.has(c.id.trim().toLowerCase()),
          )
        : [];

    return {
      distinctHashes: hashes,
      activeHash: activeContentHash,
      sharedLocation: foundShared,
      universalReaders: readers,
    };
  }, [clients, locations, normalizedActivePath]);

  const summaryText =
    locations.length <= 1
      ? t('skills.external.locationsSummarySingle')
      : distinctHashes.size >= 2
        ? t('skills.external.locationsSummaryDiverged', {
            count: locations.length,
            versions: distinctHashes.size,
          })
        : t('skills.external.locationsSummaryIdentical', { count: locations.length });

  const handleConfirmRemove = async () => {
    if (!removeTarget || removing) return;
    const target = removeTarget;
    await runSkillTaskWithToast(
      t('common.operationFailed'),
      async () => {
        if (target.isManaged && target.librarySkillId) {
          await uninstallSkill(target.librarySkillId, {
            targetKind: target.targetKind,
            targetId: target.targetId,
            targetClientId: target.sourceClientId ?? null,
          });
        } else {
          await removeUnmanagedSkill({ dir: target.path });
        }
        clearPageCache('skills:');
        setRemoveTarget(null);
        appToast.success(t('skills.local.toastRemoved', { name: skillTitle }));
        onLocationRemoved(target.path);
      },
      setRemoving,
    );
  };

  const removeManaged = Boolean(removeTarget?.isManaged && removeTarget?.librarySkillId);
  const removeSoleCopy = removeTarget
    ? !removeManaged && isSolePhysicalCopyOnDisk(removeTarget, locations)
    : false;
  const removeTargetLabel = removeTarget
    ? isSharedLocation(removeTarget)
      ? t('skills.common.sharedDir')
      : removeTarget.targetName
    : '';

  return (
    <div data-external-locations-tab="true" className="space-y-4 px-5 py-4">
      <div
        data-external-locations-summary="true"
        className="flex flex-wrap items-center justify-between gap-2"
      >
        <p className="text-[0.75rem] text-ink-3">{summaryText}</p>
        {onOpenInstallModal ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy || removing}
            data-external-locations-install="true"
            onClick={onOpenInstallModal}
          >
            <Plus className="size-3.5" />
            <span>{t('skills.external.installOtherClientsBtn')}</span>
          </Button>
        ) : null}
      </div>

      <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
        {locations.map((loc) => {
          const shared = isSharedLocation(loc);
          const displayName = shared ? t('skills.common.sharedDir') : loc.targetName;
          const active = normalizeSkillDirPath(loc.path) === normalizedActivePath;
          const dangling = isDanglingLocation(loc);
          const locHash = loc.contentHash.trim();
          const diverged =
            Boolean(loc.hasLibraryConflict) ||
            (distinctHashes.size >= 2 && Boolean(activeHash && locHash && locHash !== activeHash));
          const independentCopy = locations.length > 1 && !loc.isLink && !dangling;
          const linkTarget = loc.isLink ? loc.linkTarget?.trim() : null;
          const dotCls = dangling
            ? 'bg-destructive'
            : diverged || loc.status === 'stale'
              ? 'bg-amber-500'
              : 'bg-emerald-500';

          const menuItems: SkillRowActionItem[] = [
            {
              id: 'copy-path',
              label: t('skills.detail.copyPathBtn'),
              icon: <Copy className={ICON_CLS} />,
              onClick: () => void copyWithToast(loc.path, t('skills.detail.pathCopiedToast')),
            },
            {
              id: 'adopt',
              label: t('skills.common.adoptToLibrary'),
              icon: <DownloadSimple className={ICON_CLS} />,
              disabled: dangling || busy || removing,
              onClick: () => onAdoptLocation(loc),
            },
            {
              id: 'remove',
              label:
                loc.isManaged && loc.librarySkillId
                  ? t('skills.common.remove')
                  : t('skills.common.moveToTrash'),
              icon: <Trash className={ICON_CLS} />,
              disabled: busy || removing,
              onClick: () => setRemoveTarget(loc),
              danger: true,
              dividerBefore: true,
            },
          ];

          return (
            <div
              key={`${loc.targetId}:${loc.path}`}
              data-external-location-row={loc.targetId}
              data-external-location-path={loc.path}
              className="flex items-center justify-between gap-3 px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  {shared ? (
                    <UniversalDirIcon size={16} className="shrink-0 text-foreground" />
                  ) : (
                    <ClientAvatar
                      name={displayName}
                      clientKind={loc.iconId || loc.sourceClientId || loc.targetId}
                      size="xs"
                    />
                  )}
                  <span className="truncate text-[0.8125rem] font-medium text-foreground">
                    {displayName}
                  </span>
                  <span
                    aria-hidden="true"
                    data-external-location-dot={loc.targetId}
                    className={cn('size-[6px] shrink-0 rounded-full', dotCls)}
                  />
                  {active ? (
                    <Badge
                      variant="secondary"
                      data-external-location-active={loc.targetId}
                      className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                    >
                      {t('skills.external.currentPreviewBadge')}
                    </Badge>
                  ) : null}
                  {independentCopy ? (
                    <Badge
                      variant="outline"
                      data-external-location-copy={loc.targetId}
                      className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                    >
                      {t('skills.common.independentCopy')}
                    </Badge>
                  ) : null}
                  {diverged ? (
                    <Badge
                      variant="warning"
                      data-external-location-diff={loc.targetId}
                      className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                    >
                      {t('skills.common.differentVersion')}
                    </Badge>
                  ) : null}
                  {dangling ? (
                    <Badge
                      variant="danger"
                      className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                    >
                      {t('skills.local.badgeDanglingLink')}
                    </Badge>
                  ) : null}
                </div>

                <div className="mt-1 flex min-w-0 items-center text-[0.71875rem] text-ink-3">
                  <span title={loc.path} className="truncate font-mono">
                    {loc.path}
                  </span>
                </div>

                {linkTarget ? (
                  <div
                    data-external-location-link={loc.targetId}
                    title={linkTarget}
                    className="mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[0.6875rem] text-ink-3/90"
                  >
                    <span aria-hidden="true">→</span>
                    <span className="truncate">{linkTarget}</span>
                  </div>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {!active && !dangling ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || removing}
                    data-external-location-view={loc.targetId}
                    onClick={() => onSelectLocation(loc)}
                  >
                    <Eye className={ICON_CLS} />
                    <span>{t('skills.external.viewFilesBtn')}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-external-location-open-dir={loc.targetId}
                  onClick={() => onOpenDirectory(loc.path)}
                >
                  <FolderOpen className={ICON_CLS} />
                  <span>{t('skills.common.openDir')}</span>
                </Button>
                <SkillRowActionsMenu items={menuItems} disabled={busy || removing} />
              </div>
            </div>
          );
        })}
      </div>

      {sharedLocation && !isDanglingLocation(sharedLocation) && universalReaders.length > 0 ? (
        <div
          data-external-universal-readers="true"
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[8px] border border-border/80 bg-card-subtle/60 px-3.5 py-2.5 text-[0.75rem] text-ink-2"
        >
          <span className="shrink-0 text-ink-3">{t('skills.external.universalReadersLabel')}</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {universalReaders.map((client) => {
              const iconId = resolveClientIconId(client.iconId || client.id, client.displayName);
              return (
                <span
                  key={client.id}
                  data-external-universal-reader={client.id}
                  className="inline-flex items-center gap-1.5 text-[0.75rem] font-medium text-foreground"
                >
                  {iconId ? (
                    <ClientIcon id={iconId} className="size-3.5 shrink-0" />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-[4px] bg-secondary text-[8px] font-bold text-ink-2"
                    >
                      {buildNodeMonogram(client.displayName)}
                    </span>
                  )}
                  <span>{client.displayName}</span>
                </span>
              );
            })}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !removing) setRemoveTarget(null);
        }}
        title={
          removeManaged
            ? t('skills.local.removeManagedTitle', {
                name: skillTitle,
                client: removeTargetLabel,
              })
            : t('skills.local.removeUnmanagedTitle', { name: skillTitle })
        }
        description={
          removeTarget
            ? removeManaged
              ? t(
                  removeTarget.installMode === 'copy'
                    ? 'skills.local.removeManagedDescCopy'
                    : 'skills.local.removeManagedDescLink',
                )
              : removeSoleCopy
                ? t('skills.external.removeSoleCopyDesc', {
                    name: skillTitle,
                    path: removeTarget.path,
                  })
                : t('skills.local.removeUnmanagedDesc', { path: removeTarget.path })
            : ''
        }
        confirmText={removeManaged ? t('skills.common.remove') : t('skills.common.moveToTrash')}
        busy={removing}
        destructive
        onConfirm={handleConfirmRemove}
      />
    </div>
  );
}
