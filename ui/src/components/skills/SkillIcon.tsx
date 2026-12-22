import { useEffect, useState } from 'react';
import {
  IconCornerStatusDot,
  SemanticIconGlyph,
  SemanticIconTile,
} from '@/components/semantic-icon-badge';
import { apiRequest } from '@/lib/api';
import { resolveSkillSemanticIcon } from '@/lib/semantic-icon';
import { cn } from '@/lib/utils';
import { DefaultSkillGlyph } from './CatalogLogo';

export { DefaultSkillGlyph };

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const LOCAL_LOGO_ID_RE = /^[a-f0-9]{64}$/;
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp|gif);base64,/;

function useStoredSkillLogo(logoId: string | null | undefined, enabled: boolean) {
  const validId = enabled && logoId && LOCAL_LOGO_ID_RE.test(logoId) ? logoId : null;
  const [loaded, setLoaded] = useState<{ id: string; src: string } | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  useEffect(() => {
    if (!validId) return;
    const ctrl = new AbortController();
    apiRequest<string>(`/skills/logos/${encodeURIComponent(validId)}`, { signal: ctrl.signal })
      .then((src) => {
        if (!ctrl.signal.aborted && DATA_IMAGE_RE.test(src)) {
          setLoaded({ id: validId, src });
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [validId]);

  const src = validId && loaded?.id === validId && failedId !== validId ? loaded.src : null;
  const markFailed = () => {
    if (validId) setFailedId(validId);
  };
  return { src, markFailed };
}

/** Extracts the GitHub owner from HTTP(S), SSH, or SCP-style GitHub repository URLs */
export function extractGitHubOwner(sourceUrl?: string | null): string | null {
  const raw = sourceUrl?.trim();
  if (!raw) return null;

  const sshMatch = /^(?:[A-Za-z0-9._-]+@)?(?:www\.)?github\.com:([^/\s]+)\/([^/\s#?]+)/i.exec(raw);
  if (sshMatch) {
    const owner = sshMatch[1];
    return GITHUB_OWNER_RE.test(owner) ? owner : null;
  }

  const normalized = raw.replace(/^git\+/i, '');
  const urlCandidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)
    ? normalized
    : /^(?:www\.)?github\.com\//i.test(normalized)
      ? `https://${normalized}`
      : null;
  if (!urlCandidate) return null;

  try {
    const parsed = new URL(urlCandidate);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    return GITHUB_OWNER_RE.test(owner) ? owner : null;
  } catch {
    return null;
  }
}

export interface SkillIconStatusDot {
  /** Tooltip and accessible label describing the active or alert state */
  label: string;
  /** Semantic dot color classes; defaults to brand teal */
  dotClassName?: string;
  /** Semantic status token reflected on data-skill-status */
  status?: string;
}

export interface SkillIconProps {
  /** Optional Git/source URL used to resolve a GitHub owner avatar */
  sourceUrl?: string | null;
  /** Visual presentation: detail/header tile, 24px card tile, or compact 32px L2 row tile */
  variant?: 'default' | 'bare' | 'card';
  logoId?: string | null;
  project?: boolean;
  /** Skill name used for semantic classification and deterministic fallback palette */
  name?: string | null;
  /** Optional skill description aiding semantic domain classification */
  description?: string | null;
  /** Optional skill tag names aiding semantic domain classification */
  tags?: readonly string[] | null;
  /** Suppresses repeating repo-owner GitHub avatars on items inside a repo-grouped section */
  inRepoGroup?: boolean;
  /** Active state controlling the status dot color in `bare` variant */
  active?: boolean;
  /** Fades vector icon stroke to neutral gray when the skill card is inactive or disabled */
  disabled?: boolean;
  /** Optional corner status badge rendered at the bottom-right of `card` icon tiles */
  statusDot?: SkillIconStatusDot;
  /** Optional override class for the status dot in `bare` variant */
  dotClassName?: string;
  /** Optional extra utility classes merged onto the tile container */
  className?: string;
}

/** Skill icon implementing 3-tier matching: market logo, ungrouped GitHub avatar, semantic domain icon, or deterministic sparkle */
export function SkillIcon({
  sourceUrl,
  logoId,
  project,
  name,
  description,
  tags,
  inRepoGroup = false,
  variant = 'default',
  active = false,
  disabled = false,
  statusDot,
  dotClassName,
  className,
}: SkillIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const storedLogo = useStoredSkillLogo(logoId, true);
  const owner = !inRepoGroup ? extractGitHubOwner(sourceUrl) : null;
  const avatarUrl = owner ? `https://github.com/${encodeURIComponent(owner)}.png?size=96` : null;
  const showAvatar = Boolean(avatarUrl) && failedUrl !== avatarUrl;
  const semantic = resolveSkillSemanticIcon({ name, description, tags });

  const mode = storedLogo.src
    ? 'logo'
    : showAvatar && avatarUrl
      ? 'github'
      : semantic.domain
        ? 'semantic'
        : 'fallback';
  const tileSize = variant === 'bare' ? 'row' : 'card';
  const glyphCls = variant === 'bare' ? 'size-[16px]' : 'size-[15px]';

  const tile = (
    <SemanticIconTile
      surface={mode === 'logo' || mode === 'github' ? 'media' : 'tile'}
      size={tileSize}
      disabled={disabled}
      data-skill-icon={mode}
      data-skill-icon-owner={mode === 'github' && owner ? owner : undefined}
      data-project-skill-avatar={project && mode === 'github' ? 'github' : undefined}
      data-semantic-domain={mode === 'semantic' ? (semantic.domain ?? undefined) : undefined}
      className={className}
    >
      {storedLogo.src ? (
        <img
          src={storedLogo.src}
          alt=""
          onError={storedLogo.markFailed}
          className="size-full object-contain p-[2px]"
        />
      ) : showAvatar && avatarUrl ? (
        <img
          src={avatarUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(avatarUrl)}
          className="size-full object-cover"
        />
      ) : (
        <SemanticIconGlyph iconKey={semantic.iconKey} className={glyphCls} />
      )}
    </SemanticIconTile>
  );

  if (variant === 'card' && statusDot) {
    return (
      <IconCornerStatusDot
        tile={tile}
        label={statusDot.label}
        dotClassName={statusDot.dotClassName}
        attrs={{
          'data-skill-status-dot': 'true',
          'data-skill-icon-status-dot': 'true',
          'data-skill-status': statusDot.status ?? 'active',
          'data-project-skill-dot': project ? 'true' : undefined,
        }}
      />
    );
  }

  if (variant === 'default' || variant === 'card') {
    return tile;
  }

  return (
    <span className="relative inline-flex shrink-0">
      {tile}
      <span
        aria-hidden="true"
        data-skill-status-dot="true"
        data-project-skill-dot={project || undefined}
        data-skill-status={project ? undefined : active ? 'active' : 'inactive'}
        className={cn(
          'absolute -right-[2px] -bottom-[2px] size-[9px] rounded-full border-[2px] border-[var(--zv-card-outer)]',
          !project && (active ? 'bg-[#19c5b1]' : 'bg-zinc-300 dark:bg-zinc-600'),
          dotClassName,
        )}
      />
    </span>
  );
}
