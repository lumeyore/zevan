import type { TranslateFn } from '@/lib/i18n';
import { validateSkillDirNameInput } from './skill-helpers';

export type ParsedGitSourceKind =
  | 'owner_repo'
  | 'github_repo'
  | 'github_subpath'
  | 'github_skill_md'
  | 'git_url';

export interface ParsedGitInputValid {
  valid: true;
  kind: ParsedGitSourceKind;
  normalizedSource: string;
  repoDisplay: string;
  owner?: string;
  repo?: string;
  branch?: string;
  subpath?: string;
}

export interface ParsedGitInputInvalid {
  valid: false;
  reason: 'empty' | 'whitespace' | 'unsupported';
  errorCode?: string | null;
}

export type ParsedGitInputResult = ParsedGitInputValid | ParsedGitInputInvalid;

export const GIT_SOURCE_EXAMPLES = [
  'owner/repo',
  'https://github.com/owner/repo',
  'https://github.com/owner/repo/tree/main/skills/my-skill',
  'https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md',
] as const;

const GIT_SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const GIT_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const ARCHIVE_EXT_RE = /\.(zip|skill)$/i;

function isValidGitSlug(seg: string): boolean {
  return (
    Boolean(seg) && seg !== '.' && seg !== '..' && !seg.startsWith('.') && GIT_SLUG_RE.test(seg)
  );
}

function isValidGitBranch(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (
    branch.startsWith('-') ||
    branch.startsWith('.') ||
    branch.startsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('/') ||
    branch.includes('..') ||
    branch.includes('//')
  ) {
    return false;
  }
  return GIT_BRANCH_RE.test(branch);
}

function stripDotGit(repo: string): string {
  return repo.endsWith('.git') ? repo.slice(0, -4) : repo;
}

const GIT_RECOGNIZE_ERROR_KEYS = {
  empty_source: 'skills.add.gitErrorEmptySource',
  whitespace_in_url: 'skills.add.gitErrorWhitespace',
  unsupported_blob_file: 'skills.add.gitErrorUnsupportedBlob',
  invalid_branch_ref: 'skills.add.gitErrorInvalidBranch',
  invalid_github_url: 'skills.add.gitErrorInvalidGithubUrl',
  invalid_git_source: 'skills.add.gitErrorInvalidSource',
} as const;

/** Formats an invalid Git source parse or backend recognition result using localized copy. */
export function formatGitInputError(parsed: ParsedGitInputInvalid, t: TranslateFn): string {
  const codeKey = parsed.errorCode
    ? GIT_RECOGNIZE_ERROR_KEYS[parsed.errorCode as keyof typeof GIT_RECOGNIZE_ERROR_KEYS]
    : undefined;
  if (codeKey) return t(codeKey);
  if (parsed.reason === 'whitespace') return t('skills.add.gitErrorWhitespace');
  return t('skills.add.gitInvalidTitle');
}

function buildGitHubRefResult(
  owner: string,
  repo: string,
  branch: string,
  tail: readonly string[],
  mode: 'tree' | 'blob',
  requireTail: boolean,
): ParsedGitInputResult {
  if (
    !isValidGitSlug(owner) ||
    !isValidGitSlug(repo) ||
    !isValidGitBranch(branch) ||
    (requireTail && tail.length === 0)
  ) {
    return { valid: false, reason: 'unsupported' };
  }
  const isSkillFile = tail.length > 0 && tail[tail.length - 1].toLowerCase() === 'skill.md';
  const effectiveMode = requireTail ? (isSkillFile ? 'blob' : 'tree') : mode;
  const skillFileMatch = effectiveMode === 'blob' && isSkillFile;
  const subpath = (skillFileMatch ? tail.slice(0, -1) : tail).join('/');
  const normalizedPath = tail.length > 0 ? `/${tail.join('/')}` : '';
  return {
    valid: true,
    kind: skillFileMatch
      ? 'github_skill_md'
      : subpath || requireTail
        ? 'github_subpath'
        : 'github_repo',
    normalizedSource: `https://github.com/${owner}/${repo}/${effectiveMode}/${branch}${normalizedPath}`,
    repoDisplay: `${owner}/${repo}`,
    owner,
    repo,
    branch,
    subpath: subpath || (requireTail ? '.' : undefined),
  };
}

