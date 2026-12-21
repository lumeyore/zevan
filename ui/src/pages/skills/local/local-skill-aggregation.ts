import { doesClientReadGlobalUniversal } from '@/lib/skill-boundary';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import { canMigrateEntryToShared, resolveClientReadsGlobalUniversal } from './local-skill-actions';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  buildExternalLocationsFromEntries,
  buildExternalSkillPreviewTarget,
  type ExternalSkillPreviewTarget,
  isClientSharingCommonDir,
  isEntryConflict,
  isEntryInLibrary,
  isEntryNeedsAttention,
  isSharedSkillTarget,
  isUnmanagedDanglingLink,
  type LocalSkillFilter,
  type LocalSkillSelectionItem,
  matchesLocalFilter,
  matchesLocalSearch,
  normalizeLocalDirPath,
  resolveClientDirLinkStatus,
  resolveEntryTitle,
} from './local-skills-helpers';

/** Physical aggregation state across clients sharing a skill directory name */
export type LocalSkillAggregationKind =
  | 'single'
  | 'same_source'
  | 'identical_copies'
  | 'diff_versions';

/** One physical or client-scoped location participating in an aggregated skill group */
export interface AggregatedSkillLocation {
  client: ClientInstalledViewDto;
  entry: ScannedInstalledEntryDto;
  clientLabel: string;
  isShared: boolean;
  readsGlobalUniversal: boolean;
}

/** Deduplicated All-Clients row representing 1..N client locations with a shared skill name */
export interface AggregatedLocalSkillGroup {
  key: string;
  dirName: string;
  title: string;
  description: string;
  kind: LocalSkillAggregationKind;
  locations: AggregatedSkillLocation[];
  primary: AggregatedSkillLocation;
  inLibrary: boolean;
  distinctVersionCount: number;
  librarySkillId: string | null;
  librarySkillNote: string | null;
  hasUniversalLocation: boolean;
}

/** Normalized skill lookup key matching backend directory grouping semantics */
export function buildSkillGroupKey(
  entry: Pick<ScannedInstalledEntryDto, 'dirName' | 'displayName'>,
): string {
  return (entry.dirName || entry.displayName).trim().toLowerCase();
}

/** Returns true when a branch entry is linked/matched in library with matching content */
export function isBranchMatchingLibrary(entry: ScannedInstalledEntryDto): boolean {
  if (isUnmanagedDanglingLink(entry) || entry.status === 'broken' || entry.status === 'stale') {
    return false;
  }
  if (entry.libraryMatchesContent === false || isEntryConflict(entry)) {
    return false;
  }
  return isEntryInLibrary(entry);
}

/** Returns true when a branch differs from an associated library skill */
export function hasBranchLibraryDiff(
  entry: ScannedInstalledEntryDto,
  groupLibrarySkillId: string | null,
): boolean {
  if (isUnmanagedDanglingLink(entry) || isBranchMatchingLibrary(entry)) return false;
  if (entry.libraryMatchesContent === false) return true;
  if (entry.librarySkillId && isEntryConflict(entry)) return true;
  if (entry.librarySkillId && entry.status === 'stale') return true;
  return Boolean(groupLibrarySkillId);
}

function classifySkillGroup(locations: readonly AggregatedSkillLocation[]): {
  kind: LocalSkillAggregationKind;
  distinctVersionCount: number;
} {
  if (locations.length <= 1) {
    return { kind: 'single', distinctVersionCount: 1 };
  }
  const nonEmptyHashes = new Set<string>();
  const canonPaths = new Set<string>();
  let allHaveCanonPath = true;

  for (const loc of locations) {
    const hash = loc.entry.contentHash.trim();
    if (hash) nonEmptyHashes.add(hash);
    const canon = normalizeLocalDirPath(loc.entry.canonicalPath);
    if (canon) canonPaths.add(canon);
    else allHaveCanonPath = false;
  }

  if (nonEmptyHashes.size >= 2) {
    return { kind: 'diff_versions', distinctVersionCount: nonEmptyHashes.size };
  }
  if (allHaveCanonPath && canonPaths.size === 1) {
    return { kind: 'same_source', distinctVersionCount: 1 };
  }
  return { kind: 'identical_copies', distinctVersionCount: 1 };
}

