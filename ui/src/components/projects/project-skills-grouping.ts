import type { SkillsViewMode } from '@/components/skills';
import type { ScannedInstalledEntryDto } from '@/lib/generated';
import { isProjectManagedSkill } from '@/lib/project-helpers';
import {
  extractSkillFamilyPrefix,
  extractSkillRepoIdentity,
  type SkillRepoIdentity,
} from '@/lib/skill-repo-groups';

export type ProjectSkillGroupKind = 'repo' | 'prefix' | 'standalone';

export interface ProjectSkillSection {
  key: string;
  kind: ProjectSkillGroupKind;
  label: string;
  sourceUrl: string | null;
  entries: ScannedInstalledEntryDto[];
}

export interface ProjectSkillPartitions {
  hasGroups: boolean;
  sections: ProjectSkillSection[];
}

const GROUP_PREF_KEY = 'zevan:project-skills:grouped';
const VIEW_MODE_PREF_KEY = 'zevan:project-skills:view-mode';

/** Reads persisted project skills grouping preference (defaults to true) */
export function loadProjectSkillsGroupPref(): boolean {
  try {
    const raw = window.localStorage?.getItem(GROUP_PREF_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return true;
}

/** Persists project skills grouping preference */
export function saveProjectSkillsGroupPref(grouped: boolean): void {
  try {
    window.localStorage?.setItem(GROUP_PREF_KEY, grouped ? 'true' : 'false');
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}

/** Reads persisted project skills Card/List view mode preference (defaults to Card grid) */
export function loadProjectSkillsViewModePref(): SkillsViewMode {
  try {
    const raw = window.localStorage?.getItem(VIEW_MODE_PREF_KEY);
    if (raw === 'list' || raw === 'grid') return raw;
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return 'grid';
}

/** Persists project skills Card/List view mode preference */
export function saveProjectSkillsViewModePref(mode: SkillsViewMode): void {
  try {
    window.localStorage?.setItem(VIEW_MODE_PREF_KEY, mode);
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}

/** Resolves a Git repository source URL for a project skill entry via library metadata */
export function resolveProjectEntrySourceUrl(
  entry: Pick<ScannedInstalledEntryDto, 'librarySkillId'>,
  librarySourceRefs?: ReadonlyMap<string, string>,
): string | null {
  if (!entry.librarySkillId || !librarySourceRefs) return null;
  return librarySourceRefs.get(entry.librarySkillId) ?? null;
}

/** Partitions project skills using Skill Library rules: Git repo first > prefix family >= 2 > standalone */
export function partitionProjectSkills(
  entries: readonly ScannedInstalledEntryDto[],
  librarySourceRefs?: ReadonlyMap<string, string>,
): ProjectSkillPartitions {
  if (entries.length === 0) {
    return { hasGroups: false, sections: [] };
  }

  const repoBuckets = new Map<
    string,
    { identity: SkillRepoIdentity; entries: ScannedInstalledEntryDto[] }
  >();
  const entryRepoKeys: Array<string | null> = [];

  for (const entry of entries) {
    const sourceUrl = resolveProjectEntrySourceUrl(entry, librarySourceRefs);
    const identity = sourceUrl
      ? extractSkillRepoIdentity({ sourceType: 'git', sourceRef: sourceUrl })
      : null;
    if (!identity) {
      entryRepoKeys.push(null);
      continue;
    }
    entryRepoKeys.push(identity.key);
    const bucket = repoBuckets.get(identity.key);
    if (bucket) bucket.entries.push(entry);
    else repoBuckets.set(identity.key, { identity, entries: [entry] });
  }

  const sections: ProjectSkillSection[] = [];
  const multiRepoKeys = new Set<string>();
  for (const [key, bucket] of repoBuckets.entries()) {
    if (bucket.entries.length >= 2) {
      multiRepoKeys.add(key);
      sections.push({
        key: `repo:${key}`,
        kind: 'repo',
        label: bucket.identity.label,
        sourceUrl: bucket.identity.sourceUrl,
        entries: bucket.entries,
      });
    }
  }

  const ungrouped: { index: number; entry: ScannedInstalledEntryDto }[] = [];
  const prefixBuckets = new Map<string, { index: number; entry: ScannedInstalledEntryDto }[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const repoKey = entryRepoKeys[i];
    if (repoKey && multiRepoKeys.has(repoKey)) continue;
    const entry = entries[i];
    const slug = extractSkillFamilyPrefix(entry.dirName || entry.displayName);
    if (slug) {
      const bucket = prefixBuckets.get(slug);
      if (bucket) bucket.push({ index: i, entry });
      else prefixBuckets.set(slug, [{ index: i, entry }]);
    } else {
      ungrouped.push({ index: i, entry });
    }
  }

  for (const [slug, bucket] of prefixBuckets.entries()) {
    if (bucket.length >= 2) {
      sections.push({
        key: `prefix:${slug}`,
        kind: 'prefix',
        label: slug,
        sourceUrl: null,
        entries: bucket.map((item) => item.entry),
      });
    } else {
      ungrouped.push(...bucket);
    }
  }

  if (sections.length === 0) {
    return {
      hasGroups: false,
      sections: [
        {
          key: 'standalone',
          kind: 'standalone',
          label: '',
          sourceUrl: null,
          entries: [...entries],
        },
      ],
    };
  }

  sections.sort((a, b) => {
    const kindDiff = (a.kind === 'repo' ? 0 : 1) - (b.kind === 'repo' ? 0 : 1);
    if (kindDiff !== 0) return kindDiff;
    const countDiff = b.entries.length - a.entries.length;
    if (countDiff !== 0) return countDiff;
    return a.label.localeCompare(b.label);
  });

  if (ungrouped.length > 0) {
    ungrouped.sort((a, b) => a.index - b.index);
    sections.push({
      key: 'standalone',
      kind: 'standalone',
      label: '',
      sourceUrl: null,
      entries: ungrouped.map((item) => item.entry),
    });
  }

  return { hasGroups: true, sections };
}

/** Counts managed library skills vs non-library local project skills for group summaries */
export function summarizeProjectSkillGroupOrigins(
  entries: readonly ScannedInstalledEntryDto[],
  projectId: string,
): { libraryCount: number; localCount: number } {
  let libraryCount = 0;
  let localCount = 0;
  for (const entry of entries) {
    if (isProjectManagedSkill(entry, projectId) || entry.isManaged) libraryCount += 1;
    else localCount += 1;
  }
  return { libraryCount, localCount };
}

/** Separates selected project skills into library-managed links and non-library local files */
export function partitionSelectedProjectSkillsForRemoval(
  entries: readonly ScannedInstalledEntryDto[],
  projectId: string,
): {
  managed: ScannedInstalledEntryDto[];
  local: ScannedInstalledEntryDto[];
} {
  const managed: ScannedInstalledEntryDto[] = [];
  const local: ScannedInstalledEntryDto[] = [];
  for (const entry of entries) {
    if (isProjectManagedSkill(entry, projectId)) {
      managed.push(entry);
    } else if (!entry.isManaged) {
      local.push(entry);
    }
  }
  return { managed, local };
}
