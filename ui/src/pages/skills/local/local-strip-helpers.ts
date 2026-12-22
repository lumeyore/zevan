import type { SkillAgentStripTarget, SkillClientInstallStatus } from '@/components/skills';
import { doesClientReadGlobalUniversal } from '@/lib/skill-boundary';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
  SkillSummaryDto,
} from '@/lib/skills-api';
import {
  clientSharesUniversalDir,
  findSharedTarget,
  SHARED_TARGET_ID,
} from '@/pages/skills/library/skill-helpers';
import type { RepoGroupStripState } from '@/pages/skills/library/skill-repo-groups';
import { resolveClientReadsGlobalUniversal } from './local-skill-actions';
import type { AggregatedLocalSkillGroup, AggregatedSkillLocation } from './local-skill-aggregation';
import {
  isEntryConflict,
  isEntryInLibrary,
  isManagedRemovable,
  isSharedSkillTarget,
  isUnmanagedDanglingLink,
  normalizeLocalDirPath,
  resolveEntryTitle,
} from './local-skills-helpers';

export type AggregatedLocalSkill = AggregatedLocalSkillGroup;
export type ClientTarget = SkillClientDto;

export type LocalStripTarget =
  | { kind: 'shared' }
  | { kind: 'client'; clientId: string }
  | { kind: 'all' };

export interface SingleLocalStripProps {
  sharedState: 'on' | 'off';
  sharedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'>;
  sharedPath: string | null;
  clientTargets: SkillAgentStripTarget[];
}

export type GroupLocalStripProps = RepoGroupStripState;

export interface LocalStripInstallTarget {
  targetKind: 'shared' | 'client';
  targetId: string;
  targetLabel: string;
}

export interface LocalStripAlreadyImportedInstall {
  item: AggregatedLocalSkill;
  skillId: string;
  targets: LocalStripInstallTarget[];
}

export interface LocalStripAutoAdoptInstall {
  item: AggregatedLocalSkill;
  dirName: string;
  chosenPath: string;
  chosenTargetKind: 'shared' | 'client';
  chosenTargetId: string;
  targets: LocalStripInstallTarget[];
}

export interface LocalStripManagedUninstall {
  item: AggregatedLocalSkill;
  skillId: string;
  targetKind: 'shared' | 'client' | 'project';
  targetId: string;
  targetClientId?: string | null;
  targetLabel: string;
  previousMode: 'link' | 'copy';
}

export interface LocalStripUnmanagedRemoval {
  item: AggregatedLocalSkill;
  entry: ScannedInstalledEntryDto;
  client: ClientInstalledViewDto;
  targetKind: 'shared' | 'client' | 'project';
  targetId: string;
  targetClientId?: string | null;
  targetLabel: string;
  path: string;
  isSoleCopy: boolean;
}

export interface LocalStripMaintenanceAction {
  item: AggregatedLocalSkill;
  installId: string;
  kind: 'sync' | 'repair';
  targetKind: 'shared' | 'client';
  targetId: string;
  targetLabel: string;
}

export interface LocalStripTogglePlan {
  target: LocalStripTarget;
  direction: 'enable' | 'disable';
  viaSharedBlocked: boolean;
  needsConfirm: boolean;
  skippedDiverged: AggregatedLocalSkill[];
  skippedDangling: AggregatedLocalSkill[];
  alreadyImportedInstall: LocalStripAlreadyImportedInstall[];
  autoAdoptThenInstall: LocalStripAutoAdoptInstall[];
  managedUninstalls: LocalStripManagedUninstall[];
  unmanagedRemovals: LocalStripUnmanagedRemoval[];
  maintenanceActions: LocalStripMaintenanceAction[];
  soleCopyCount: number;
}

function canonicalClientId(id: string): string {
  const norm = id.trim().toLowerCase();
  return norm === 'copilot' ? 'vscode' : norm;
}

function findSharedLocation(item: AggregatedLocalSkill): AggregatedSkillLocation | undefined {
  return item.locations.find((loc) => loc.isShared || isSharedSkillTarget(loc.client));
}

