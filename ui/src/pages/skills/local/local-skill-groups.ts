import { extractGitHubOwner } from '@/components/skills';
import {
  extractSkillFamilyPrefix,
  extractSkillRepoIdentity,
  normalizeSkillGroupKey,
} from '@/lib/skill-repo-groups';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import {
  type AggregatedLocalSkillGroup,
  type BatchMigratePlan,
  buildBatchMigratePlan,
} from './local-skill-aggregation';
import {
  buildLocalEntrySelectionKey,
  isEntryAdoptable,
  isUnmanagedDanglingLink,
  type LocalSkillSelectionItem,
} from './local-skills-helpers';

export type LocalSkillGroupKind = 'repo' | 'plugin' | 'prefix' | 'standalone';

export interface LocalSkillSection<T> {
  key: string;
  kind: LocalSkillGroupKind;
  title: string;
  avatarUrl?: string;
  items: T[];
}

export interface LocalSkillPartitions<T> {
  hasGroups: boolean;
  sections: LocalSkillSection<T>[];
}

export interface LocalGroupAdoptPlan {
  candidates: { entry: ScannedInstalledEntryDto; client: ClientInstalledViewDto }[];
  skippedConflictNames: string[];
}

export type LocalGroupableItem = AggregatedLocalSkillGroup | LocalSkillSelectionItem;

const PLUGIN_PATH_RE = /(?:^|\/)plugins\/([^/]+)\/skills(?:\/|$)/i;

const KIND_ORDER: Record<LocalSkillGroupKind, number> = {
  repo: 0,
  plugin: 1,
  prefix: 2,
  standalone: 3,
};

function isAggregatedGroup(item: LocalGroupableItem): item is AggregatedLocalSkillGroup {
  return 'locations' in item;
}

function resolveLibraryUrl(
  item: LocalGroupableItem,
  librarySourceRefs?: ReadonlyMap<string, string>,
): string | null {
  if (!librarySourceRefs || librarySourceRefs.size === 0) return null;
  if (isAggregatedGroup(item)) {
    const ids = [item.librarySkillId, ...item.locations.map((loc) => loc.entry.librarySkillId)];
    for (const id of ids) {
      if (id) {
        const hit = librarySourceRefs.get(id);
        if (hit) return hit;
      }
    }
    if (item.inLibrary) {
      return librarySourceRefs.get(item.dirName) ?? null;
    }
    return null;
  }
  const { entry } = item;
  if (entry.librarySkillId) {
    const hit = librarySourceRefs.get(entry.librarySkillId);
    if (hit) return hit;
  }
  if (entry.isManaged || entry.librarySkillId) {
    return librarySourceRefs.get(entry.dirName) ?? null;
  }
  return null;
}

function resolvePluginFromPaths(item: LocalGroupableItem): string | null {
  const candidates = isAggregatedGroup(item)
    ? [
        ...item.locations.map((loc) => loc.entry.canonicalPath),
        ...item.locations.map((loc) => loc.entry.path),
        ...item.locations.map((loc) => loc.entry.linkTarget),
      ]
    : [item.entry.canonicalPath, item.entry.path, item.entry.linkTarget];

  for (const rawPath of candidates) {
    if (!rawPath) continue;
    const normalized = rawPath.replace(/\\/g, '/');
    const match = normalized.match(PLUGIN_PATH_RE);
    const pluginName = match?.[1]?.trim();
    if (pluginName) return pluginName;
  }
  return null;
}

function getItemFamilySlug(item: LocalGroupableItem): string | null {
  const rawName = isAggregatedGroup(item)
    ? item.dirName || item.title
    : item.entry.dirName || item.entry.displayName;
  return extractSkillFamilyPrefix(rawName);
}

interface InternalBucket<T> {
  key: string;
  kind: Exclude<LocalSkillGroupKind, 'standalone'>;
  title: string;
  avatarUrl?: string;
  indexedItems: { index: number; item: T }[];
}

