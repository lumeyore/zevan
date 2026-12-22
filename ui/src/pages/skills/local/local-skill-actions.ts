import { getErrorMessage } from '@/lib/format';
import type { TranslateFn } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import {
  doesClientReadGlobalUniversal,
  notifySkillInstallOutcome,
  runSkillTaskWithToast,
} from '@/lib/skill-boundary';
import {
  adoptSkills,
  type ClientInstalledViewDto,
  migrateSkillToShared,
  removeUnmanagedSkill,
  type ScannedInstalledEntryDto,
  type SkillClientDto,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import {
  buildLocalEntrySelectionKey,
  isClientSharingCommonDir,
  isManagedRemovable,
  isSharedSkillTarget,
  isUnmanagedDanglingLink,
  type LocalSkillSelectionItem,
  normalizeLocalDirPath,
  resolveClientDirLinkStatus,
  resolveEntryTitle,
} from './local-skills-helpers';

/** Payload passed when migrating a client-local skill to the universal Shared Directory */
export interface MigrateSkillToSharedRequest {
  sourcePath: string;
  targetKind: string;
  targetId: string;
  dirName: string;
  removeSource: boolean;
  cleanupOnly?: boolean;
  forceOverwrite?: boolean;
  isManaged?: boolean;
  installId?: string | null;
  librarySkillId?: string | null;
}

/** Result returned by a Shared Directory migration handler */
export interface MigrateSkillToSharedResult {
  outcome: 'migrated' | 'conflict';
  sharedPath?: string;
  removedSource?: boolean;
  fallbackReason?: string | null;
  conflictExistingFileCount?: number;
  conflictSameContent?: boolean | null;
  shadowingClients?: string[];
}

const READS_GLOBAL_UNIVERSAL_BUILTIN_IDS = new Set([
  'codex',
  'cursor',
  'opencode',
  'gemini-cli',
  'vscode',
  'copilot',
  'cline',
  'kimi',
  'pi',
  'zed',
]);

/** Resolves whether a local client reads the global Universal Directory */
export function resolveClientReadsGlobalUniversal(
  client: ClientInstalledViewDto,
  metadataMap?: ReadonlyMap<string, SkillClientDto>,
): boolean {
  const inline = (client as ClientInstalledViewDto & { readsGlobalUniversal?: boolean })
    .readsGlobalUniversal;
  if (typeof inline === 'boolean') return inline;
  const meta = metadataMap?.get(client.targetId);
  if (meta) return doesClientReadGlobalUniversal(meta);
  return READS_GLOBAL_UNIVERSAL_BUILTIN_IDS.has(client.targetId.trim().toLowerCase());
}

/** Returns true when a local skill entry can be migrated to the universal Shared Directory */
export function canMigrateEntryToShared(
  entry: ScannedInstalledEntryDto,
  client: ClientInstalledViewDto,
  sharedClient: ClientInstalledViewDto | null,
): boolean {
  if (isSharedSkillTarget(client) || isUnmanagedDanglingLink(entry)) return false;
  if (resolveClientDirLinkStatus(client) === 'shared_alias') return false;
  return !isClientSharingCommonDir(client, sharedClient);
}

/** Default migration executor backed by `POST /skills/migrate-to-shared` */
export async function defaultMigrateSkillToShared(
  request: MigrateSkillToSharedRequest,
): Promise<MigrateSkillToSharedResult> {
  const resp = await migrateSkillToShared({
    sourceTargetId: request.targetId,
    dirPath: request.sourcePath,
    skillId: request.librarySkillId ?? null,
    removeSource: request.removeSource,
    cleanupOnly: request.cleanupOnly,
    forceOverwrite: request.forceOverwrite ?? false,
  });
  return {
    outcome: resp.outcome === 'conflict' ? 'conflict' : 'migrated',
    sharedPath: resp.sharedPath,
    removedSource: resp.removedSource,
    conflictSameContent: resp.conflictSameContent ?? null,
    shadowingClients: resp.shadowingClients ?? [],
  };
}

/** Builds a deduplication key for batch adoption matching `(dirName, contentHash || canonicalTargetPath)` */
export function buildAdoptDedupeKey(
  entry: Pick<ScannedInstalledEntryDto, 'dirName' | 'contentHash' | 'linkTarget' | 'path'>,
): string {
  const dirKey = entry.dirName.trim().toLowerCase();
  const content = entry.contentHash.trim();
  if (content) return `${dirKey}\u0000hash:${content}`;
  const targetPath = entry.linkTarget?.trim()
    ? normalizeLocalDirPath(entry.linkTarget)
    : normalizeLocalDirPath(entry.path);
  return `${dirKey}\u0000path:${targetPath}`;
}

export interface DeduplicatedAdoptGroup<T> {
  key: string;
  primary: T;
  items: T[];
}

/** Groups adopt candidates with identical directory name and content hash/path while preserving order */
export function groupAdoptCandidates<T extends { entry: ScannedInstalledEntryDto }>(
  items: readonly T[],
): DeduplicatedAdoptGroup<T>[] {
  const groups: DeduplicatedAdoptGroup<T>[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of items) {
    const key = buildAdoptDedupeKey(item.entry);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      groups[existingIdx]?.items.push(item);
    } else {
      indexByKey.set(key, groups.length);
      groups.push({ key, primary: item, items: [item] });
    }
  }
  return groups;
}