function findHealthySharedLocation(
  item: AggregatedLocalSkill,
): AggregatedSkillLocation | undefined {
  const loc = findSharedLocation(item);
  if (!loc) return undefined;
  if (loc.entry.status === 'broken' || isUnmanagedDanglingLink(loc.entry)) return undefined;
  return loc;
}

function findClientLocation(
  item: AggregatedLocalSkill,
  clientId: string,
): AggregatedSkillLocation | undefined {
  const want = canonicalClientId(clientId);
  return item.locations.find(
    (loc) =>
      !loc.isShared &&
      !isSharedSkillTarget(loc.client) &&
      (canonicalClientId(loc.client.targetId) === want ||
        canonicalClientId(loc.entry.targetId) === want),
  );
}

function isItemDiverged(item: AggregatedLocalSkill): boolean {
  if (item.kind === 'diff_versions') return true;
  return item.locations.some(
    (loc) =>
      isEntryConflict(loc.entry) ||
      (Boolean(loc.entry.librarySkillId) && loc.entry.libraryMatchesContent === false),
  );
}

function isItemDanglingOnly(item: AggregatedLocalSkill): boolean {
  return (
    item.locations.length > 0 && item.locations.every((loc) => isUnmanagedDanglingLink(loc.entry))
  );
}

function isCleanItemImported(item: AggregatedLocalSkill): boolean {
  if (!item.librarySkillId) return false;
  return item.inLibrary || item.locations.some((loc) => isEntryInLibrary(loc.entry));
}

function isTargetActiveStatus(status: SkillClientInstallStatus): boolean {
  return status === 'installed' || status === 'via_shared';
}

function resolveActionableClients(
  nonSharedClients: readonly ClientTarget[],
  activeStatuses?: ReadonlyMap<string, SkillClientInstallStatus>,
): ClientTarget[] {
  const hasScopeMetadata = nonSharedClients.some(
    (c) => c.detected !== undefined || c.isCustom !== undefined || c.hasPathOverride !== undefined,
  );
  if (!hasScopeMetadata) return [...nonSharedClients];
  return nonSharedClients.filter((c) => {
    if (c.detected || c.isCustom || c.hasPathOverride) return true;
    const status = activeStatuses?.get(canonicalClientId(c.id));
    return status ? isTargetActiveStatus(status) : false;
  });
}

function pickCanonicalAdoptLocation(
  item: AggregatedLocalSkill,
  clients: readonly ClientTarget[],
): AggregatedSkillLocation | null {
  const nonDangling = item.locations.filter((loc) => !isUnmanagedDanglingLink(loc.entry));
  if (nonDangling.length === 0) return null;

  const shared = nonDangling.find((loc) => loc.isShared || isSharedSkillTarget(loc.client));
  if (shared) return shared;

  const detectedSet = new Set(
    clients.filter((c) => c.detected).map((c) => canonicalClientId(c.id)),
  );
  if (detectedSet.size > 0) {
    const detectedLoc = nonDangling.find((loc) =>
      detectedSet.has(canonicalClientId(loc.client.targetId)),
    );
    if (detectedLoc) return detectedLoc;
  }

  return nonDangling.includes(item.primary) ? item.primary : nonDangling[0];
}

function isSolePhysicalCopy(
  item: AggregatedLocalSkill,
  removedLocs: readonly AggregatedSkillLocation[],
): boolean {
  const removedSet = new Set(removedLocs);
  const removedPaths = new Set(
    removedLocs.map((loc) => normalizeLocalDirPath(loc.entry.path)).filter((p) => p.length > 0),
  );
  const remaining = item.locations.filter(
    (loc) => !removedSet.has(loc) && !isUnmanagedDanglingLink(loc.entry),
  );
  if (remaining.length === 0) return true;
  return remaining.every((rem) => {
    if (!rem.entry.isLink) return false;
    const linkTarget = normalizeLocalDirPath(rem.entry.linkTarget);
    const canonPath = normalizeLocalDirPath(rem.entry.canonicalPath);
    return (
      (linkTarget.length > 0 && removedPaths.has(linkTarget)) ||
      (canonPath.length > 0 && removedPaths.has(canonPath))
    );
  });
}