/** Parses GitHub repo URLs, owner/repo shorthand, tree subpaths, and SKILL.md links. */
export function parseSkillGitInput(raw: string): ParsedGitInputResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, reason: 'empty' };
  }
  if (/\s/.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('ext::')) {
    return { valid: false, reason: 'whitespace' };
  }

  // Shorthand: owner/repo
  if (!trimmed.includes('://') && !trimmed.includes(':') && !trimmed.includes('\\')) {
    const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length === 2) {
      const owner = parts[0];
      const repo = stripDotGit(parts[1]);
      if (isValidGitSlug(owner) && isValidGitSlug(repo)) {
        return {
          valid: true,
          kind: 'owner_repo',
          normalizedSource: `${owner}/${repo}`,
          repoDisplay: `${owner}/${repo}`,
          owner,
          repo,
        };
      }
    }
    return { valid: false, reason: 'unsupported' };
  }

  // SSH shorthand: git@host:owner/repo.git
  if (trimmed.startsWith('git@') || trimmed.startsWith('ssh://')) {
    return {
      valid: true,
      kind: 'git_url',
      normalizedSource: trimmed,
      repoDisplay: trimmed,
    };
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return { valid: false, reason: 'unsupported' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'unsupported' };
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (host === 'raw.githubusercontent.com' && segments.length >= 4) {
    const isRefsHeads = segments[2] === 'refs' && segments[3] === 'heads' && segments.length >= 6;
    const branch = isRefsHeads ? segments[4] : segments[2];
    const tail = isRefsHeads ? segments.slice(5) : segments.slice(3);
    return buildGitHubRefResult(segments[0], stripDotGit(segments[1]), branch, tail, 'blob', true);
  }

  if (host === 'github.com' || host === 'www.github.com') {
    if (segments.length < 2) {
      return { valid: false, reason: 'unsupported' };
    }
    const owner = segments[0];
    const repo = stripDotGit(segments[1]);
    if (!isValidGitSlug(owner) || !isValidGitSlug(repo)) {
      return { valid: false, reason: 'unsupported' };
    }
    if (segments.length === 2) {
      return {
        valid: true,
        kind: 'github_repo',
        normalizedSource: `https://github.com/${owner}/${repo}`,
        repoDisplay: `${owner}/${repo}`,
        owner,
        repo,
      };
    }

    const mode = segments[2];
    if ((mode === 'tree' || mode === 'blob') && segments.length >= 4) {
      return buildGitHubRefResult(owner, repo, segments[3], segments.slice(4), mode, false);
    }

    return { valid: false, reason: 'unsupported' };
  }

  // Generic HTTP(S) Git URL (GitLab, Gitee, self-hosted)
  if (segments.length >= 2) {
    const cleanUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    return {
      valid: true,
      kind: 'git_url',
      normalizedSource: cleanUrl,
      repoDisplay: `${parsed.host}/${segments.slice(0, 2).join('/')}`,
    };
  }

  return { valid: false, reason: 'unsupported' };
}

