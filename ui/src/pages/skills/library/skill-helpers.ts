import type {
  SkillAgentStripTarget,
  SkillClientInstallStatus,
  SkillDiffLineInput,
  SkillFileEntry,
  SkillStripProjectTag,
  SkillStripProjectTarget,
} from '@/components/skills';
import { findPresetClient } from '@/lib/format';
import type { TranslateFn } from '@/lib/i18n';
import { doesClientReadGlobalUniversal } from '@/lib/skill-boundary';
import type {
  SkillClientDto,
  SkillFileNodeDto,
  SkillInstallDto,
  SkillSummaryDto,
} from '@/lib/skills-api';
import { formatBytesShort } from '@/lib/utils';

export const SHARED_TARGET_ID = 'shared';

/** Returns the shared directory install record for a library skill when present. */
export function findSharedInstall(
  skill: Pick<SkillSummaryDto, 'installs'>,
): SkillInstallDto | null {
  return (
    skill.installs.find(
      (inst) => inst.targetKind === 'shared' || inst.targetId === SHARED_TARGET_ID,
    ) ?? null
  );
}

/** Returns the shared directory target descriptor from the target list. */
export function findSharedTarget(targets: readonly SkillClientDto[]): SkillClientDto | null {
  return targets.find((t) => t.targetKind === 'shared' || t.id === SHARED_TARGET_ID) ?? null;
}

/** Computes SharedDirBadge status and active state from a skill's install list. */
export function getSharedBadgeState(skill: Pick<SkillSummaryDto, 'installs'>): {
  active: boolean;
  status: Exclude<SkillClientInstallStatus, 'via_shared' | 'partial'>;
  install: SkillInstallDto | null;
} {
  const sharedInstall = findSharedInstall(skill);
  if (!sharedInstall) {
    return { active: false, status: 'not_installed', install: null };
  }
  if (sharedInstall.health === 'broken') {
    return { active: true, status: 'broken', install: sharedInstall };
  }
  if (sharedInstall.health === 'stale') {
    return { active: true, status: 'stale', install: sharedInstall };
  }
  return { active: true, status: 'installed', install: sharedInstall };
}

