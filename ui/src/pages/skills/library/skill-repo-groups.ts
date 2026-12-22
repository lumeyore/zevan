import type { SkillAgentStripTarget, SkillClientInstallStatus } from '@/components/skills';
import {
  buildGitRepoWebUrl,
  buildSkillSourceWebUrl,
  extractSkillFamilyPrefix,
  extractSkillRepoIdentity,
  formatGitRepoLabel,
  partitionSkillsByRepo,
  resolveSkillWebUrl,
  type SkillLibraryPartitions,
  type SkillRepoGroup,
  type SkillRepoIdentity,
} from '@/lib/skill-repo-groups';
import type { SkillClientDto, SkillSummaryDto } from '@/lib/skills-api';
import { buildClientStripTargets, getSharedBadgeState } from './skill-helpers';

export {
  buildGitRepoWebUrl,
  buildSkillSourceWebUrl,
  extractSkillFamilyPrefix,
  extractSkillRepoIdentity,
  formatGitRepoLabel,
  partitionSkillsByRepo,
  resolveSkillWebUrl,
  type SkillLibraryPartitions,
  type SkillRepoGroup,
  type SkillRepoIdentity,
};

export const STANDALONE_GROUP_KEY = 'standalone';

export interface RepoGroupStripState {
  sharedState: 'on' | 'partial' | 'off';
  sharedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'>;
  sharedCountText?: string;
  clientTargets: SkillAgentStripTarget[];
}

/** Computes aggregate tri-state Universal Dir and client strip descriptors for a repo group */
export function computeRepoGroupStripState(
  skills: readonly SkillSummaryDto[],
  targets: readonly SkillClientDto[],
): RepoGroupStripState {
  if (skills.length === 0) {
    return {
      sharedState: 'off',
      sharedStatus: 'not_installed',
      clientTargets: [],
    };
  }

  let sharedActiveCount = 0;
  let sharedBroken = false;
  let sharedStale = false;
  for (const skill of skills) {
    const badge = getSharedBadgeState(skill);
    if (badge.active) {
      sharedActiveCount += 1;
      if (badge.status === 'broken') sharedBroken = true;
      else if (badge.status === 'stale') sharedStale = true;
    }
  }

  const sharedState: 'on' | 'partial' | 'off' =
    sharedActiveCount === 0 ? 'off' : sharedActiveCount < skills.length ? 'partial' : 'on';
  const sharedStatus: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'> =
    sharedState !== 'on'
      ? 'not_installed'
      : sharedBroken
        ? 'broken'
        : sharedStale
          ? 'stale'
          : 'installed';
  const sharedCountText =
    sharedState === 'partial' ? `${sharedActiveCount}/${skills.length}` : undefined;

  const perSkillTargets = skills.map((skill) => buildClientStripTargets(skill, targets));
  const templateTargets = perSkillTargets[0] ?? [];
  const clientTargets: SkillAgentStripTarget[] = templateTargets.map((baseTarget, idx) => {
    let directCount = 0;
    let activeCount = 0;
    let hasBroken = false;
    let hasStale = false;

    for (const row of perSkillTargets) {
      const entry = row[idx];
      if (!entry) continue;
      if (entry.status !== 'not_installed') {
        activeCount += 1;
      }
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
    } else if (activeCount < skills.length) {
      status = 'partial';
      partialCountText = `${activeCount}/${skills.length}`;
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

/** Filters pre-computed full-library partitions to visible skills while preserving group headers */
export function filterLibraryPartitions(
  fullPartitions: SkillLibraryPartitions,
  filteredSkills: readonly SkillSummaryDto[],
): SkillLibraryPartitions {
  if (filteredSkills.length === 0) {
    return { hasRepoGroups: false, repoGroups: [], standaloneSkills: [] };
  }
  const visibleIds = new Set(filteredSkills.map((skill) => skill.id));
  const repoGroups: SkillRepoGroup[] = [];
  for (const group of fullPartitions.repoGroups) {
    const matched = group.skills.filter((skill) => visibleIds.has(skill.id));
    if (matched.length === 0) continue;
    repoGroups.push({
      ...group,
      skills: matched,
      updatableSkillIds: matched
        .filter((item) => item.sourceType === 'git' && item.hasUpstreamUpdate)
        .map((item) => item.id),
    });
  }
  repoGroups.sort((a, b) => {
    const kindDiff = (a.kind === 'repo' ? 0 : 1) - (b.kind === 'repo' ? 0 : 1);
    if (kindDiff !== 0) return kindDiff;
    const countDiff = b.skills.length - a.skills.length;
    if (countDiff !== 0) return countDiff;
    return a.label.localeCompare(b.label);
  });
  const standaloneSkills = fullPartitions.standaloneSkills.filter((skill) =>
    visibleIds.has(skill.id),
  );
  return {
    hasRepoGroups:
      fullPartitions.hasRepoGroups && (repoGroups.length > 0 || standaloneSkills.length > 0),
    repoGroups,
    standaloneSkills,
  };
}
