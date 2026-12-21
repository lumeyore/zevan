import { formatTime } from '@/lib/format';
import type { TranslateFn } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { formatDirLinkAliasHint } from '@/lib/skill-boundary';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import type { ExternalSkillLocationItem } from '@/pages/skills/library/SkillExternalLocationsTab';

/** Sentinel target ID representing the unified All Clients scope in Local Skills */
export const ALL_LOCAL_CLIENTS_TARGET_ID = '__all__';

/** Unmanaged skill preview payload passed from Local Skills views into SkillDetailView */
export interface ExternalSkillPreviewTarget {
  dirPath: string;
  dirName: string;
  displayName?: string;
  description: string;
  sourceName: string;
  sourceClientId?: string | null;
  sourceRef?: string | null;
  hasLibraryConflict?: boolean;
  librarySkillId?: string | null;
  librarySkillNote?: string | null;
  locations?: readonly ExternalSkillLocationItem[];
  clients?: readonly SkillClientDto[];
}

/** Drift comparison context linking a scanned entry and its owning client directory */
export interface CompareSkillVersionContext {
  entry: ScannedInstalledEntryDto;
  client: ClientInstalledViewDto;
}

/** Active status filter inside Local Skills */
export type LocalSkillFilter = 'all' | 'in_library' | 'not_in_library' | 'attention';

/** Tri-value plus diagnostic directory symlink state for a local client root */
export type ClientDirLinkStatus = 'none' | 'shared_alias' | 'linked' | 'dangling' | 'unknown';

/** Resolves effective symlink/junction status for a client root directory */
export function resolveClientDirLinkStatus(
  client: Pick<ClientInstalledViewDto, 'dirLinkStatus' | 'isDirLink' | 'aliasedToTargetId'>,
): ClientDirLinkStatus {
  const raw = client.dirLinkStatus?.trim();
  if (
    raw === 'none' ||
    raw === 'shared_alias' ||
    raw === 'linked' ||
    raw === 'dangling' ||
    raw === 'unknown'
  ) {
    return raw;
  }
  if (client.isDirLink) {
    return client.aliasedToTargetId === 'shared' ? 'shared_alias' : 'linked';
  }
  return client.aliasedToTargetId
    ? client.aliasedToTargetId === 'shared'
      ? 'shared_alias'
      : 'linked'
    : 'none';
}

/** Contextual action kind supported on a local skill row */
export type LocalSkillRowActionKind = 'sync' | 'repair' | 'compare' | 'import' | null;

/** Entry enriched with an optional external symlink target field when present */
export type LocalSkillEntryView = ScannedInstalledEntryDto & {
  externalTarget?: string | null;
};

/** Resolves external symlink target from linkTarget or legacy externalTarget field */
export function resolveEntryLinkTarget(entry: LocalSkillEntryView): string | null {
  return entry.linkTarget?.trim() || entry.externalTarget?.trim() || null;
}

/** Returns true when a local entry is backed by a library skill and can be uninstalled without trashing files */
export function isManagedRemovable<
  T extends Pick<ScannedInstalledEntryDto, 'isManaged' | 'librarySkillId'>,
>(entry: T): entry is T & { librarySkillId: string } {
  return Boolean(entry.isManaged && entry.librarySkillId);
}

/** Returns true when an unmanaged scanned entry is a broken symlink with no files */
export function isUnmanagedDanglingLink(entry: ScannedInstalledEntryDto): boolean {
  return Boolean(entry.isDanglingLink) && !entry.isManaged;
}

/** Returns true when an unmanaged entry can be imported into the library */
export function isEntryAdoptable(entry: ScannedInstalledEntryDto): boolean {
  return !isEntryInLibrary(entry) && !isUnmanagedDanglingLink(entry);
}

/** Returns true when a scanned target represents the pinned Shared Directory */
export function isSharedSkillTarget(
  client: Pick<ClientInstalledViewDto, 'targetKind' | 'targetId'>,
): boolean {
  return client.targetKind === 'shared' || client.targetId === 'shared';
}