/** Synthesizes ClientTarget descriptors when full target metadata has not been supplied */
export function synthesizeClientTargets(
  installedViews: readonly ClientInstalledViewDto[],
  propTargets?: readonly ClientTarget[],
  clientMetaMap?: ReadonlyMap<string, ClientTarget> | null,
): ClientTarget[] {
  if (propTargets && propTargets.length > 0) return [...propTargets];
  if (clientMetaMap && clientMetaMap.size > 0) return Array.from(clientMetaMap.values());
  return installedViews.map((view) => ({
    id: view.targetId,
    targetKind: view.targetKind,
    displayName: view.displayName,
    iconId: view.iconId,
    isCustom: view.targetKind === 'custom',
    readsShared: resolveClientReadsGlobalUniversal(view),
    readsGlobalUniversal: resolveClientReadsGlobalUniversal(view),
    detected: true,
    globalDir: view.rootDir,
    defaultGlobalDir: view.rootDir,
    projectRelDir: '',
    hasPathOverride: false,
  }));
}

/** Wraps a single-client entry into an AggregatedLocalSkill when no multi-client group exists */
export function buildAggregatedSkillFromEntry(
  client: ClientInstalledViewDto,
  entry: ScannedInstalledEntryDto,
  clientLabel: string,
): AggregatedLocalSkill {
  const isShared = isSharedSkillTarget(client);
  const location: AggregatedSkillLocation = {
    client,
    entry,
    clientLabel,
    isShared,
    readsGlobalUniversal: resolveClientReadsGlobalUniversal(client),
  };
  return {
    key: (entry.dirName || entry.displayName).trim().toLowerCase(),
    dirName: entry.dirName,
    title: resolveEntryTitle(entry),
    description: entry.description.trim(),
    kind: 'single',
    locations: [location],
    primary: location,
    inLibrary: isEntryInLibrary(entry),
    distinctVersionCount: 1,
    librarySkillId: entry.librarySkillId ?? null,
    librarySkillNote: entry.librarySkillNote ?? null,
    hasUniversalLocation: isShared,
  };
}

/** Builds AgentIconStrip props for one aggregated local skill item */
export function buildSingleLocalStripProps(
  item: AggregatedLocalSkill,
  clients: readonly ClientTarget[],
  librarySkillById: ReadonlyMap<string, SkillSummaryDto> = new Map(),
): SingleLocalStripProps {
  const sharedTarget = findSharedTarget(clients);
  const sharedPath = sharedTarget?.globalDir ?? null;
  const sharedLoc = findSharedLocation(item);

  const sharedState: 'on' | 'off' = sharedLoc ? 'on' : 'off';
  let sharedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'> = 'not_installed';
  if (sharedLoc) {
    if (sharedLoc.entry.status === 'broken' || isUnmanagedDanglingLink(sharedLoc.entry)) {
      sharedStatus = 'broken';
    } else if (sharedLoc.entry.status === 'stale') {
      sharedStatus = 'stale';
    } else {
      sharedStatus = 'installed';
    }
  }
  const sharedHealthy = sharedState === 'on' && sharedStatus !== 'broken';

  const cleanLibraryMatch =
    Boolean(item.librarySkillId) &&
    !isItemDiverged(item) &&
    Boolean(librarySkillById.get(item.librarySkillId ?? ''));
  const libSkill = cleanLibraryMatch ? librarySkillById.get(item.librarySkillId ?? '') : undefined;

  const clientTargets: SkillAgentStripTarget[] = clients
    .filter((c) => c.targetKind !== 'shared' && c.id !== SHARED_TARGET_ID)
    .map((client) => {
      const readsGlobal = doesClientReadGlobalUniversal(client);
      const scopeMeta = {
        detected: client.detected,
        isCustom: client.isCustom,
        hasPathOverride: client.hasPathOverride,
        sharesUniversalDir: clientSharesUniversalDir(client, sharedPath),
      };
      const loc = findClientLocation(item, client.id);
      if (loc) {
        const managed = isManagedRemovable(loc.entry);
        const libInstall = libSkill?.installs.find(
          (inst) =>
            inst.targetKind === 'client' &&
            canonicalClientId(inst.targetId) === canonicalClientId(client.id),
        );
        let status: SkillClientInstallStatus = 'installed';
        if (managed && loc.entry.installId && loc.entry.status === 'broken') {
          status = 'broken';
        } else if (managed && loc.entry.installId && loc.entry.status === 'stale') {
          status = 'stale';
        }
        const delivery =
          loc.entry.installMode === 'copy' || (!loc.entry.isLink && libInstall?.mode === 'copy')
            ? 'copy'
            : loc.entry.installMode === 'link' || loc.entry.isLink || libInstall?.mode === 'link'
              ? 'symlink'
              : 'copy';
        return {
          id: client.id,
          clientKind: client.iconId || client.id,
          name: client.displayName,
          status,
          delivery,
          targetPath: loc.entry.path,
          ...scopeMeta,
        };
      }

      if (sharedHealthy && readsGlobal) {
        return {
          id: client.id,
          clientKind: client.iconId || client.id,
          name: client.displayName,
          status: 'via_shared',
          delivery: 'shared_dir',
          targetPath: sharedLoc?.entry.path ?? sharedPath,
          ...scopeMeta,
        };
      }

      return {
        id: client.id,
        clientKind: client.iconId || client.id,
        name: client.displayName,
        status: 'not_installed',
        delivery: null,
        targetPath: null,
        ...scopeMeta,
      };
    });

  return {
    sharedState,
    sharedStatus,
    sharedPath,
    clientTargets,
  };
}

