import { getErrorMessage } from '@/lib/format';
import type {
  ClientInstalledViewDto,
  SkillClientDto,
  SkillScopeConflictDto,
  SkillSecurityWarningDto,
} from '@/lib/generated';
import type { TranslateFn } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import type { MessageKey } from '@/locales/types';

const FALLBACK_REASON_SLUGS: Record<string, string> = {
  windows_junction_incompatible: 'windowsJunctionIncompatible',
  wsl_path: 'wslPath',
  symlink_unsupported: 'symlinkUnsupported',
};

const SECURITY_WARNING_SLUGS: Record<string, string> = {
  secret_leak: 'secretLeak',
  risky_command: 'riskyCommand',
  symlink_escape: 'symlinkEscape',
  dynamic_shell_preprocess: 'dynamicShellPreprocess',
  frontmatter_hooks: 'frontmatterHooks',
  broad_allowed_tools: 'broadAllowedTools',
  invisible_unicode: 'invisibleUnicode',
  hidden_prompt_injection: 'hiddenPromptInjection',
  binary_artifact: 'binaryArtifact',
  dangling_symlink: 'danglingSymlink',
};

/** Returns whether a client target reads the global shared directory (~/.agents/skills). */
export function doesClientReadGlobalUniversal(
  client: Pick<SkillClientDto, 'readsShared' | 'readsGlobalUniversal'>,
): boolean {
  return client.readsGlobalUniversal ?? client.readsShared;
}

/** Maps a backend install fallback code to user-facing copy without exposing enum identifiers. */
export function formatInstallFallbackReason(reason: string, t: TranslateFn): string {
  const slug = FALLBACK_REASON_SLUGS[reason.trim()] ?? 'generic';
  return t(`skills.fallback.${slug}` as MessageKey);
}

function extractFallbackCode(rawEntry: string): string {
  const idx = rawEntry.indexOf(':');
  return idx >= 0 ? rawEntry.slice(idx + 1).trim() : rawEntry.trim();
}

/** Summarizes batch or multi-client fallback entries into a single concise explanation. */
export function summarizeInstallFallbackReasons(
  reasons: readonly string[],
  t: TranslateFn,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of reasons) {
    const code = extractFallbackCode(raw);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    lines.push(formatInstallFallbackReason(code, t));
  }
  return lines.length > 0 ? lines.join(' ') : formatInstallFallbackReason('', t);
}

/** Emits a completion toast with optional fallback summary or reload guidance. */
function emitInstallToast(
  title: string,
  detail: string | undefined,
  t: TranslateFn,
  includeReloadHint: boolean,
): void {
  if (detail) {
    appToast.info(title, detail);
  } else if (includeReloadHint) {
    appToast.success(title, t('skills.toast.reloadHint'));
  } else {
    appToast.success(title);
  }
}

/** Emits a single install/sync/repair completion toast with fallback or reload guidance. */
export function notifySkillInstallOutcome(
  title: string,
  fallbackReason: string | null | undefined,
  t: TranslateFn,
  includeReloadHint = false,
): void {
  emitInstallToast(
    title,
    fallbackReason ? formatInstallFallbackReason(fallbackReason, t) : undefined,
    t,
    includeReloadHint,
  );
}

/** Emits a batch install toast with consolidated fallback reasons or reload guidance. */
export function notifyBatchInstallOutcome(
  title: string,
  fallbackReasons: readonly string[],
  t: TranslateFn,
  includeReloadHint = true,
): void {
  emitInstallToast(
    title,
    fallbackReasons.length > 0 ? summarizeInstallFallbackReasons(fallbackReasons, t) : undefined,
    t,
    includeReloadHint,
  );
}

/** Maps a global-vs-project scope precedence conflict into a localized explanation. */
export function formatScopeConflictHint(
  conflict: Pick<SkillScopeConflictDto, 'scopePrecedence'>,
  t: TranslateFn,
): string {
  if (conflict.scopePrecedence === 'user_over_project') {
    return t('skills.scopeConflict.userOverProject');
  }
  if (conflict.scopePrecedence === 'project_over_user') {
    return t('skills.scopeConflict.projectOverUser');
  }
  return t('skills.scopeConflict.generic');
}

/** Returns localized copy explaining universal-vs-client directory shadowing. */
export function formatShadowWarningHint(t: TranslateFn): string {
  return t('skills.shadowWarning.tip');
}