/** Aggregates local skill entries across all clients into 3-case deduplicated skill groups */
export function aggregateLocalSkillGroups(params: {
  orderedClients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}): AggregatedLocalSkillGroup[] {
  const { orderedClients, sharedClient, getClientLabel, metadataMap } = params;
  const buckets = new Map<string, AggregatedSkillLocation[]>();
  const orderedKeys: string[] = [];

  for (const client of orderedClients) {
    const isShared = isSharedSkillTarget(client);
    const clientLabel = getClientLabel(client);
    const readsGlobalUniversal = resolveClientReadsGlobalUniversal(client, metadataMap);
    for (const entry of client.entries) {
      const key = buildSkillGroupKey(entry);
      if (!key) continue;
      const loc: AggregatedSkillLocation = {
        client,
        entry,
        clientLabel,
        isShared,
        readsGlobalUniversal,
      };
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.push(loc);
      } else {
        buckets.set(key, [loc]);
        orderedKeys.push(key);
      }
    }
  }

  return orderedKeys.map((key) => {
    const rawLocations = buckets.get(key) ?? [];
    // Keep Universal Dir first when present, preserving client scan order otherwise
    const locations = [...rawLocations].sort((a, b) => Number(b.isShared) - Number(a.isShared));
    const { kind, distinctVersionCount } = classifySkillGroup(locations);
    const primary =
      locations.find((loc) => loc.isShared) ??
      locations.find((loc) => isBranchMatchingLibrary(loc.entry)) ??
      locations[0];
    const libraryLoc =
      locations.find((loc) => loc.entry.librarySkillId && isBranchMatchingLibrary(loc.entry)) ??
      locations.find((loc) => Boolean(loc.entry.librarySkillId));
    const description =
      primary.entry.description.trim() ||
      locations.find((loc) => loc.entry.description.trim())?.entry.description.trim() ||
      '';
    const hasConflict = locations.some(
      (loc) => isEntryConflict(loc.entry) || loc.entry.libraryMatchesContent === false,
    );
    const inLibrary =
      kind === 'diff_versions'
        ? locations.every((loc) => isBranchMatchingLibrary(loc.entry))
        : !hasConflict && locations.some((loc) => isEntryInLibrary(loc.entry));
    const hasUniversalLocation = locations.some(
      (loc) =>
        loc.isShared ||
        isClientSharingCommonDir(loc.client, sharedClient) ||
        resolveClientDirLinkStatus(loc.client) === 'shared_alias',
    );

    return {
      key,
      dirName: primary.entry.dirName,
      title: resolveEntryTitle(primary.entry),
      description,
      kind,
      locations,
      primary,
      inLibrary,
      distinctVersionCount,
      librarySkillId: libraryLoc?.entry.librarySkillId ?? null,
      librarySkillNote: libraryLoc?.entry.librarySkillNote ?? null,
      hasUniversalLocation,
    };
  });
}

/** Evaluates whether an aggregated group matches search query and status filter */
export function matchesAggregatedSkillGroup(
  group: AggregatedLocalSkillGroup,
  needle: string,
  filter: LocalSkillFilter,
): boolean {
  if (needle && !group.locations.some((loc) => matchesLocalSearch(loc.entry, needle))) {
    return false;
  }
  switch (filter) {
    case 'in_library':
      return group.inLibrary;
    case 'not_in_library':
      return !group.inLibrary;
    case 'attention':
      return (
        group.kind === 'diff_versions' ||
        group.locations.some((loc) => isEntryNeedsAttention(loc.entry))
      );
    case 'all':
      return true;
  }
}

/** Resolves the target entry+client to pass into SkillVersionCompareModal for a diff_versions group */
export function resolveCompareContextForGroup(
  group: AggregatedLocalSkillGroup,
): { entry: ScannedInstalledEntryDto; client: ClientInstalledViewDto } | null {
  if (!group.librarySkillId) return null;
  const directDrift = group.locations.find(
    (loc) =>
      Boolean(loc.entry.librarySkillId) &&
      (loc.entry.libraryMatchesContent === false ||
        isEntryConflict(loc.entry) ||
        loc.entry.status === 'stale'),
  );
  if (directDrift) {
    return { entry: directDrift.entry, client: directDrift.client };
  }
  const unlinkedBranch = group.locations.find((loc) => !isBranchMatchingLibrary(loc.entry));
  if (unlinkedBranch) {
    return {
      entry: {
        ...unlinkedBranch.entry,
        librarySkillId: group.librarySkillId,
        librarySkillNote: group.librarySkillNote,
      },
      client: unlinkedBranch.client,
    };
  }
  const fallback = group.locations.find((loc) => Boolean(loc.entry.librarySkillId));
  return fallback ? { entry: fallback.entry, client: fallback.client } : null;
}