/** Computes group tri-state AgentIconStrip props matching LibraryRepoSectionHeader 1:1 */
export function buildGroupLocalStripProps(
  items: readonly AggregatedLocalSkill[],
  clients: readonly ClientTarget[],
  librarySkillById: ReadonlyMap<string, SkillSummaryDto> = new Map(),
): GroupLocalStripProps {
  if (items.length === 0) {
    return {
      sharedState: 'off',
      sharedStatus: 'not_installed',
      clientTargets: [],
    };
  }

  const perItem = items.map((item) => buildSingleLocalStripProps(item, clients, librarySkillById));
  let sharedActiveCount = 0;
  let sharedBroken = false;
  let sharedStale = false;
  for (const row of perItem) {
    if (row.sharedState === 'on') {
      sharedActiveCount += 1;
      if (row.sharedStatus === 'broken') sharedBroken = true;
      else if (row.sharedStatus === 'stale') sharedStale = true;
    }
  }

  const sharedState: 'on' | 'partial' | 'off' =
    sharedActiveCount === 0 ? 'off' : sharedActiveCount < items.length ? 'partial' : 'on';
  const sharedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'> =
    sharedState !== 'on'
      ? 'not_installed'
      : sharedBroken
        ? 'broken'
        : sharedStale
          ? 'stale'
          : 'installed';
  const sharedCountText =
    sharedState === 'partial' ? `${sharedActiveCount}/${items.length}` : undefined;

  const templateTargets = perItem[0]?.clientTargets ?? [];
  const clientTargets: SkillAgentStripTarget[] = templateTargets.map((baseTarget, idx) => {
    let directCount = 0;
    let activeCount = 0;
    let hasBroken = false;
    let hasStale = false;

    for (const row of perItem) {
      const entry = row.clientTargets[idx];
      if (!entry) continue;
      if (entry.status !== 'not_installed') activeCount += 1;
      if (entry.status === 'installed' || entry.status === 'stale' || entry.status === 'broken') {
        directCount += 1;
      }
      if (entry.status === 'broken') hasBroken = true;
      else if (entry.status === 'stale') hasStale = true;
    }

    let status: SkillClientInstallStatus;
    let partialCountText: string | undefined;
    if (activeCount === 0) {
      status = 'not_installed';
    } else if (activeCount < items.length) {
      status = 'partial';
      partialCountText = `${activeCount}/${items.length}`;
    } else if (directCount === 0) {
      status = 'via_shared';
    } else if (hasBroken) {
      status = 'broken';
    } else if (hasStale) {
      status = 'stale';
    } else {
      status = 'installed';
    }

    return {
      ...baseTarget,
      status,
      partialCountText,
    };
  });

  return {
    sharedState,
    sharedStatus,
    sharedCountText,
    clientTargets,
  };
}

