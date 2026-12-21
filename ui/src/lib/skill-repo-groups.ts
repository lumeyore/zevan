import {
  buildGitRepoWebUrl,
  buildSkillSourceWebUrl,
  hasUnsafeWebUrlChars,
  parseScpGitRemote,
  stripGitTreeSuffix,
  stripTrailingGitSuffix,
} from '@/lib/git-url';
import type { SkillSummaryDto } from '@/lib/skills-api';

export { buildGitRepoWebUrl, buildSkillSourceWebUrl };

export type SkillGroupKind = 'repo' | 'plugin' | 'prefix' | 'standalone';

export interface SkillRepoIdentity {
  key: string;
  label: string;
  sourceUrl: string;
}

/** Normalizes a skill group key identically across Library and Local Skills */
export function normalizeSkillGroupKey(
  kind: SkillGroupKind,
  rawIdentifier?: string | null,
): string {
  if (kind === 'standalone') return 'standalone';
  const cleaned = (rawIdentifier ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:repo|plugin|prefix):/, '');
  return cleaned ? `${kind}:${cleaned}` : 'standalone';
}

/** Canonicalizes a persisted or legacy skill group key into `kind:<lower>` or `standalone` */
export function normalizeStoredSkillGroupKey(rawKey: string): string {
  const trimmed = rawKey.trim().toLowerCase();
  if (!trimmed || trimmed === 'standalone') return 'standalone';
  if (trimmed.startsWith('repo:')) return normalizeSkillGroupKey('repo', trimmed.slice(5));
  if (trimmed.startsWith('plugin:')) return normalizeSkillGroupKey('plugin', trimmed.slice(7));
  if (trimmed.startsWith('prefix:')) return normalizeSkillGroupKey('prefix', trimmed.slice(7));
  if (trimmed.includes('/')) return normalizeSkillGroupKey('repo', trimmed);
  return trimmed;
}

export interface SkillRepoGroup {
  kind: 'repo' | 'prefix';
  key: string;
  label: string;
  sourceUrl: string | null;
  skills: SkillSummaryDto[];
  updatableSkillIds: string[];
}

export interface SkillLibraryPartitions {
  hasRepoGroups: boolean;
  repoGroups: SkillRepoGroup[];
  standaloneSkills: SkillSummaryDto[];
}

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const GITHUB_OWNER_SHORTHAND_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const PREFIX_FAMILY_RE = /^([a-z0-9]{2,})[-_].+/i;

/** Extracts normalized namespace family prefix (e.g. `lark-doc` -> `lark`) for >= 2-char slugs */
export function extractSkillFamilyPrefix(rawName: string): string | null {
  const match = rawName.trim().toLowerCase().match(PREFIX_FAMILY_RE);
  return match?.[1]?.toLowerCase() ?? null;
}

function buildGitHubIdentity(owner: string, repoRaw: string): SkillRepoIdentity | null {
  const repo = stripTrailingGitSuffix(repoRaw).trim();
  const cleanOwner = owner.trim();
  if (!cleanOwner || !repo) return null;
  const label = `${cleanOwner}/${repo}`;
  return {
    key: label.toLowerCase(),
    label,
    sourceUrl: `https://github.com/${cleanOwner}/${repo}`,
  };
}

function buildGenericHostIdentity(
  host: string,
  segments: readonly string[],
  rawUrl: string,
): SkillRepoIdentity | null {
  const repoSegs = stripGitTreeSuffix(segments, host === 'gitlab.com');
  if (repoSegs.length === 0) return null;
  const cleaned = repoSegs.map((seg, idx) =>
    idx === repoSegs.length - 1 ? stripTrailingGitSuffix(seg) : seg,
  );
  if (cleaned.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const label = `${host}/${cleaned.join('/')}`;
  return {
    key: label.toLowerCase(),
    label,
    sourceUrl: rawUrl,
  };
}

/** Extracts a normalized repository grouping key (`owner/repo` or `host/path`) for git-sourced skills */
export function extractSkillRepoIdentity(
  skill: Pick<SkillSummaryDto, 'sourceType' | 'sourceRef'>,
): SkillRepoIdentity | null {
  if (skill.sourceType !== 'git') return null;
  const raw = skill.sourceRef?.trim();
  if (!raw || hasUnsafeWebUrlChars(raw)) return null;

  if (!SCHEME_RE.test(raw)) {
    const scp = parseScpGitRemote(raw);
    if (scp) {
      if (scp.host === 'github.com') {
        return scp.segments.length >= 2
          ? buildGitHubIdentity(scp.segments[0], scp.segments[1])
          : null;
      }
      return buildGenericHostIdentity(scp.host, scp.segments, raw);
    }

    if (!raw.includes(':') && !raw.includes('\\')) {
      const cleanParts = raw
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean);
      if (
        cleanParts.length >= 3 &&
        (cleanParts[0].toLowerCase() === 'github.com' ||
          cleanParts[0].toLowerCase() === 'www.github.com')
      ) {
        return buildGitHubIdentity(cleanParts[1], cleanParts[2]);
      }
      if (
        cleanParts.length === 2 &&
        !cleanParts[0].includes('.') &&
        GITHUB_OWNER_SHORTHAND_RE.test(cleanParts[0])
      ) {
        return buildGitHubIdentity(cleanParts[0], cleanParts[1]);
      }
    }
  }

  const normalized = raw.replace(/^git\+/i, '');
  const urlCandidate = SCHEME_RE.test(normalized)
    ? normalized
    : /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\//.test(normalized)
      ? `https://${normalized}`
      : null;
  if (!urlCandidate) return null;

  try {
    const parsed = new URL(urlCandidate);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'https:' && proto !== 'http:' && proto !== 'ssh:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (host === 'github.com') {
      return segments.length >= 2 ? buildGitHubIdentity(segments[0], segments[1]) : null;
    }
    return buildGenericHostIdentity(host, segments, raw);
  } catch {
    return null;
  }
}