/** Finds first two differing-hash branches in a diff_versions group for direct dir comparison */
export function resolveTwoDifferingBranches(
  group: AggregatedLocalSkillGroup,
): [AggregatedSkillLocation, AggregatedSkillLocation] | null {
  if (group.locations.length < 2) return null;
  const first = group.locations[0];
  const firstHash = first.entry.contentHash.trim();
  const second = group.locations.find((loc, idx) => {
    if (idx === 0) return false;
    const h = loc.entry.contentHash.trim();
    return Boolean(firstHash && h && h !== firstHash);
  });
  return second ? [first, second] : null;
}

/** Lists other readsGlobalUniversal client labels that hold a differing-content same-name skill */
export function findShadowingClientLabels(params: {
  targetEntry: ScannedInstalledEntryDto;
  targetClient: ClientInstalledViewDto;
  allClients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}): string[] {
  const { targetEntry, targetClient, allClients, sharedClient, getClientLabel, metadataMap } =
    params;
  const needle = buildSkillGroupKey(targetEntry);
  const targetHash = targetEntry.contentHash.trim();
  if (!needle) return [];

  const targetRoot = normalizeLocalDirPath(targetClient.rootDir);
  const labels: string[] = [];
  const seen = new Set<string>();

  for (const client of allClients) {
    if (isSharedSkillTarget(client) || client.targetId === targetClient.targetId) continue;
    if (isClientSharingCommonDir(client, sharedClient)) continue;
    if (resolveClientDirLinkStatus(client) === 'shared_alias') continue;
    if (targetRoot && normalizeLocalDirPath(client.rootDir) === targetRoot) continue;
    if (!resolveClientReadsGlobalUniversal(client, metadataMap)) continue;

    const sameNameEntries = client.entries.filter((e) => buildSkillGroupKey(e) === needle);
    const hasDifferingCopy = sameNameEntries.some((e) => {
      if (isUnmanagedDanglingLink(e)) return false;
      const hash = e.contentHash.trim();
      return Boolean(targetHash && hash && hash !== targetHash);
    });
    if (!hasDifferingCopy) continue;

    const label = getClientLabel(client);
    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }

  return labels;
}

/** Finds a migratable location in an aggregated group, respecting Universal Dir duplicate rules */
export function resolveMigratableLocationForGroup(
  group: AggregatedLocalSkillGroup,
  sharedClient: ClientInstalledViewDto | null,
): AggregatedSkillLocation | null {
  if (group.kind === 'diff_versions') return null;
  const migratable = group.locations.filter((loc) =>
    canMigrateEntryToShared(loc.entry, loc.client, sharedClient),
  );
  if (migratable.length === 0) return null;
  if (group.hasUniversalLocation) {
    // Only allow migration when a universal-reading client still has a standalone duplicate to clean
    return migratable.find((loc) => loc.readsGlobalUniversal) ?? null;
  }
  return migratable.find((loc) => loc.readsGlobalUniversal) ?? migratable[0];
}

export interface BatchMigrateSkillUnit {
  dirName: string;
  title: string;
  primarySource: AggregatedSkillLocation;
  extraSupportedCopies: AggregatedSkillLocation[];
  hasUniversalIdentical: boolean;
  unsupportedLabels: string[];
  supportedLabels: string[];
  shadowingLabels: string[];
}

export interface BatchMigratePlan {
  totalSelected: number;
  movable: BatchMigrateSkillUnit[];
  skippedConflictNames: string[];
  skippedAlreadyCleanCount: number;
  skippedDanglingCount: number;
  supportedClientLabels: string[];
  unsupportedClientLabels: string[];
  shadowingClientLabels: string[];
}

function appendUniqueLabels(target: string[], seen: Set<string>, items: readonly string[]) {
  for (const label of items) {
    if (label && !seen.has(label)) {
      seen.add(label);
      target.push(label);
    }
  }
}