function collectMaintenanceActions(
  cleanItems: readonly AggregatedLocalSkill[],
  target: LocalStripTarget,
  clientMap: ReadonlyMap<string, ClientTarget>,
  sharedLabel: string,
): LocalStripMaintenanceAction[] {
  if (target.kind === 'all') return [];
  const actions: LocalStripMaintenanceAction[] = [];
  for (const item of cleanItems) {
    const loc =
      target.kind === 'shared'
        ? findSharedLocation(item)
        : findClientLocation(item, target.clientId);
    if (!loc || !isManagedRemovable(loc.entry) || !loc.entry.installId) continue;
    if (loc.entry.status !== 'stale' && loc.entry.status !== 'broken') continue;
    const targetKind = target.kind === 'shared' ? 'shared' : 'client';
    const targetId = target.kind === 'shared' ? SHARED_TARGET_ID : target.clientId;
    const targetLabel =
      target.kind === 'shared'
        ? sharedLabel
        : (clientMap.get(canonicalClientId(target.clientId))?.displayName ?? loc.clientLabel);
    actions.push({
      item,
      installId: loc.entry.installId,
      kind: loc.entry.status === 'stale' ? 'sync' : 'repair',
      targetKind,
      targetId,
      targetLabel,
    });
  }
  return actions;
}