/** Partitions visible local skills into frameless repo, plugin, and prefix sections */
export function partitionLocalSkills<T extends LocalGroupableItem>(
  items: readonly T[],
  librarySourceRefs?: ReadonlyMap<string, string>,
): LocalSkillPartitions<T> {
  if (items.length === 0) {
    return { hasGroups: false, sections: [] };
  }

  const buckets = new Map<string, InternalBucket<T>>();
  const discoveredPlugins = new Map<string, string>();
  const ungrouped: { index: number; item: T }[] = [];

  const pushToBucket = (
    bucketKey: string,
    meta: Omit<InternalBucket<T>, 'indexedItems'>,
    indexedItem: { index: number; item: T },
  ) => {
    let existing = buckets.get(bucketKey);
    if (!existing) {
      existing = { ...meta, indexedItems: [] };
      buckets.set(bucketKey, existing);
    }
    existing.indexedItems.push(indexedItem);
  };

  // Pass 1 assigns repo and plugin groups first so prefix fallback merges cleanly
  items.forEach((item, index) => {
    const sourceUrl = resolveLibraryUrl(item, librarySourceRefs);
    if (sourceUrl) {
      const repo = extractSkillRepoIdentity({ sourceType: 'git', sourceRef: sourceUrl });
      if (repo) {
        const owner = extractGitHubOwner(repo.sourceUrl);
        const bucketKey = normalizeSkillGroupKey('repo', repo.key);
        pushToBucket(
          bucketKey,
          {
            key: bucketKey,
            kind: 'repo',
            title: repo.label,
            avatarUrl: owner ? `https://github.com/${owner}.png?size=96` : undefined,
          },
          { index, item },
        );
        return;
      }
    }

    const pluginName = resolvePluginFromPaths(item);
    if (pluginName) {
      const slug = pluginName.toLowerCase();
      const pluginKey = normalizeSkillGroupKey('plugin', slug);
      discoveredPlugins.set(slug, pluginName);
      pushToBucket(
        pluginKey,
        {
          key: pluginKey,
          kind: 'plugin',
          title: pluginName,
        },
        { index, item },
      );
      return;
    }

    ungrouped.push({ index, item });
  });

  const standaloneIndexed: { index: number; item: T }[] = [];

  // Pass 2 merges matching prefixes into discovered plugins before creating prefix groups
  for (const entry of ungrouped) {
    const slug = getItemFamilySlug(entry.item);
    if (!slug) {
      standaloneIndexed.push(entry);
      continue;
    }
    const matchingPluginTitle = discoveredPlugins.get(slug);
    if (matchingPluginTitle) {
      const pluginKey = normalizeSkillGroupKey('plugin', slug);
      pushToBucket(
        pluginKey,
        {
          key: pluginKey,
          kind: 'plugin',
          title: matchingPluginTitle,
        },
        entry,
      );
      continue;
    }
    const prefixKey = normalizeSkillGroupKey('prefix', slug);
    pushToBucket(
      prefixKey,
      {
        key: prefixKey,
        kind: 'prefix',
        title: slug,
      },
      entry,
    );
  }

  const multiSections: LocalSkillSection<T>[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.indexedItems.length >= 2) {
      multiSections.push({
        key: bucket.key,
        kind: bucket.kind,
        title: bucket.title,
        avatarUrl: bucket.avatarUrl,
        items: bucket.indexedItems.map((entry) => entry.item),
      });
    } else {
      for (const singleton of bucket.indexedItems) {
        standaloneIndexed.push(singleton);
      }
    }
  }

  if (multiSections.length === 0) {
    return {
      hasGroups: false,
      sections: [
        {
          key: normalizeSkillGroupKey('standalone'),
          kind: 'standalone',
          title: '',
          items: [...items],
        },
      ],
    };
  }

  multiSections.sort((a, b) => {
    const rankDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (rankDiff !== 0) return rankDiff;
    const countDiff = b.items.length - a.items.length;
    if (countDiff !== 0) return countDiff;
    return a.title.localeCompare(b.title);
  });

  if (standaloneIndexed.length > 0) {
    standaloneIndexed.sort((a, b) => a.index - b.index);
    multiSections.push({
      key: normalizeSkillGroupKey('standalone'),
      kind: 'standalone',
      title: '',
      items: standaloneIndexed.map((entry) => entry.item),
    });
  }

  return { hasGroups: true, sections: multiSections };
}

/** Filters pre-computed local skill partitions to visible items while preserving section headers */
export function filterLocalPartitions<T extends LocalGroupableItem>(
  fullPartitions: LocalSkillPartitions<T>,
  visibleItems: readonly T[],
  getItemKey: (item: T) => string,
): LocalSkillPartitions<T> {
  if (visibleItems.length === 0) {
    return { hasGroups: false, sections: [] };
  }
  const visibleKeys = new Set(visibleItems.map(getItemKey));
  const sections: LocalSkillSection<T>[] = [];
  for (const section of fullPartitions.sections) {
    const matched = section.items.filter((item) => visibleKeys.has(getItemKey(item)));
    if (matched.length === 0) continue;
    sections.push({ ...section, items: matched });
  }
  sections.sort((a, b) => {
    const rankDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (rankDiff !== 0) return rankDiff;
    const countDiff = b.items.length - a.items.length;
    if (countDiff !== 0) return countDiff;
    return a.title.localeCompare(b.title);
  });
  return {
    hasGroups: fullPartitions.hasGroups && sections.length > 0,
    sections,
  };
}

