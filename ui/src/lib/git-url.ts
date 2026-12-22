import { translate } from '@/lib/locale-store';
import { launchDesktopBrowserUrl } from '@/lib/tauri';

const SCP_SSH_RE = /^(?:[A-Za-z0-9._-]+@)?([^:/\s"'\\]+):([^#\s?]+)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** Returns true when string contains whitespace, quotes, backslashes, or ASCII control chars */
export function hasUnsafeWebUrlChars(value: string): boolean {
  if (/[\s"'\\]/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validate a clean http/https external web URL without credentials or illegal characters */
export function sanitizeWebUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || hasUnsafeWebUrlChars(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function stripTrailingGitSuffix(seg: string): string {
  return seg.replace(/\.git$/i, '');
}

export function parseScpGitRemote(raw: string): { host: string; segments: string[] } | null {
  const scpMatch = SCP_SSH_RE.exec(raw);
  if (!scpMatch) return null;
  const host = scpMatch[1].toLowerCase().replace(/^www\./, '');
  if (!host || host.startsWith('-')) return null;
  if (!raw.includes('@') && !host.includes('.')) return null;
  return { host, segments: scpMatch[2].split('/').filter(Boolean) };
}

export function stripGitTreeSuffix(segments: readonly string[], isGitLabHost: boolean): string[] {
  const dashIdx = segments.indexOf('-');
  if (dashIdx >= 2 && (segments[dashIdx + 1] === 'tree' || segments[dashIdx + 1] === 'blob')) {
    return segments.slice(0, dashIdx);
  }
  if (!isGitLabHost && segments.length >= 4 && (segments[2] === 'tree' || segments[2] === 'blob')) {
    return segments.slice(0, 2);
  }
  return [...segments];
}

function extractGitBranchHintFromSegments(
  segments: readonly string[],
  isGitLabHost: boolean,
): string | null {
  const dashIdx = segments.indexOf('-');
  if (
    dashIdx >= 2 &&
    (segments[dashIdx + 1] === 'tree' || segments[dashIdx + 1] === 'blob') &&
    segments[dashIdx + 2]
  ) {
    return segments[dashIdx + 2];
  }
  if (
    !isGitLabHost &&
    segments.length >= 4 &&
    (segments[2] === 'tree' || segments[2] === 'blob') &&
    segments[3]
  ) {
    return segments[3];
  }
  return null;
}

/** Parses an HTTP(S), SSH, or SCP-style Git URL into a clean HTTPS/HTTP repository root URL */
export function buildGitRepoWebUrl(sourceUrl?: string | null): string | null {
  const raw = sourceUrl?.trim();
  if (!raw || hasUnsafeWebUrlChars(raw)) return null;

  if (!SCHEME_RE.test(raw)) {
    const scp = parseScpGitRemote(raw);
    if (!scp) return null;
    const repoSegs = stripGitTreeSuffix(scp.segments, scp.host === 'gitlab.com').map(
      (seg, idx, arr) => (idx === arr.length - 1 ? stripTrailingGitSuffix(seg) : seg),
    );
    if (repoSegs.length < 2 || repoSegs.some((seg) => !seg || seg === '.' || seg === '..')) {
      return null;
    }
    const finalSegs = scp.host === 'github.com' ? repoSegs.slice(0, 2) : repoSegs;
    return `https://${scp.host}/${finalSegs.map((seg) => encodeURIComponent(seg)).join('/')}`;
  }

  const normalized = raw.replace(/^git\+/i, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:' && proto !== 'ssh:') {
    return null;
  }
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith('-')) return null;

  const isKnownWww = rawHost === 'www.github.com' || rawHost === 'www.gitlab.com';
  const host = isKnownWww ? rawHost.slice(4) : rawHost;
  const scheme = proto === 'http:' ? 'http' : 'https';
  const hostAuthority =
    proto === 'http:' || proto === 'https:'
      ? parsed.port
        ? `${host}:${parsed.port}`
        : host
      : host;

  const rawSegs = parsed.pathname.split('/').filter(Boolean);
  const repoSegs = stripGitTreeSuffix(rawSegs, host === 'gitlab.com').map((seg, idx, arr) =>
    idx === arr.length - 1 ? stripTrailingGitSuffix(seg) : seg,
  );
  if (repoSegs.length < 2 || repoSegs.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  const finalSegs = host === 'github.com' ? repoSegs.slice(0, 2) : repoSegs;
  return `${scheme}://${hostAuthority}/${finalSegs.join('/')}`;
}

function extractBranchHintFromSourceUrl(sourceUrl?: string | null): string | null {
  const raw = sourceUrl?.trim();
  if (!raw || !SCHEME_RE.test(raw)) return null;
  try {
    const parsed = new URL(raw.replace(/^git\+/i, ''));
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const segs = parsed.pathname.split('/').filter(Boolean);
    return extractGitBranchHintFromSegments(segs, host === 'gitlab.com');
  } catch {
    return null;
  }
}

/** Builds a safe repository or subdirectory web URL for GitHub and GitLab hosts */
export function buildSkillSourceWebUrl(
  sourceUrl?: string | null,
  sourceRef?: string | null,
  sourceSubpath?: string | null,
): string | null {
  const repoUrl = buildGitRepoWebUrl(sourceUrl);
  if (!repoUrl) return null;

  const normalizedSubpath = (sourceSubpath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalizedSubpath || normalizedSubpath === '.') {
    return repoUrl;
  }
  const subpathSegs = normalizedSubpath.split('/').filter(Boolean);
  if (subpathSegs.length === 0 || subpathSegs.some((seg) => seg === '.' || seg === '..')) {
    return repoUrl;
  }

  let host = '';
  try {
    host = new URL(repoUrl).hostname.toLowerCase();
  } catch {
    return repoUrl;
  }
  const ref = sourceRef?.trim() || extractBranchHintFromSourceUrl(sourceUrl) || 'HEAD';
  const encodedRef = encodeURIComponent(ref);
  const encodedSubpath = subpathSegs.map((seg) => encodeURIComponent(seg)).join('/');

  if (host === 'github.com') {
    return `${repoUrl}/tree/${encodedRef}/${encodedSubpath}`;
  }
  if (host === 'gitlab.com') {
    return `${repoUrl}/-/tree/${encodedRef}/${encodedSubpath}`;
  }
  return repoUrl;
}

/** Open a validated http/https external web URL in the system browser */
export async function openWebUrl(url: string): Promise<void> {
  const safeUrl = sanitizeWebUrl(url);
  if (!safeUrl) {
    throw new Error(translate('common.operationFailed'));
  }
  await launchDesktopBrowserUrl('open_web_url', safeUrl);
}