function isEntryDivergedFromLibrary(entry: ScannedInstalledEntryDto): boolean {
  if (isUnmanagedDanglingLink(entry)) return false;
  return (
    (Boolean(entry.librarySkillId) && !isBranchMatchingLibrary(entry)) ||
    entry.status === 'conflict' ||
    entry.status === 'stale' ||
    isEntryConflict(entry) ||
    entry.libraryMatchesContent === false
  );
}

function hasCrossClientDiffInSingleMode(
  entry: ScannedInstalledEntryDto,
  allClients: readonly ClientInstalledViewDto[],
  sharedClient: ClientInstalledViewDto | null,
): boolean {
  const needle = buildSkillGroupKey(entry);
  const hash = entry.contentHash.trim();
  if (!needle || !hash) return true;
  if (sharedClient) {
    const sharedMatch = sharedClient.entries.find((e) => buildSkillGroupKey(e) === needle);
    if (
      sharedMatch &&
      (isUnmanagedDanglingLink(sharedMatch) ||
        sharedMatch.contentHash.trim() !== hash ||
        isEntryDivergedFromLibrary(sharedMatch))
    )
      return true;
  }
  const hashes = new Set<string>([hash]);
  for (const client of allClients) {
    for (const item of client.entries) {
      if (buildSkillGroupKey(item) !== needle || isUnmanagedDanglingLink(item)) continue;
      const h = item.contentHash.trim();
      if (h) hashes.add(h);
    }
  }
  return hashes.size >= 2;
}