/** Returns true when an entry differs from an existing library skill or another client copy */
export function isEntryConflict(entry: ScannedInstalledEntryDto): boolean {
  return (
    entry.hasLibraryConflict ||
    entry.status === 'conflict' ||
    entry.status === 'conflict_same_client' ||
    entry.status === 'diff_version'
  );
}

/** Returns true when an installed folder is tracked in or matches an identical skill in the central library */
export function isEntryInLibrary(entry: ScannedInstalledEntryDto): boolean {
  if (isEntryConflict(entry) || entry.status === 'unmanaged' || entry.status === 'unimported') {
    return false;
  }
  if (!entry.isManaged && entry.libraryMatchesContent === false) {
    return false;
  }
  return (
    entry.isManaged ||
    entry.libraryMatchesContent === true ||
    (entry.status === 'ok' && Boolean(entry.librarySkillId))
  );
}

/** Returns true when an entry requires sync, symlink repair, dangling cleanup, or comparison */
export function isEntryNeedsAttention(entry: ScannedInstalledEntryDto): boolean {
  return (
    entry.status === 'stale' ||
    entry.status === 'broken' ||
    isEntryConflict(entry) ||
    Boolean(entry.isDanglingLink)
  );
}

/** Normalizes a local skill directory path for cross-platform equality checks */
export function normalizeLocalDirPath(path: string | null | undefined): string {
  const trimmed = (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^[A-Za-z]:(?:\/|$)|^\/\//.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** Splits client directory views into pinned Shared Directory and remaining clients (non-empty first, 0-skill last) */
export function splitLocalClients(clients: readonly ClientInstalledViewDto[]): {
  sharedClient: ClientInstalledViewDto | null;
  otherClients: ClientInstalledViewDto[];
} {
  let sharedClient: ClientInstalledViewDto | null = null;
  const populated: ClientInstalledViewDto[] = [];
  const empty: ClientInstalledViewDto[] = [];
  for (const client of clients) {
    if (!sharedClient && isSharedSkillTarget(client)) {
      sharedClient = client;
    } else if (client.entries.length > 0) {
      populated.push(client);
    } else {
      empty.push(client);
    }
  }
  return { sharedClient, otherClients: [...populated, ...empty] };
}

/** Returns true when a non-shared client resolves to the same directory as the universal Shared Directory */
export function isClientSharingCommonDir(
  client: ClientInstalledViewDto,
  sharedClient: ClientInstalledViewDto | null,
): boolean {
  if (isSharedSkillTarget(client)) return false;
  if (client.aliasedToTargetId === 'shared') return true;
  const clientPath = normalizeLocalDirPath(client.rootDir);
  if (!clientPath) return false;
  const sharedPath = normalizeLocalDirPath(sharedClient?.rootDir);
  if (sharedPath) return clientPath === sharedPath;
  return clientPath.endsWith('/.agents/skills');
}

function resolveCanonicalTargetId(
  client: Pick<ClientInstalledViewDto, 'targetId' | 'aliasedToTargetId'>,
): string {
  return (client.aliasedToTargetId?.trim() || client.targetId.trim()).toLowerCase();
}

/** Lists other distinct local directories that contain a skill with the same directory name */
export function findDuplicateClientLabels(
  entry: Pick<ScannedInstalledEntryDto, 'dirName'>,
  currentClient: ClientInstalledViewDto,
  allClients: readonly ClientInstalledViewDto[],
  getClientLabel: (client: ClientInstalledViewDto) => string,
): string[] {
  const needle = entry.dirName.trim().toLowerCase();
  if (!needle) return [];
  const rootByTargetId = new Map<string, string>();
  for (const client of allClients) {
    const normalizedRoot = normalizeLocalDirPath(client.rootDir);
    if (normalizedRoot) rootByTargetId.set(client.targetId.trim().toLowerCase(), normalizedRoot);
  }
  const seenTargets = new Set<string>();
  const seenRoots = new Set<string>();
  const markSeen = (client: ClientInstalledViewDto) => {
    const ownId = client.targetId.trim().toLowerCase();
    const canonicalId = resolveCanonicalTargetId(client);
    if (ownId) seenTargets.add(ownId);
    if (canonicalId) seenTargets.add(canonicalId);
    const root = normalizeLocalDirPath(client.rootDir);
    if (root) seenRoots.add(root);
    const canonicalRoot = canonicalId ? rootByTargetId.get(canonicalId) : undefined;
    if (canonicalRoot) seenRoots.add(canonicalRoot);
  };
  markSeen(currentClient);

  const labels: string[] = [];
  const seenLabels = new Set<string>();
  for (const other of allClients) {
    const otherId = other.targetId.trim().toLowerCase();
    const otherCanonical = resolveCanonicalTargetId(other);
    if (
      (otherId && seenTargets.has(otherId)) ||
      (otherCanonical && seenTargets.has(otherCanonical))
    ) {
      continue;
    }
    const otherRoot = normalizeLocalDirPath(other.rootDir);
    const otherCanonicalRoot = otherCanonical ? rootByTargetId.get(otherCanonical) : undefined;
    if (
      (otherRoot && seenRoots.has(otherRoot)) ||
      (otherCanonicalRoot && seenRoots.has(otherCanonicalRoot))
    ) {
      continue;
    }
    if (!other.entries.some((item) => item.dirName.trim().toLowerCase() === needle)) continue;
    markSeen(other);
    const label = getClientLabel(other);
    if (label && !seenLabels.has(label)) {
      seenLabels.add(label);
      labels.push(label);
    }
  }
  return labels;
}

/** Matches a local entry against a lowercased search needle */
export function matchesLocalSearch(entry: ScannedInstalledEntryDto, needle: string): boolean {
  if (!needle) return true;
  return (
    entry.dirName.toLowerCase().includes(needle) ||
    entry.displayName.toLowerCase().includes(needle) ||
    entry.description.toLowerCase().includes(needle)
  );
}

/** Evaluates whether an entry matches the active status chip filter */
export function matchesLocalFilter(
  entry: ScannedInstalledEntryDto,
  filter: LocalSkillFilter,
): boolean {
  switch (filter) {
    case 'in_library':
      return isEntryInLibrary(entry);
    case 'not_in_library':
      return !isEntryInLibrary(entry);
    case 'attention':
      return isEntryNeedsAttention(entry);
    case 'all':
      return true;
  }
}

export interface CrossClientSearchHit {
  client: ClientInstalledViewDto;
  entry: ScannedInstalledEntryDto;
}

export type LocalSkillSelectionItem = CrossClientSearchHit;

/** Builds a collision-free selection key scoped to both target client ID and disk path */
export function buildLocalEntrySelectionKey(targetId: string, entryPath: string): string {
  return `${targetId}\u0000${entryPath}`;
}

/** Resolves the alert dot severity for a client target row (`error` > `warning` > `none`) */
export function resolveClientAttentionLevel(
  entries: readonly ScannedInstalledEntryDto[],
): 'none' | 'warning' | 'error' {
  let hasWarning = false;
  for (const entry of entries) {
    if (entry.status === 'broken' || entry.status === 'conflict_same_client') {
      return 'error';
    }
    if (isEntryNeedsAttention(entry)) {
      hasWarning = true;
    }
  }
  return hasWarning ? 'warning' : 'none';
}

/** Resolves the primary display name for an entry (`dirName` first, falling back to `displayName`) */
export function resolveEntryTitle(entry: ScannedInstalledEntryDto): string {
  return entry.dirName.trim() || entry.displayName.trim();
}

/** Formats an entry's updatedAt timestamp or fallback mtimeSecs into compact locale text */
export function formatLocalUpdatedAt(
  entry: Pick<ScannedInstalledEntryDto, 'updatedAt' | 'mtimeSecs'>,
  locale?: ResolvedLanguage,
): string {
  const raw = entry.updatedAt?.trim();
  if (raw) {
    const parsedMs = Date.parse(raw);
    if (Number.isFinite(parsedMs)) {
      return formatTime(Math.floor(parsedMs / 1000), locale);
    }
    return raw;
  }
  return formatTime(entry.mtimeSecs > 0 ? entry.mtimeSecs : null, locale);
}

/** Collects unique physical locations across scanned clients for an unmanaged skill preview */
export function buildExternalLocationsFromEntries(
  locations: ReadonlyArray<{
    client: ClientInstalledViewDto;
    entry: ScannedInstalledEntryDto;
    clientLabel: string;
    isShared: boolean;
  }>,
  fallbackEntry: ScannedInstalledEntryDto,
  fallbackClient: ClientInstalledViewDto,
  fallbackLabel: string,
): ExternalSkillLocationItem[] {
  const source =
    locations.length > 0
      ? locations
      : [
          {
            client: fallbackClient,
            entry: fallbackEntry,
            clientLabel: fallbackLabel,
            isShared: isSharedSkillTarget(fallbackClient),
          },
        ];
  const seenPaths = new Set<string>();
  const result: ExternalSkillLocationItem[] = [];
  for (const item of source) {
    const normPath = normalizeLocalDirPath(item.entry.path);
    if (normPath && seenPaths.has(normPath)) continue;
    if (normPath) seenPaths.add(normPath);
    result.push({
      targetId: item.client.targetId,
      targetKind: item.client.targetKind,
      targetName: item.clientLabel,
      iconId: item.client.iconId || item.entry.iconId || item.client.targetId,
      path: item.entry.path,
      canonicalPath: item.entry.canonicalPath ?? null,
      isLink: item.entry.isLink,
      isDanglingLink: item.entry.isDanglingLink,
      linkTarget: resolveEntryLinkTarget(item.entry),
      contentHash: item.entry.contentHash,
      status: item.entry.status,
      isManaged: item.entry.isManaged,
      installId: item.entry.installId ?? null,
      installMode: item.entry.installMode ?? null,
      librarySkillId: item.entry.librarySkillId ?? null,
      librarySkillNote: item.entry.librarySkillNote ?? null,
      hasLibraryConflict: isEntryConflict(item.entry),
      sourceClientId: item.isShared
        ? null
        : item.client.targetId || item.entry.targetClientId || null,
    });
  }
  return result;
}

/** Builds an external read-only Skill Detail preview payload from a scanned local entry */
export function buildExternalSkillPreviewTarget(
  entry: ScannedInstalledEntryDto,
  client: ClientInstalledViewDto,
  sourceName: string,
  sourceRef?: string | null,
  locations?: readonly ExternalSkillLocationItem[],
  clients?: readonly SkillClientDto[],
): ExternalSkillPreviewTarget {
  const title = resolveEntryTitle(entry);
  const trimmedDisplay = entry.displayName.trim();
  return {
    dirPath: entry.path,
    dirName: title,
    ...(trimmedDisplay && trimmedDisplay !== title ? { displayName: trimmedDisplay } : {}),
    description: entry.description,
    sourceName,
    sourceClientId: isSharedSkillTarget(client)
      ? null
      : client.targetId || entry.targetClientId || null,
    ...(sourceRef ? { sourceRef } : {}),
    ...(isEntryConflict(entry)
      ? {
          hasLibraryConflict: true,
          librarySkillId: entry.librarySkillId ?? null,
          librarySkillNote: entry.librarySkillNote ?? null,
        }
      : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
    ...(clients && clients.length > 0 ? { clients } : {}),
  };
}

/** Resolves localized symlink/junction tooltip copy for an active local client directory */
export function resolveActiveDirLinkTooltip(
  activeClient: ClientInstalledViewDto | null,
  clients: readonly ClientInstalledViewDto[],
  dirLinkStatus: ClientDirLinkStatus,
  t: TranslateFn,
): string | null {
  if (!activeClient || dirLinkStatus === 'none') return null;
  if (dirLinkStatus === 'dangling') return t('skills.local.dirLinkDanglingTip');
  if (dirLinkStatus === 'unknown') return t('skills.local.dirLinkUnknownTip');
  return formatDirLinkAliasHint(activeClient.aliasedToTargetId, clients, t);
}