/** Normalizes a managed skill directory path for cross-platform equality checks. */
export function normalizeSkillDirPath(path: string | null | undefined): string {
  const trimmed = (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^[A-Z]:\//.test(trimmed) ? `${trimmed[0].toLowerCase()}${trimmed.slice(1)}` : trimmed;
}

/** Checks whether a client's effective global directory resolves to the universal shared folder. */
export function clientSharesUniversalDir(
  client: Pick<SkillClientDto, 'globalDir' | 'readsShared' | 'readsGlobalUniversal'> | undefined,
  sharedGlobalDir: string | null | undefined,
): boolean {
  if (!client || !doesClientReadGlobalUniversal(client)) return false;
  const clientDirNorm = normalizeSkillDirPath(client.globalDir);
  if (!clientDirNorm) return false;
  const sharedDirNorm = normalizeSkillDirPath(sharedGlobalDir);
  return sharedDirNorm
    ? clientDirNorm === sharedDirNorm
    : clientDirNorm.endsWith('/.agents/skills');
}

/** Maps client target metadata and live skill installs into `AgentIconStrip` descriptors. */
export function buildClientStripTargets(
  skill: Pick<SkillSummaryDto, 'installs' | 'indirectClients'>,
  targets: readonly SkillClientDto[],
): SkillAgentStripTarget[] {
  const sharedDir = findSharedTarget(targets)?.globalDir;
  const sharedInstall = findSharedInstall(skill);
  const sharedHealthy = Boolean(sharedInstall && sharedInstall.health !== 'broken');
  const indirectSet = new Set(skill.indirectClients);

  const clientInstallMap = new Map<string, SkillInstallDto>();
  for (const inst of skill.installs) {
    if (inst.targetKind === 'client') {
      clientInstallMap.set(inst.targetId, inst);
    }
  }

  return targets
    .filter((t) => t.targetKind === 'client' && t.id !== SHARED_TARGET_ID)
    .map((client) => {
      const readsGlobal = doesClientReadGlobalUniversal(client);
      const scopeMeta = {
        detected: client.detected,
        isCustom: client.isCustom,
        hasPathOverride: client.hasPathOverride,
        sharesUniversalDir: clientSharesUniversalDir(client, sharedDir),
      };
      const direct = clientInstallMap.get(client.id);
      if (direct) {
        let status: SkillClientInstallStatus = 'installed';
        if (direct.health === 'broken') status = 'broken';
        else if (direct.health === 'stale') status = 'stale';
        return {
          id: client.id,
          clientKind: client.iconId || client.id,
          name: client.displayName,
          status,
          delivery: direct.mode === 'copy' ? 'copy' : 'symlink',
          targetPath: direct.targetPath,
          ...scopeMeta,
        };
      }

      const isViaShared =
        client.readsGlobalUniversal === false
          ? false
          : indirectSet.has(client.id) || (sharedHealthy && readsGlobal);
      if (isViaShared) {
        return {
          id: client.id,
          clientKind: client.iconId || client.id,
          name: client.displayName,
          status: 'via_shared',
          delivery: 'shared_dir',
          targetPath: sharedInstall?.targetPath ?? null,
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
}

/** Filters library skills by search query (`dirName`, `displayName`, `description`, `variantNote`) and selected tag ID. */
export function filterLibrarySkills(
  skills: readonly SkillSummaryDto[],
  query: string,
  selectedTagId: string | null,
): SkillSummaryDto[] {
  const needle = query.trim().toLowerCase();
  return skills.filter((skill) => {
    if (selectedTagId && !skill.tags.some((tag) => tag.id === selectedTagId)) {
      return false;
    }
    if (!needle) return true;
    return (
      skill.dirName.toLowerCase().includes(needle) ||
      skill.displayName.toLowerCase().includes(needle) ||
      skill.description.toLowerCase().includes(needle) ||
      (skill.variantNote ?? '').toLowerCase().includes(needle)
    );
  });
}

/** Counts registered project installations for a library skill. */
export function getProjectInstallCount(skill: Pick<SkillSummaryDto, 'installs'>): number {
  let count = 0;
  for (const inst of skill.installs) {
    if (inst.targetKind === 'project') count += 1;
  }
  return count;
}

export interface LibraryProjectMeta {
  id: string;
  name: string;
  color?: string | null;
}

/** Resolves unique route-color-dot project tags installed for a single library skill. */
export function buildSkillProjectTags(
  skill: Pick<SkillSummaryDto, 'installs'>,
  projects: readonly LibraryProjectMeta[] = [],
): SkillStripProjectTag[] {
  const metaById = new Map(projects.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const tags: SkillStripProjectTag[] = [];
  for (const inst of skill.installs) {
    if (inst.targetKind !== 'project' || seen.has(inst.targetId)) continue;
    seen.add(inst.targetId);
    const meta = metaById.get(inst.targetId);
    tags.push({
      id: inst.targetId,
      name: meta?.name?.trim() || inst.targetName || inst.targetId,
      color: meta?.color ?? null,
    });
  }
  return tags;
}

/** Maps registered projects into quick-toggle descriptors for a single library skill. */
export function buildSkillProjectStripTargets(
  skill: Pick<SkillSummaryDto, 'installs'>,
  projects: readonly LibraryProjectMeta[],
): SkillStripProjectTarget[] {
  const installByProject = new Map<string, SkillInstallDto>();
  for (const inst of skill.installs) {
    if (inst.targetKind === 'project' && !installByProject.has(inst.targetId)) {
      installByProject.set(inst.targetId, inst);
    }
  }
  return projects.map((project) => {
    const inst = installByProject.get(project.id);
    const status: SkillStripProjectTarget['status'] = !inst
      ? 'not_installed'
      : inst.health === 'broken'
        ? 'broken'
        : inst.health === 'stale'
          ? 'stale'
          : 'installed';
    return {
      id: project.id,
      name: project.name || project.id,
      color: project.color ?? null,
      status,
    };
  });
}

/** Computes aggregate tri-state project descriptors and installed tags for a library skill group. */
export function buildGroupProjectStripState(
  skills: readonly Pick<SkillSummaryDto, 'installs'>[],
  projects: readonly LibraryProjectMeta[],
): {
  projectTargets: SkillStripProjectTarget[];
  projectTags: SkillStripProjectTag[];
} {
  const metaById = new Map(projects.map((item) => [item.id, item]));
  const activeCountByProject = new Map<string, number>();
  const fallbackNameByProject = new Map<string, string>();
  for (const skill of skills) {
    const seenForSkill = new Set<string>();
    for (const inst of skill.installs) {
      if (inst.targetKind !== 'project' || seenForSkill.has(inst.targetId)) continue;
      seenForSkill.add(inst.targetId);
      activeCountByProject.set(inst.targetId, (activeCountByProject.get(inst.targetId) ?? 0) + 1);
      if (!fallbackNameByProject.has(inst.targetId)) {
        fallbackNameByProject.set(inst.targetId, inst.targetName || inst.targetId);
      }
    }
  }

  const projectTargets: SkillStripProjectTarget[] = projects.map((project) => {
    const installedCount = activeCountByProject.get(project.id) ?? 0;
    if (installedCount === 0) {
      return {
        id: project.id,
        name: project.name || project.id,
        color: project.color ?? null,
        status: 'not_installed',
      };
    }
    if (installedCount < skills.length) {
      return {
        id: project.id,
        name: project.name || project.id,
        color: project.color ?? null,
        status: 'partial',
        partialCountText: `${installedCount}/${skills.length}`,
      };
    }
    return {
      id: project.id,
      name: project.name || project.id,
      color: project.color ?? null,
      status: 'installed',
    };
  });

  const projectTags: SkillStripProjectTag[] = [];
  const addedIds = new Set<string>();
  for (const project of projects) {
    if ((activeCountByProject.get(project.id) ?? 0) > 0) {
      addedIds.add(project.id);
      projectTags.push({
        id: project.id,
        name: project.name || project.id,
        color: project.color ?? null,
      });
    }
  }
  for (const [projectId, count] of activeCountByProject.entries()) {
    if (count > 0 && !addedIds.has(projectId)) {
      const meta = metaById.get(projectId);
      projectTags.push({
        id: projectId,
        name: meta?.name?.trim() || fallbackNameByProject.get(projectId) || projectId,
        color: meta?.color ?? null,
      });
    }
  }

  return { projectTargets, projectTags };
}

/** Parses unified diff strings emitted by `zevan-core` into `SkillDiffViewer` line descriptors. */
export function parseUnifiedDiffToLines(unifiedDiff: string): SkillDiffLineInput[] {
  if (!unifiedDiff) return [];
  const rawLines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');
  const parsed: SkillDiffLineInput[] = [];
  const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (i === rawLines.length - 1 && line === '') continue;

    if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      continue;
    }
    const hunkMatch = HUNK_RE.exec(line);
    if (hunkMatch) {
      oldCursor = Number.parseInt(hunkMatch[1], 10);
      newCursor = Number.parseInt(hunkMatch[2], 10);
      inHunk = true;
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) {
      continue;
    }
    if (!inHunk) {
      parsed.push({ kind: 'ctx', text: line });
      continue;
    }

    if (line.startsWith('+')) {
      parsed.push({ kind: 'add', newLine: newCursor, text: line.slice(1) });
      newCursor += 1;
    } else if (line.startsWith('-')) {
      parsed.push({ kind: 'del', oldLine: oldCursor, text: line.slice(1) });
      oldCursor += 1;
    } else if (line.startsWith(' ')) {
      parsed.push({
        kind: 'ctx',
        oldLine: oldCursor,
        newLine: newCursor,
        text: line.slice(1),
      });
      oldCursor += 1;
      newCursor += 1;
    } else {
      parsed.push({ kind: 'ctx', text: line });
    }
  }

  return parsed;
}

const toPosixSlashes = (p: string): string => p.replace(/\\/g, '/');

/** Converts backend `SkillFileNodeDto` entries into `SkillFileWorkbench` descriptors. */
export function mapFileNodesToEntries(nodes: readonly SkillFileNodeDto[]): SkillFileEntry[] {
  return nodes.map((node) => {
    const normalized = toPosixSlashes(node.relPath).replace(/^\/+|\/+$/g, '');
    const parts = normalized.split('/');
    return {
      path: normalized,
      name: parts[parts.length - 1] || normalized,
      sizeBytes: node.sizeBytes,
      isBinary: node.isBinary,
      isTooLarge: node.isTooLarge,
    };
  });
}

/** Chooses the default active file inside a skill tree, preferring `SKILL.md` case-insensitively. */
export function pickDefaultSkillFilePath(nodes: readonly SkillFileNodeDto[]): string | null {
  if (nodes.length === 0) return null;
  const skillMd = nodes.find((n) => toPosixSlashes(n.relPath).toLowerCase() === 'skill.md');
  return toPosixSlashes((skillMd ?? nodes[0]).relPath);
}

/** Keeps the current active path if still present case-insensitively, else picks the default file. */
export function resolveNextSkillFilePath(
  nodes: readonly SkillFileNodeDto[],
  prev: string | null,
): string | null {
  if (prev) {
    const prevNorm = toPosixSlashes(prev);
    const exact = nodes.find((n) => toPosixSlashes(n.relPath) === prevNorm);
    if (exact) return prevNorm;
    const lower = prevNorm.toLowerCase();
    const insensitive = nodes.find((n) => toPosixSlashes(n.relPath).toLowerCase() === lower);
    if (insensitive) return toPosixSlashes(insensitive.relPath);
  }
  return pickDefaultSkillFilePath(nodes);
}

/** Localizes known backend git inspection fallback reasons for UI banners. */
export { formatGitInspectFallbackReason } from '@/lib/skill-boundary';

const SOURCE_LABEL_KEYS = {
  git: 'skills.detail.sourceGit',
  archive: 'skills.detail.sourceArchive',
  adopted: 'skills.detail.sourceAdopted',
} as const;

const EXTRA_CLIENT_LABELS: Record<string, string> = {
  'roo-code': 'Roo Code',
};

/** Formats source provenance label for a library skill. */
export function formatSourceLabel(
  skill: Pick<SkillSummaryDto, 'sourceType' | 'sourceRef'>,
  t: TranslateFn,
  targets?: readonly Pick<SkillClientDto, 'id' | 'displayName'>[],
): string {
  if (skill.sourceType === 'blank') return t('skills.detail.sourceBlank');
  const rawRef = skill.sourceRef?.trim() ?? '';
  if (rawRef) {
    const looksLikeSourceToken =
      skill.sourceType === 'adopted' ||
      (!rawRef.includes('/') && !rawRef.includes('\\') && !rawRef.includes(':'));
    if (looksLikeSourceToken) {
      const normalized = rawRef.toLowerCase();
      if (normalized === 'shared' || normalized === 'universal') {
        return t('skills.sharedDir.label');
      }
      const matchedTarget = targets?.find((target) => target.id.toLowerCase() === normalized);
      if (matchedTarget) {
        return matchedTarget.displayName;
      }
      const preset = findPresetClient(rawRef);
      if (preset) {
        return preset.name;
      }
      if (EXTRA_CLIENT_LABELS[normalized]) {
        return EXTRA_CLIENT_LABELS[normalized];
      }
    }
    return rawRef;
  }
  const fallbackKey =
    SOURCE_LABEL_KEYS[skill.sourceType as keyof typeof SOURCE_LABEL_KEYS] ??
    'skills.common.localImport';
  return t(fallbackKey);
}

/** Formats byte counts into readable short units (`B`, `KB`, `MB`). */
export { formatBytesShort };

/** Validates a skill directory name mirroring Rust `validate_skill_dir_name`. */
export function validateSkillDirNameInput(raw: string, t: TranslateFn): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return t('skills.add.dirNameInvalidEmpty');
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('.') ||
    trimmed.endsWith(' ') ||
    trimmed.length > 128 ||
    /[/\\:*?"<>|\0]/.test(trimmed)
  ) {
    return t('skills.add.dirNameInvalidChars');
  }
  return null;
}

/** Converts a browser `File` binary buffer into base64 for archive inspection outside Tauri desktop. */
export async function readFileAsBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