/** Builds a safe batch Universal Dir migration plan categorizing movable, skipped, supported, and unsupported items */
export function buildBatchMigratePlan(params: {
  isAllClients: boolean;
  selectedGroups: readonly AggregatedLocalSkillGroup[];
  selectedItems: readonly LocalSkillSelectionItem[];
  allClients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}): BatchMigratePlan {
  const {
    isAllClients,
    selectedGroups,
    selectedItems,
    allClients,
    sharedClient,
    getClientLabel,
    metadataMap,
  } = params;

  const movable: BatchMigrateSkillUnit[] = [];
  const skippedConflictNames: string[] = [];
  let skippedAlreadyCleanCount = 0;
  let skippedDanglingCount = 0;
  const supportedClientLabels: string[] = [];
  const supportedSeen = new Set<string>();
  const unsupportedClientLabels: string[] = [];
  const unsupportedSeen = new Set<string>();
  const shadowingClientLabels: string[] = [];
  const shadowingSeen = new Set<string>();

  if (isAllClients) {
    for (const group of selectedGroups) {
      if (group.kind === 'diff_versions') {
        skippedConflictNames.push(group.title);
        continue;
      }
      if (group.locations.every((loc) => isUnmanagedDanglingLink(loc.entry))) {
        skippedDanglingCount += 1;
        continue;
      }
      const migratable = group.locations.filter((loc) =>
        canMigrateEntryToShared(loc.entry, loc.client, sharedClient),
      );
      if (migratable.length === 0) {
        skippedAlreadyCleanCount += 1;
        continue;
      }
      const supportedLocs = migratable.filter((loc) => loc.readsGlobalUniversal);
      const unsupportedLocs = migratable.filter((loc) => !loc.readsGlobalUniversal);
      if (group.hasUniversalLocation && supportedLocs.length === 0) {
        skippedAlreadyCleanCount += 1;
        continue;
      }
      if (
        group.locations.some(
          (loc) =>
            isEntryDivergedFromLibrary(loc.entry) ||
            !loc.entry.contentHash.trim() ||
            isUnmanagedDanglingLink(loc.entry),
        )
      ) {
        skippedConflictNames.push(group.title);
        continue;
      }
      const primarySource = supportedLocs[0] ?? unsupportedLocs[0];
      const extraSupportedCopies = supportedLocs.filter((loc) => loc !== primarySource);
      const unitSupportedLabels = supportedLocs.map((loc) => loc.clientLabel);
      const unitUnsupportedLabels = unsupportedLocs.map((loc) => loc.clientLabel);
      const unitShadowing = findShadowingClientLabels({
        targetEntry: primarySource.entry,
        targetClient: primarySource.client,
        allClients,
        sharedClient,
        getClientLabel,
        metadataMap,
      });

      appendUniqueLabels(supportedClientLabels, supportedSeen, unitSupportedLabels);
      appendUniqueLabels(unsupportedClientLabels, unsupportedSeen, unitUnsupportedLabels);
      appendUniqueLabels(shadowingClientLabels, shadowingSeen, unitShadowing);

      movable.push({
        dirName: group.dirName,
        title: group.title,
        primarySource,
        extraSupportedCopies,
        hasUniversalIdentical: group.locations.some(
          (loc) =>
            loc.isShared && loc.entry.contentHash.trim() === primarySource.entry.contentHash.trim(),
        ),
        supportedLabels: unitSupportedLabels,
        unsupportedLabels: unitUnsupportedLabels,
        shadowingLabels: unitShadowing,
      });
    }
    return {
      totalSelected: selectedGroups.length,
      movable,
      skippedConflictNames,
      skippedAlreadyCleanCount,
      skippedDanglingCount,
      supportedClientLabels,
      unsupportedClientLabels,
      shadowingClientLabels,
    };
  }

  for (const { client, entry } of selectedItems) {
    const title = resolveEntryTitle(entry);
    if (isUnmanagedDanglingLink(entry)) {
      skippedDanglingCount += 1;
      continue;
    }
    if (!canMigrateEntryToShared(entry, client, sharedClient)) {
      skippedAlreadyCleanCount += 1;
      continue;
    }
    if (
      hasCrossClientDiffInSingleMode(entry, allClients, sharedClient) ||
      isEntryDivergedFromLibrary(entry)
    ) {
      skippedConflictNames.push(title);
      continue;
    }
    const clientLabel = getClientLabel(client);
    const readsGlobalUniversal = resolveClientReadsGlobalUniversal(client, metadataMap);
    const primarySource: AggregatedSkillLocation = {
      client,
      entry,
      clientLabel,
      isShared: false,
      readsGlobalUniversal,
    };
    const needle = buildSkillGroupKey(entry);
    const hasUniversalIdentical = Boolean(
      sharedClient?.entries.some(
        (e) =>
          buildSkillGroupKey(e) === needle &&
          !isUnmanagedDanglingLink(e) &&
          e.contentHash.trim() === entry.contentHash.trim(),
      ),
    );
    const unitShadowing = findShadowingClientLabels({
      targetEntry: entry,
      targetClient: client,
      allClients,
      sharedClient,
      getClientLabel,
      metadataMap,
    });
    const unitSupported = readsGlobalUniversal ? [clientLabel] : [];
    const unitUnsupported = readsGlobalUniversal ? [] : [clientLabel];

    appendUniqueLabels(supportedClientLabels, supportedSeen, unitSupported);
    appendUniqueLabels(unsupportedClientLabels, unsupportedSeen, unitUnsupported);
    appendUniqueLabels(shadowingClientLabels, shadowingSeen, unitShadowing);

    movable.push({
      dirName: entry.dirName,
      title,
      primarySource,
      extraSupportedCopies: [],
      hasUniversalIdentical,
      supportedLabels: unitSupported,
      unsupportedLabels: unitUnsupported,
      shadowingLabels: unitShadowing,
    });
  }

  return {
    totalSelected: selectedItems.length,
    movable,
    skippedConflictNames,
    skippedAlreadyCleanCount,
    skippedDanglingCount,
    supportedClientLabels,
    unsupportedClientLabels,
    shadowingClientLabels,
  };
}