/** Counts deduplicated unique skills represented by a list of adoptable entries */
export function countUniqueAdoptEntries(entries: readonly ScannedInstalledEntryDto[]): number {
  const keys = new Set<string>();
  for (const entry of entries) keys.add(buildAdoptDedupeKey(entry));
  return keys.size;
}

/** Runs single-entry one-step adoption replacing the source directory with a symlink */
export async function adoptSingleLocalEntry(params: {
  entry: ScannedInstalledEntryDto;
  busyPath: string | null;
  t: TranslateFn;
  setBusyPath: (path: string | null) => void;
  onSuccess: () => Promise<void>;
}): Promise<void> {
  const { entry, busyPath, t, setBusyPath, onSuccess } = params;
  if (busyPath) return;
  await runSkillTaskWithToast(
    t('common.operationFailed'),
    async () => {
      const res = await adoptSkills({
        actions: [
          {
            strategy: 'pick_source',
            dirName: entry.dirName,
            chosenPath: entry.path,
            variantNote: null,
            syncOthers: false,
            replaceOriginalWithLink: true,
          },
        ],
      });
      clearPageCache('skills:');
      const adoptedName = res.adopted[0]?.dirName ?? resolveEntryTitle(entry);
      appToast.success(t('skills.local.adoptToastSuccessSingle', { name: adoptedName }));
      await onSuccess();
    },
    (busy) => setBusyPath(busy ? entry.path : null),
  );
}

/** Runs single-entry sync or link repair with busy tracking and localized outcome toast */
export async function runLocalEntryMaintenance(params: {
  entry: ScannedInstalledEntryDto;
  busyPath: string | null;
  run: (installId: string) => Promise<{ fallbackReason?: string | null }>;
  toastKey: 'skills.common.toastSynced' | 'skills.common.toastRepaired';
  t: TranslateFn;
  setBusyPath: (path: string | null) => void;
  onSuccess: () => Promise<void>;
}): Promise<void> {
  const { entry, busyPath, run, toastKey, t, setBusyPath, onSuccess } = params;
  if (!entry.installId || busyPath) return;
  await runSkillTaskWithToast(
    t('common.operationFailed'),
    async () => {
      const res = await run(entry.installId ?? '');
      notifySkillInstallOutcome(
        t(toastKey, { name: resolveEntryTitle(entry) }),
        res.fallbackReason,
        t,
      );
      await onSuccess();
    },
    (busy) => setBusyPath(busy ? entry.path : null),
  );
}

/** Deduplicates target entries by normalized disk path so shared aliases are never deleted twice */
export function dedupeTargetEntriesByPath(
  items: readonly LocalSkillSelectionItem[],
): LocalSkillSelectionItem[] {
  const seen = new Set<string>();
  const unique: LocalSkillSelectionItem[] = [];
  for (const item of items) {
    const pathKey = normalizeLocalDirPath(item.entry.path) || item.entry.path;
    const dedupeKey = `${item.entry.targetId || item.client.targetId}\u0000${pathKey}`;
    if (seen.has(pathKey) && !isManagedRemovable(item.entry)) continue;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!isManagedRemovable(item.entry)) seen.add(pathKey);
    unique.push(item);
  }
  return unique;
}

export interface LocalRemoveConfirmSpec {
  title: string;
  description: string;
  confirmText: string;
  busy: boolean;
  onConfirm: () => Promise<void> | void;
}