/** Computes a safe auto-takeover/install or uninstall/remove plan for a strip click */
export function buildLocalStripTogglePlan(
  items: readonly AggregatedLocalSkill[],
  target: LocalStripTarget,
  clients: readonly ClientTarget[],
  librarySkillById: ReadonlyMap<string, SkillSummaryDto> = new Map(),
): LocalStripTogglePlan {
  const skippedDiverged: AggregatedLocalSkill[] = [];
  const skippedDangling: AggregatedLocalSkill[] = [];
  const cleanItems: AggregatedLocalSkill[] = [];

  for (const item of items) {
    if (isItemDiverged(item)) {
      skippedDiverged.push(item);
    } else if (isItemDanglingOnly(item)) {
      skippedDangling.push(item);
    } else {
      cleanItems.push(item);
    }
  }

  const sharedTarget = findSharedTarget(clients);
  const sharedDir = sharedTarget?.globalDir ?? null;
  const sharedLabel = sharedTarget?.displayName || SHARED_TARGET_ID;
  const nonSharedClients = clients.filter(
    (c) => c.targetKind !== 'shared' && c.id !== SHARED_TARGET_ID,
  );
  const clientMap = new Map(nonSharedClients.map((c) => [canonicalClientId(c.id), c]));

  const alreadyImportedInstall: LocalStripAlreadyImportedInstall[] = [];
  const autoAdoptThenInstall: LocalStripAutoAdoptInstall[] = [];
  const managedUninstalls: LocalStripManagedUninstall[] = [];
  const unmanagedRemovals: LocalStripUnmanagedRemoval[] = [];
  const maintenanceActions: LocalStripMaintenanceAction[] = [];

  const emptyResult = (
    direction: 'enable' | 'disable',
    viaSharedBlocked = false,
  ): LocalStripTogglePlan => ({
    target,
    direction,
    viaSharedBlocked,
    needsConfirm: false,
    skippedDiverged,
    skippedDangling,
    alreadyImportedInstall,
    autoAdoptThenInstall,
    managedUninstalls,
    unmanagedRemovals,
    maintenanceActions,
    soleCopyCount: 0,
  });

  if (cleanItems.length === 0) {
    return emptyResult('enable');
  }

  const singleStrips = cleanItems.map((item) =>
    buildSingleLocalStripProps(item, clients, librarySkillById),
  );

  // Determine enable vs disable direction across clean items
  let missingEnable = false;
  let allActiveForAll = true;
  if (target.kind === 'shared') {
    missingEnable = cleanItems.some((item) => !findSharedLocation(item));
  } else if (target.kind === 'client') {
    const clientObj = clientMap.get(canonicalClientId(target.clientId));
    const readsGlobal = clientObj ? doesClientReadGlobalUniversal(clientObj) : false;
    missingEnable = cleanItems.some(
      (item) =>
        !findClientLocation(item, target.clientId) &&
        !(Boolean(findHealthySharedLocation(item)) && readsGlobal),
    );
  } else {
    for (let i = 0; i < cleanItems.length; i += 1) {
      const strip = singleStrips[i];
      const statusMap = new Map(
        strip.clientTargets.map((ct) => [canonicalClientId(ct.id), ct.status]),
      );
      const actionable = resolveActionableClients(nonSharedClients, statusMap);
      const itemAllActive =
        actionable.length > 0
          ? actionable.every((c) => {
              const st = statusMap.get(canonicalClientId(c.id));
              return st ? isTargetActiveStatus(st) : false;
            })
          : strip.sharedState === 'on';
      if (!itemAllActive) {
        allActiveForAll = false;
        break;
      }
    }
    missingEnable = !allActiveForAll;
  }

  const direction: 'enable' | 'disable' = missingEnable ? 'enable' : 'disable';

  if (direction === 'enable') {
    for (const item of cleanItems) {
      const requestedTargets: LocalStripInstallTarget[] = [];
      if (target.kind === 'shared') {
        if (!findSharedLocation(item)) {
          requestedTargets.push({
            targetKind: 'shared',
            targetId: SHARED_TARGET_ID,
            targetLabel: sharedLabel,
          });
        }
      } else if (target.kind === 'client') {
        const clientObj = clientMap.get(canonicalClientId(target.clientId));
        const readsGlobal = clientObj ? doesClientReadGlobalUniversal(clientObj) : false;
        if (
          !findClientLocation(item, target.clientId) &&
          !(findHealthySharedLocation(item) && readsGlobal)
        ) {
          requestedTargets.push({
            targetKind: 'client',
            targetId: clientObj?.id ?? target.clientId,
            targetLabel: clientObj?.displayName ?? target.clientId,
          });
        }
      } else {
        if (!findSharedLocation(item)) {
          requestedTargets.push({
            targetKind: 'shared',
            targetId: SHARED_TARGET_ID,
            targetLabel: sharedLabel,
          });
        }
        const strip = buildSingleLocalStripProps(item, clients, librarySkillById);
        const statusMap = new Map(
          strip.clientTargets.map((ct) => [canonicalClientId(ct.id), ct.status]),
        );
        const actionable = resolveActionableClients(nonSharedClients, statusMap);
        for (const c of actionable) {
          if (doesClientReadGlobalUniversal(c) || clientSharesUniversalDir(c, sharedDir)) continue;
          if (findClientLocation(item, c.id)) continue;
          requestedTargets.push({
            targetKind: 'client',
            targetId: c.id,
            targetLabel: c.displayName,
          });
        }
      }

      if (requestedTargets.length === 0) continue;

      if (isCleanItemImported(item) && item.librarySkillId) {
        alreadyImportedInstall.push({
          item,
          skillId: item.librarySkillId,
          targets: requestedTargets,
        });
      } else {
        const chosenLoc = pickCanonicalAdoptLocation(item, clients);
        if (!chosenLoc) continue;
        const chosenIsShared = chosenLoc.isShared || isSharedSkillTarget(chosenLoc.client);
        autoAdoptThenInstall.push({
          item,
          dirName: chosenLoc.entry.dirName,
          chosenPath: chosenLoc.entry.path,
          chosenTargetKind: chosenIsShared ? 'shared' : 'client',
          chosenTargetId: chosenIsShared ? SHARED_TARGET_ID : chosenLoc.client.targetId,
          targets: requestedTargets,
        });
      }
    }

    return {
      target,
      direction: 'enable',
      viaSharedBlocked: false,
      needsConfirm: autoAdoptThenInstall.length > 0,
      skippedDiverged,
      skippedDangling,
      alreadyImportedInstall,
      autoAdoptThenInstall,
      managedUninstalls,
      unmanagedRemovals,
      maintenanceActions,
      soleCopyCount: 0,
    };
  }

  // Handle stale/broken single-target clicks before falling back to uninstall/remove
  const pendingMaint = collectMaintenanceActions(cleanItems, target, clientMap, sharedLabel);
  if (pendingMaint.length > 0) {
    maintenanceActions.push(...pendingMaint);
    return {
      target,
      direction: 'enable',
      viaSharedBlocked: false,
      needsConfirm: false,
      skippedDiverged,
      skippedDangling,
      alreadyImportedInstall,
      autoAdoptThenInstall,
      managedUninstalls,
      unmanagedRemovals,
      maintenanceActions,
      soleCopyCount: 0,
    };
  }

  // Disabling path
  if (target.kind === 'client') {
    const directPairs = cleanItems
      .map((item) => ({ item, loc: findClientLocation(item, target.clientId) }))
      .filter((pair): pair is { item: AggregatedLocalSkill; loc: AggregatedSkillLocation } =>
        Boolean(pair.loc),
      );
    if (directPairs.length === 0) {
      return emptyResult('disable', true);
    }
  }

  const soleCopySkillKeys = new Set<string>();
  for (const item of cleanItems) {
    const targetLocs: AggregatedSkillLocation[] = [];
    if (target.kind === 'shared') {
      const loc = findSharedLocation(item);
      if (loc) targetLocs.push(loc);
    } else if (target.kind === 'client') {
      const loc = findClientLocation(item, target.clientId);
      if (loc) targetLocs.push(loc);
    } else {
      for (const loc of item.locations) {
        if (loc.client.targetKind === 'project') continue;
        targetLocs.push(loc);
      }
    }

    if (targetLocs.length === 0) continue;
    const itemIsSoleCopy = isSolePhysicalCopy(item, targetLocs);

    for (const loc of targetLocs) {
      const isShared = loc.isShared || isSharedSkillTarget(loc.client);
      const fallbackKind = isShared ? 'shared' : 'client';
      const fallbackId = isShared ? SHARED_TARGET_ID : loc.client.targetId;
      const rawKind = loc.entry.targetKind;
      const targetKind: 'shared' | 'client' | 'project' =
        rawKind === 'shared' || rawKind === 'project' || rawKind === 'client'
          ? rawKind
          : fallbackKind;
      const targetId = loc.entry.targetId || fallbackId;
      const targetClientId = loc.entry.targetClientId || null;
      const targetLabel = isShared
        ? sharedLabel
        : (clientMap.get(canonicalClientId(loc.client.targetId))?.displayName ?? loc.clientLabel);
      if (isManagedRemovable(loc.entry)) {
        managedUninstalls.push({
          item,
          skillId: loc.entry.librarySkillId,
          targetKind,
          targetId,
          targetClientId,
          targetLabel,
          previousMode: loc.entry.installMode === 'copy' ? 'copy' : 'link',
        });
      } else {
        if (itemIsSoleCopy) {
          soleCopySkillKeys.add(item.key);
        }
        unmanagedRemovals.push({
          item,
          entry: loc.entry,
          client: loc.client,
          targetKind,
          targetId,
          targetClientId,
          targetLabel,
          path: loc.entry.path,
          isSoleCopy: itemIsSoleCopy,
        });
      }
    }
  }

  return {
    target,
    direction: 'disable',
    viaSharedBlocked: false,
    needsConfirm: unmanagedRemovals.length > 0,
    skippedDiverged,
    skippedDangling,
    alreadyImportedInstall,
    autoAdoptThenInstall,
    managedUninstalls,
    unmanagedRemovals,
    maintenanceActions,
    soleCopyCount: soleCopySkillKeys.size,
  };
}