/** Derives unified All-Clients aggregated groups, single-client flat items, and search counts */
export function deriveLocalScopeViewState(params: {
  clients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  otherClients: readonly ClientInstalledViewDto[];
  activeTargetId: string | null;
  trimmedQuery: string;
  filter: LocalSkillFilter;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}): {
  isAllClients: boolean;
  isSearching: boolean;
  activeClient: ClientInstalledViewDto | null;
  allUniqueTotalCount: number;
  allUniqueMatchedCount: number;
  searchMatchCounts: Map<string, number>;
  allGroupByKey: Map<string, AggregatedLocalSkillGroup>;
  allGroups: AggregatedLocalSkillGroup[];
  visibleGroups: AggregatedLocalSkillGroup[];
  visibleItems: LocalSkillSelectionItem[];
  sharedSkillKeys: Set<string>;
} {
  const {
    clients,
    sharedClient,
    otherClients,
    activeTargetId,
    trimmedQuery,
    filter,
    getClientLabel,
    metadataMap,
  } = params;
  const needle = trimmedQuery.toLowerCase();
  const isSearching = needle.length > 0;
  const isAllClients = activeTargetId === null || activeTargetId === ALL_LOCAL_CLIENTS_TARGET_ID;
  const orderedClients = sharedClient ? [sharedClient, ...otherClients] : [...otherClients];

  const allGroups = aggregateLocalSkillGroups({
    orderedClients,
    sharedClient,
    getClientLabel,
    metadataMap,
  });

  const searchMatchCounts = new Map<string, number>();
  for (const client of orderedClients) {
    if (!isSearching) {
      searchMatchCounts.set(client.targetId, client.entries.length);
      continue;
    }
    let matched = 0;
    for (const entry of client.entries) {
      if (matchesLocalSearch(entry, needle)) matched += 1;
    }
    searchMatchCounts.set(client.targetId, matched);
  }

  const allUniqueMatchedCount = isSearching
    ? allGroups.filter((group) => matchesAggregatedSkillGroup(group, needle, 'all')).length
    : allGroups.length;

  const activeClient = isAllClients
    ? null
    : (clients.find((item) => item.targetId === activeTargetId) ?? null);

  const visibleGroups = isAllClients
    ? allGroups.filter((group) => matchesAggregatedSkillGroup(group, needle, filter))
    : [];

  const visibleItems: LocalSkillSelectionItem[] = activeClient
    ? activeClient.entries
        .filter((entry) => matchesLocalSearch(entry, needle) && matchesLocalFilter(entry, filter))
        .map((entry) => ({ client: activeClient, entry }))
    : [];

  const sharedSkillKeys = new Set<string>();
  if (sharedClient) {
    for (const entry of sharedClient.entries) {
      const key = buildSkillGroupKey(entry);
      if (key) sharedSkillKeys.add(key);
    }
  }

  const allGroupByKey = new Map<string, AggregatedLocalSkillGroup>();
  for (const group of allGroups) {
    allGroupByKey.set(group.key, group);
  }

  return {
    isAllClients: isAllClients || activeClient === null,
    isSearching,
    activeClient,
    allUniqueTotalCount: allGroups.length,
    allUniqueMatchedCount,
    searchMatchCounts,
    allGroupByKey,
    allGroups,
    visibleGroups,
    visibleItems,
    sharedSkillKeys,
  };
}

/** Builds an external preview target enriched with cross-client physical locations from scanned groups */
export function resolveExternalPreviewForLocalEntry(params: {
  entry: ScannedInstalledEntryDto;
  client: ClientInstalledViewDto;
  clientLabel: string;
  sourceRef?: string | null;
  allGroupByKey: ReadonlyMap<string, AggregatedLocalSkillGroup>;
  clients: readonly SkillClientDto[];
}): ExternalSkillPreviewTarget {
  const { entry, client, clientLabel, sourceRef, allGroupByKey, clients } = params;
  const group = allGroupByKey.get(buildSkillGroupKey(entry));
  const locations = buildExternalLocationsFromEntries(
    group?.locations ?? [],
    entry,
    client,
    clientLabel,
  );
  return buildExternalSkillPreviewTarget(entry, client, clientLabel, sourceRef, locations, clients);
}

/** Builds MigrateToSharedTarget descriptor with universal-dir flag and shadowing client labels */
export function buildMigrateTargetWithShadowing(params: {
  entry: ScannedInstalledEntryDto;
  client: ClientInstalledViewDto;
  allClients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}) {
  const { entry, client, allClients, sharedClient, getClientLabel, metadataMap } = params;
  const readsGlobalUniversal = resolveClientReadsGlobalUniversal(client, metadataMap);
  const meta = metadataMap?.get(client.targetId);
  const effectiveUniversal = meta ? doesClientReadGlobalUniversal(meta) : readsGlobalUniversal;
  const shadowingClientLabels = findShadowingClientLabels({
    targetEntry: entry,
    targetClient: client,
    allClients,
    sharedClient,
    getClientLabel,
    metadataMap,
  });
  return {
    entry,
    client,
    clientLabel: getClientLabel(client),
    readsGlobalUniversal: effectiveUniversal,
    shadowingClientLabels,
  };
}