/** Formats an install conflict prompt, blocking overwrite confirmation on Git-tracked targets. */
export function formatInstallConflictDialog(
  conflict: { targetPath: string; existingFileCount: number; gitTracked?: boolean | null },
  skillName: string,
  t: TranslateFn,
  variant: 'library' | 'project' = 'library',
): {
  title: string;
  description: string;
  confirmText: string;
  hideConfirm: boolean;
} {
  if (conflict.gitTracked) {
    return {
      title: t('skills.library.conflictGitTrackedTitle'),
      description: t('skills.library.conflictGitTrackedDesc', { path: conflict.targetPath }),
      confirmText: '',
      hideConfirm: true,
    };
  }
  if (variant === 'project') {
    return {
      title: t('skills.project.conflictTitle', { name: skillName }),
      description: t('skills.project.conflictDesc', {
        path: conflict.targetPath,
        count: conflict.existingFileCount,
      }),
      confirmText: t('skills.project.conflictConfirm'),
      hideConfirm: false,
    };
  }
  return {
    title: t('skills.library.conflictTitle'),
    description: t('skills.library.conflictDesc', {
      path: conflict.targetPath,
      files: conflict.existingFileCount,
      name: skillName,
    }),
    confirmText: t('skills.library.conflictConfirm'),
    hideConfirm: false,
  };
}

const GIT_INSPECT_FALLBACK_KEYS = [
  ['git binary unavailable', 'skills.add.fallbackGitUnavailable', false],
  ['git clone fallback', 'skills.add.fallbackGitFailed', false],
  ['https archive download requested', 'skills.add.fallbackArchiveRequested', true],
] as const;

/** Maps a Git inspect/pull fallbackReason string into concise localized text. */
export function formatGitInspectFallbackReason(
  reason: string | null | undefined,
  t: TranslateFn,
): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const [pattern, key, exact] of GIT_INSPECT_FALLBACK_KEYS) {
    if (exact ? lower === pattern : lower.startsWith(pattern)) return t(key);
  }
  return trimmed;
}

/** Formats parent directory symlink/junction alias guidance for Local Skills path headers. */
export function formatDirLinkAliasHint(
  aliasedToTargetId: string | null | undefined,
  clients: readonly Pick<ClientInstalledViewDto, 'targetId' | 'displayName'>[],
  t: TranslateFn,
): string {
  const alias = aliasedToTargetId?.trim();
  if (!alias) {
    return t('skills.local.dirLinkGenericTip');
  }
  if (alias === 'shared') {
    return t('skills.local.dirLinkSharedTip');
  }
  const matched = clients.find((c) => c.targetId === alias);
  return t('skills.local.dirLinkTargetTip', { target: matched?.displayName || alias });
}

const POSIX_SYSTEM_ROOT_SEGMENTS = new Set(
  'etc|usr|bin|sbin|dev|proc|sys|boot|lib|lib64|system|library'.split('|'),
);

const POSIX_BARE_TOP_SEGMENTS = new Set(
  'users|home|tmp|var|opt|root|volumes|applications|private'.split('|'),
);

const WINDOWS_SYSTEM_ROOT_SEGMENTS = new Set(
  'windows|program files|program files (x86)|programdata|system volume information|$recycle.bin|recovery'.split(
    '|',
  ),
);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 32) return true;
  }
  return false;
}