/** Returns a compact repo display label (`owner/repo` on GitHub or `host/owner/repo` elsewhere) */
export function formatGitRepoLabel(sourceUrl?: string | null): string | null {
  const trimmed = sourceUrl?.trim();
  if (!trimmed) return null;
  return extractSkillRepoIdentity({ sourceType: 'git', sourceRef: trimmed })?.label ?? null;
}

/** Resolves a safe repository root or skill subdirectory web URL from a library skill record */
export function resolveSkillWebUrl(
  skill: Pick<SkillSummaryDto, 'sourceType' | 'sourceRef' | 'sourceSubpath'>,
  includeSubpath = true,
): string | null {
  if (skill.sourceType !== 'git') return null;
  const identityUrl = extractSkillRepoIdentity(skill)?.sourceUrl ?? null;
  const candidate = buildGitRepoWebUrl(skill.sourceRef) ? skill.sourceRef : identityUrl;
  if (!candidate) return null;
  return includeSubpath
    ? buildSkillSourceWebUrl(candidate, null, skill.sourceSubpath)
    : buildGitRepoWebUrl(candidate);
}

/** Partitions visible skills into multi-skill repo and prefix sections (>= 2 skills) plus standalone skills */
export function partitionSkillsByRepo(skills: readonly SkillSummaryDto[]): SkillLibraryPartitions {
  const repoBuckets = new Map<string, { identity: SkillRepoIdentity; skills: SkillSummaryDto[] }>();
  const skillRepoKeys: Array<string | null> = [];

  for (const skill of skills) {
    const identity = extractSkillRepoIdentity(skill);
    if (!identity) {
      skillRepoKeys.push(null);
      continue;
    }
    skillRepoKeys.push(identity.key);
    const existing = repoBuckets.get(identity.key);
    if (existing) {
      existing.skills.push(skill);
    } else {
      repoBuckets.set(identity.key, { identity, skills: [skill] });
    }
  }

  const repoGroups: SkillRepoGroup[] = [];
  const multiRepoKeys = new Set<string>();
  for (const [key, bucket] of repoBuckets.entries()) {
    if (bucket.skills.length >= 2) {
      multiRepoKeys.add(key);
      repoGroups.push({
        kind: 'repo',
        key: normalizeSkillGroupKey('repo', key),
        label: bucket.identity.label,
        sourceUrl: bucket.identity.sourceUrl,
        skills: bucket.skills,
        updatableSkillIds: bucket.skills
          .filter((item) => item.sourceType === 'git' && item.hasUpstreamUpdate)
          .map((item) => item.id),
      });
    }
  }

  const ungroupedByRepo: { index: number; skill: SkillSummaryDto }[] = [];
  const prefixBuckets = new Map<string, { index: number; skill: SkillSummaryDto }[]>();
  for (let i = 0; i < skills.length; i += 1) {
    const repoKey = skillRepoKeys[i];
    if (repoKey && multiRepoKeys.has(repoKey)) continue;
    const skill = skills[i];
    const slug = extractSkillFamilyPrefix(skill.dirName || skill.displayName);
    if (slug) {
      const bucket = prefixBuckets.get(slug);
      if (bucket) bucket.push({ index: i, skill });
      else prefixBuckets.set(slug, [{ index: i, skill }]);
    } else {
      ungroupedByRepo.push({ index: i, skill });
    }
  }

  for (const [slug, entries] of prefixBuckets.entries()) {
    if (entries.length >= 2) {
      repoGroups.push({
        kind: 'prefix',
        key: normalizeSkillGroupKey('prefix', slug),
        label: slug,
        sourceUrl: null,
        skills: entries.map((e) => e.skill),
        updatableSkillIds: [],
      });
    } else {
      ungroupedByRepo.push(...entries);
    }
  }

  repoGroups.sort((a, b) => {
    const kindDiff = (a.kind === 'repo' ? 0 : 1) - (b.kind === 'repo' ? 0 : 1);
    if (kindDiff !== 0) return kindDiff;
    const countDiff = b.skills.length - a.skills.length;
    if (countDiff !== 0) return countDiff;
    return a.label.localeCompare(b.label);
  });

  ungroupedByRepo.sort((a, b) => a.index - b.index);
  const standaloneSkills = ungroupedByRepo.map((entry) => entry.skill);

  return {
    hasRepoGroups: repoGroups.length > 0,
    repoGroups,
    standaloneSkills,
  };
}