/** Computes grouped sections for the active Local Skills scope while keeping headers under filters */
export function partitionLocalScopeSkills(
  scope: {
    isAllClients: boolean;
    activeClient: ClientInstalledViewDto | null;
    allGroups: readonly AggregatedLocalSkillGroup[];
    visibleGroups: readonly AggregatedLocalSkillGroup[];
    visibleItems: readonly LocalSkillSelectionItem[];
  },
  librarySourceRefs?: ReadonlyMap<string, string>,
): LocalSkillPartitions<LocalGroupableItem> {
  if (scope.isAllClients) {
    const full = partitionLocalSkills(scope.allGroups, librarySourceRefs);
    if (scope.visibleGroups.length === scope.allGroups.length) return full;
    return filterLocalPartitions(full, scope.visibleGroups, (group) => group.key);
  }
  const activeClient = scope.activeClient;
  const allClientItems: LocalSkillSelectionItem[] = activeClient
    ? activeClient.entries.map((entry) => ({ client: activeClient, entry }))
    : [];
  const full = partitionLocalSkills(allClientItems, librarySourceRefs);
  if (scope.visibleItems.length === allClientItems.length) return full;
  return filterLocalPartitions(full, scope.visibleItems, ({ client, entry }) =>
    buildLocalEntrySelectionKey(client.targetId, entry.path),
  );
}

/** Collects adoptable non-conflict entries and skipped diff names for a local section */
export function collectLocalGroupAdoptPlan(
  items: readonly LocalGroupableItem[],
  isAllClients: boolean,
): LocalGroupAdoptPlan {
  if (!isAllClients) {
    const singleItems = items as readonly LocalSkillSelectionItem[];
    return {
      candidates: singleItems
        .filter(({ entry }) => isEntryAdoptable(entry))
        .map(({ entry, client }) => ({ entry, client })),
      skippedConflictNames: [],
    };
  }

  const groups = items as readonly AggregatedLocalSkillGroup[];
  const candidates: LocalGroupAdoptPlan['candidates'] = [];
  const skippedConflictNames: string[] = [];

  for (const group of groups) {
    if (group.inLibrary || group.locations.every((loc) => isUnmanagedDanglingLink(loc.entry))) {
      continue;
    }
    if (group.kind === 'diff_versions') {
      skippedConflictNames.push(group.title || group.dirName);
      continue;
    }
    for (const loc of group.locations) {
      if (isEntryAdoptable(loc.entry)) {
        candidates.push({ entry: loc.entry, client: loc.client });
      }
    }
  }

  return { candidates, skippedConflictNames };
}

/** Computes a batch Universal Dir migration plan scoped to one local skill section */
export function buildLocalGroupMigratePlan(params: {
  items: readonly LocalGroupableItem[];
  isAllClients: boolean;
  allClients: readonly ClientInstalledViewDto[];
  sharedClient: ClientInstalledViewDto | null;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  metadataMap?: ReadonlyMap<string, SkillClientDto>;
}): BatchMigratePlan {
  return buildBatchMigratePlan({
    isAllClients: params.isAllClients,
    selectedGroups: params.isAllClients
      ? (params.items as readonly AggregatedLocalSkillGroup[])
      : [],
    selectedItems: params.isAllClients ? [] : (params.items as readonly LocalSkillSelectionItem[]),
    allClients: params.allClients,
    sharedClient: params.sharedClient,
    getClientLabel: params.getClientLabel,
    metadataMap: params.metadataMap,
  });
}

/** Resolves bulk selection keys for all items in a local skill section */
export function getLocalSectionSelectionKeys(
  items: readonly LocalGroupableItem[],
  isAllClients: boolean,
): string[] {
  if (isAllClients) {
    return (items as readonly AggregatedLocalSkillGroup[]).map((group) => group.key);
  }
  return (items as readonly LocalSkillSelectionItem[]).map(({ client, entry }) =>
    buildLocalEntrySelectionKey(client.targetId, entry.path),
  );
}

/** Applies a group select-all or deselect-all update to a selection set */
export function toggleSelectionKeysBatch(
  prev: ReadonlySet<string>,
  keys: readonly string[],
  selectAll: boolean,
): Set<string> {
  const next = new Set(prev);
  for (const key of keys) {
    if (selectAll) next.add(key);
    else next.delete(key);
  }
  return next;
}