function hasInvalidManagedDirSegment(segments: readonly string[]): boolean {
  return segments.some(
    (seg) =>
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg !== seg.trim() ||
      seg.endsWith('.') ||
      /[:*?"<>|]/.test(seg),
  );
}

function splitValidSegments(rawRest: string): string[] | null {
  const segments = rawRest.replace(/[\\/]+$/, '').split(/[\\/]/);
  return segments.length > 0 && !hasInvalidManagedDirSegment(segments) ? segments : null;
}

/** Validates that a managed directory path points to a dedicated directory rather than roots, bare home, or OS dirs. */
export function isSafeManagedDirPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;

  if (trimmed.startsWith('~')) {
    const match = /^~[\\/](.+)$/.exec(trimmed);
    if (!match || /^[\\/~]|^[a-zA-Z]:/.test(match[1])) return false;
    const segments = splitValidSegments(match[1]);
    return Boolean(segments && !(segments.length === 1 && segments[0].toLowerCase() === 'library'));
  }

  if (/^[a-zA-Z]:/.test(trimmed)) {
    const match = /^[a-zA-Z]:[\\/](.+)$/.exec(trimmed);
    if (!match || /^[\\/]/.test(match[1])) return false;
    const segments = splitValidSegments(match[1]);
    if (!segments) return false;
    const first = segments[0].toLowerCase();
    return !WINDOWS_SYSTEM_ROOT_SEGMENTS.has(first) && !(first === 'users' && segments.length <= 2);
  }

  if (trimmed.startsWith('\\\\')) {
    const segments = splitValidSegments(trimmed.slice(2));
    return Boolean(segments && segments.length >= 3);
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const rest = trimmed.slice(1).replace(/\/+$/, '');
    if (!rest) return false;
    const segments = rest.split('/');
    if (hasInvalidManagedDirSegment(segments)) return false;
    const first = segments[0].toLowerCase();
    return (
      !POSIX_SYSTEM_ROOT_SEGMENTS.has(first) &&
      !(segments.length === 1 && POSIX_BARE_TOP_SEGMENTS.has(first)) &&
      !((first === 'home' || first === 'users') && segments.length <= 2)
    );
  }

  return false;
}

/** Invokes a native directory picker and routes safe/unsafe/browser-fallback outcomes uniformly. */
export async function pickSafeManagedDirectory(opts: {
  initialDir?: string;
  pick: (initialDir?: string) => Promise<string | null>;
  isDesktop: boolean;
  t: TranslateFn;
  errorTitle: string;
  onPicked: (path: string, unsafeMsg: string | null) => Promise<void> | void;
  onBrowserFallback?: () => void;
}): Promise<void> {
  try {
    const picked = await opts.pick(opts.initialDir);
    if (picked?.trim()) {
      const clean = picked.trim();
      const unsafeMsg = isSafeManagedDirPath(clean)
        ? null
        : opts.t('skills.clients.globalDirUnsafe');
      await opts.onPicked(clean, unsafeMsg);
      return;
    }
    if (!opts.isDesktop) {
      if (opts.onBrowserFallback) opts.onBrowserFallback();
      else appToast.neutral(opts.t('common.tauriNotDesktop'));
    }
  } catch (err: unknown) {
    appToast.error(opts.errorTitle, getErrorMessage(err));
  }
}

/** Splits a comma-separated tag input string into trimmed, non-empty tag names. */
export function parseCommaTags(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Toggles one key in a selection Set, returning a shallow copy. */
export function toggleSelectionSet<T>(prev: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(prev);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Prunes a selection Set against currently visible keys, returning the same Set reference when unchanged. */
export function pruneSelectionSet<T>(prev: Set<T>, visible: ReadonlySet<T>): Set<T> {
  if (prev.size === 0) return prev;
  let changed = false;
  const next = new Set<T>();
  for (const item of prev) {
    if (visible.has(item)) next.add(item);
    else changed = true;
  }
  return changed ? next : prev;
}

/** Runs an async skill task with optional busy flag toggle and localized error toast. */
export async function runSkillTaskWithToast(
  errorTitle: string,
  task: () => Promise<void>,
  setBusy?: (busy: boolean) => void,
): Promise<boolean> {
  setBusy?.(true);
  try {
    await task();
    return true;
  } catch (err) {
    appToast.error(errorTitle, getErrorMessage(err));
    return false;
  } finally {
    setBusy?.(false);
  }
}

/** Formats a static pre-import security warning with localized label and hint when known. */
export function formatSecurityWarning(
  warning: Pick<SkillSecurityWarningDto, 'code' | 'category' | 'filePath' | 'line' | 'message'>,
  t: TranslateFn,
): { label: string; hint: string; location: string } {
  const slug = SECURITY_WARNING_SLUGS[(warning.code ?? warning.category ?? '').trim()];
  const location = warning.line > 0 ? `${warning.filePath}:${warning.line}` : warning.filePath;
  if (slug) {
    return {
      label: t(`skills.security.${slug}Label` as MessageKey),
      hint: t(`skills.security.${slug}Hint` as MessageKey),
      location,
    };
  }
  return {
    label: warning.category.trim() || t('skills.security.unknownLabel'),
    hint: warning.message,
    location,
  };
}