/** Builds confirmation dialog copy and handlers for single or bulk local skill removal */
export function resolveLocalRemoveConfirmSpec(params: {
  removeTarget: { entry: ScannedInstalledEntryDto; client: ClientInstalledViewDto } | null;
  bulkRemoveOpen: boolean;
  selectedItems: readonly LocalSkillSelectionItem[];
  activeClient: ClientInstalledViewDto | null;
  removing: boolean;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  onConfirmSingle: () => Promise<void> | void;
  onConfirmBulk: () => Promise<void> | void;
  t: TranslateFn;
}): LocalRemoveConfirmSpec | null {
  const {
    removeTarget,
    bulkRemoveOpen,
    selectedItems,
    activeClient,
    removing,
    getClientLabel,
    onConfirmSingle,
    onConfirmBulk,
    t,
  } = params;

  if (removeTarget) {
    const managed = isManagedRemovable(removeTarget.entry);
    return {
      title: t(managed ? 'skills.local.removeManagedTitle' : 'skills.local.removeUnmanagedTitle', {
        name: resolveEntryTitle(removeTarget.entry),
        client: getClientLabel(removeTarget.client),
      }),
      description: managed
        ? t(
            removeTarget.entry.installMode === 'copy'
              ? 'skills.local.removeManagedDescCopy'
              : 'skills.local.removeManagedDescLink',
          )
        : t('skills.local.removeUnmanagedDesc', { path: removeTarget.entry.path }),
      confirmText: managed ? t('skills.common.remove') : t('skills.common.moveToTrash'),
      busy: removing,
      onConfirm: onConfirmSingle,
    };
  }

  if (!bulkRemoveOpen || selectedItems.length === 0) return null;

  const managedCount = selectedItems.filter(({ entry }) => isManagedRemovable(entry)).length;
  const unmanagedCount = selectedItems.length - managedCount;
  const includesUnmanaged = unmanagedCount > 0;
  const isMixed = managedCount > 0 && unmanagedCount > 0;
  const distinctClients = Array.from(
    new Map(selectedItems.map(({ client }) => [client.targetId, client])).values(),
  );
  const singleClient = distinctClients.length === 1 ? distinctClients[0] : activeClient;

  let title = '';
  if (includesUnmanaged && !isMixed) {
    title = t('skills.local.deleteConfirmTitle', { count: unmanagedCount });
  } else if (distinctClients.length > 1) {
    title = t('skills.local.bulkRemoveMultiClientTitle', {
      count: selectedItems.length,
      clients: distinctClients.length,
    });
  } else if (singleClient) {
    title = t('skills.local.bulkRemoveTitle', {
      count: selectedItems.length,
      client: getClientLabel(singleClient),
    });
  }

  const description = isMixed
    ? t('skills.local.deleteMixedConfirmBody', {
        managed: managedCount,
        unmanaged: unmanagedCount,
      })
    : managedCount > 0
      ? t(
          distinctClients.length > 1
            ? 'skills.local.bulkRemoveDescMultiManaged'
            : 'skills.local.bulkRemoveDescAllManaged',
          { managed: managedCount },
        )
      : t('skills.local.deleteConfirmBody', { count: unmanagedCount });

  return {
    title,
    description,
    confirmText:
      includesUnmanaged && !isMixed
        ? t('skills.common.moveToTrash')
        : isMixed
          ? t('skills.project.bulkRemoveDangerConfirm')
          : t('skills.local.bulkRemoveConfirm'),
    busy: removing,
    onConfirm: onConfirmBulk,
  };
}

/** Uninstalls a managed entry or trashes an unmanaged directory using its owning target metadata */
export async function removeLocalSkillEntry(
  entry: ScannedInstalledEntryDto,
  client: ClientInstalledViewDto,
): Promise<void> {
  if (isManagedRemovable(entry)) {
    await uninstallSkill(entry.librarySkillId, {
      targetKind: entry.targetKind || client.targetKind,
      targetId: entry.targetId || client.targetId,
      targetClientId: entry.targetClientId || null,
    });
    return;
  }
  await removeUnmanagedSkill({ dir: entry.path });
}

/** Removes selected local skill entries sequentially, returning remaining selection keys and error summary */
export async function executeLocalBulkRemove(
  selectedItems: readonly LocalSkillSelectionItem[],
  selectedKeys: ReadonlySet<string>,
): Promise<{
  removedCount: number;
  failedCount: number;
  firstErrorMessage: string | null;
  remainingKeys: Set<string>;
}> {
  let removedCount = 0;
  let firstError: unknown = null;
  const remainingKeys = new Set(selectedKeys);
  for (const { entry, client } of selectedItems) {
    try {
      await removeLocalSkillEntry(entry, client);
      removedCount += 1;
      remainingKeys.delete(buildLocalEntrySelectionKey(client.targetId, entry.path));
    } catch (err: unknown) {
      if (firstError === null) firstError = err;
    }
  }
  return {
    removedCount,
    failedCount: selectedItems.length - removedCount,
    firstErrorMessage: firstError !== null ? getErrorMessage(firstError) : null,
    remainingKeys,
  };
}

/** Computes next selection keys after bulk removal settles in All-Clients or scoped client mode */
export function resolveSelectionAfterBulkRemove(params: {
  failedCount: number;
  remainingKeys: Set<string>;
  isAllClients: boolean;
  selectedGroups: ReadonlyArray<{
    key: string;
    locations: ReadonlyArray<{ client: ClientInstalledViewDto; entry: ScannedInstalledEntryDto }>;
  }>;
}): Set<string> {
  if (params.failedCount === 0) return new Set();
  if (!params.isAllClients) return params.remainingKeys;
  return new Set(
    params.selectedGroups
      .filter((group) =>
        group.locations.some((loc) =>
          params.remainingKeys.has(
            buildLocalEntrySelectionKey(loc.client.targetId, loc.entry.path),
          ),
        ),
      )
      .map((group) => group.key),
  );
}