/** Converts a human-readable skill name into a safe kebab-case folder name. */
export function slugifySkillDirName(displayName: string): string {
  const trimmed = displayName.trim().toLowerCase();
  if (!trimmed) return '';
  const ascii = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[/\\:*?"<>|\0]+/g, ' ')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  return ascii.slice(0, 128).replace(/[.\s-]+$/g, '');
}

export interface BlankSkillValidationResult {
  effectiveDirName: string;
  previewPath: string;
  errorKind: 'empty' | 'invalid' | 'duplicate' | null;
  errorMessage: string | null;
  needsManualDirName: boolean;
}

/** Validates blank skill form input and checks case-insensitive folder collisions. */
export function validateBlankSkillForm(options: {
  displayName: string;
  dirName: string;
  dirNameTouched: boolean;
  existingDirNames: readonly string[];
  storeDir?: string | null;
  t: TranslateFn;
  duplicateMessage: (name: string) => string;
}): BlankSkillValidationResult {
  const effectiveDirName = (
    options.dirNameTouched ? options.dirName : slugifySkillDirName(options.displayName)
  ).trim();
  const baseDir = (options.storeDir?.trim() || '~/.zevan/skills').replace(/[\\/]+$/, '');
  const previewPath = effectiveDirName ? `${baseDir}/${effectiveDirName}` : `${baseDir}/…`;

  if (!effectiveDirName) {
    const needsManualDirName = options.displayName.trim().length > 0;
    return {
      effectiveDirName: '',
      previewPath,
      errorKind: 'empty',
      errorMessage: needsManualDirName ? options.t('skills.add.blankNeedsManualDir') : null,
      needsManualDirName,
    };
  }

  const formatError = validateSkillDirNameInput(effectiveDirName, options.t);
  if (formatError) {
    return {
      effectiveDirName,
      previewPath,
      errorKind: 'invalid',
      errorMessage: formatError,
      needsManualDirName: false,
    };
  }

  const lower = effectiveDirName.toLowerCase();
  const isDup = options.existingDirNames.some((name) => name.trim().toLowerCase() === lower);
  if (isDup) {
    return {
      effectiveDirName,
      previewPath,
      errorKind: 'duplicate',
      errorMessage: options.duplicateMessage(effectiveDirName),
      needsManualDirName: false,
    };
  }

  return {
    effectiveDirName,
    previewPath,
    errorKind: null,
    errorMessage: null,
    needsManualDirName: false,
  };
}

export type DroppedLocalClassification =
  | { kind: 'archive-file'; file: File }
  | { kind: 'archive-path'; path: string }
  | { kind: 'directory-path'; path: string }
  | { kind: 'folder-browser-unsupported' }
  | { kind: 'unsupported' };

interface DesktopFileWithPath extends File {
  path?: string;
}

/** Classifies a drag-and-drop payload into an archive file, local folder path, or error. */
export function classifyDroppedLocalSource(
  dataTransfer: Pick<DataTransfer, 'files' | 'items'> | null | undefined,
): DroppedLocalClassification {
  const files = dataTransfer?.files ? Array.from(dataTransfer.files) : [];
  const items = dataTransfer?.items ? Array.from(dataTransfer.items) : [];
  const firstFile = files[0] as DesktopFileWithPath | undefined;

  if (firstFile) {
    const nativePath = typeof firstFile.path === 'string' ? firstFile.path.trim() : '';
    if (ARCHIVE_EXT_RE.test(firstFile.name)) {
      return nativePath
        ? { kind: 'archive-path', path: nativePath }
        : { kind: 'archive-file', file: firstFile };
    }
    const firstEntry = items[0]?.webkitGetAsEntry?.();
    if (firstEntry?.isDirectory) {
      return nativePath
        ? { kind: 'directory-path', path: nativePath }
        : { kind: 'folder-browser-unsupported' };
    }
    if (nativePath && !firstFile.type && firstFile.size === 0) {
      return { kind: 'directory-path', path: nativePath };
    }
    return { kind: 'unsupported' };
  }

  return { kind: 'unsupported' };
}

export interface ProjectReturnGuardState {
  canReturnToProject: boolean;
  projectSwitched: boolean;
  targetProjectId: string | null;
}

/** Evaluates whether a project-initiated add flow may safely return to its originating project. */
export function resolveProjectReturnGuard(
  boundProjectId: string | null,
  currentProjectId: string | null,
): ProjectReturnGuardState {
  if (!boundProjectId) {
    return { canReturnToProject: false, projectSwitched: false, targetProjectId: null };
  }
  if (currentProjectId !== boundProjectId) {
    return { canReturnToProject: false, projectSwitched: true, targetProjectId: null };
  }
  return { canReturnToProject: true, projectSwitched: false, targetProjectId: boundProjectId };
}

/** Captures the currently focused DOM element for focus restoration on modal close. */
export function captureActiveTrigger(): HTMLElement | null {
  return typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
}

/** Safely restores keyboard focus to the original trigger element if still connected. */
export function restoreFocusToTrigger(
  explicitTarget?: HTMLElement | (() => HTMLElement | null) | null,
  capturedTarget?: HTMLElement | null,
): void {
  const resolved = typeof explicitTarget === 'function' ? explicitTarget() : explicitTarget;
  const candidate = resolved ?? capturedTarget ?? null;
  if (candidate && typeof candidate.focus === 'function') {
    const isConnected = 'isConnected' in candidate ? candidate.isConnected !== false : true;
    if (isConnected) {
      candidate.focus();
    }
  }
}
