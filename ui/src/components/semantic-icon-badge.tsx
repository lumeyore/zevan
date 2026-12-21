import { Check, PencilSimple, ShieldCheck } from '@phosphor-icons/react';
import { Tooltip } from '@/components/motion/tooltip';
import { DefaultSkillGlyph } from '@/components/skills/CatalogLogo';
import { DEFAULT_UPSTREAM_ICON_ID, UpstreamIconGlyph } from '@/components/upstream-icon';
import {
  type McpSemanticIconInput,
  resolveMcpSemanticIcon,
  type SemanticIconKey,
} from '@/lib/semantic-icon';
import { cn } from '@/lib/utils';

export type SemanticBadgeSize = 'card' | 'row' | 'mcpCard';

const BADGE_SIZE_CLS: Record<SemanticBadgeSize, string> = {
  card: 'size-[26px] rounded-[6px]',
  row: 'size-[32px] rounded-[8px]',
  mcpCard: 'size-[34px] rounded-[8px]',
};

const GLYPH_SIZE_CLS: Record<SemanticBadgeSize, string> = {
  card: 'size-[15px]',
  row: 'size-[16px]',
  mcpCard: 'size-[18px]',
};

const UPSTREAM_SLUG_BY_KEY: Partial<Record<SemanticIconKey, string>> = {
  contact: 'users',
  minutes: 'mic',
  event: 'bolt',
  sheet: 'table',
  drive: 'folder',
  database: 'db',
  observability: 'chart',
  knowledge: 'search',
  collab: 'chat',
  'mcp-http': 'globe',
  'mcp-stdio': 'terminal',
  'mcp-docker': 'box',
};

/** Renders the vector glyph for a resolved semantic icon key */
export function SemanticIconGlyph({
  iconKey,
  className,
}: {
  iconKey: SemanticIconKey;
  className?: string;
}) {
  if (iconKey === 'skill-sparkle') return <DefaultSkillGlyph className={className} />;
  if (iconKey === 'security')
    return <ShieldCheck weight="regular" aria-hidden="true" className={className} />;
  if (iconKey === 'writing')
    return <PencilSimple weight="regular" aria-hidden="true" className={className} />;
  return (
    <UpstreamIconGlyph icon={UPSTREAM_SLUG_BY_KEY[iconKey] ?? iconKey} className={className} />
  );
}

/** Shared white/dark Scheme 1 icon container for semantic icons and brand marks */
export function SemanticIconTile({
  surface = 'tile',
  size = 'card',
  disabled = false,
  className,
  children,
  ...rest
}: React.HTMLAttributes<HTMLSpanElement> & {
  surface?: 'tile' | 'media';
  size?: SemanticBadgeSize;
  disabled?: boolean;
}) {
  const surfaceCls = surface === 'media' ? 'bg-[var(--zv-card-inner)] text-ink-2' : 'zv-icon-tile';

  return (
    <span
      aria-hidden="true"
      data-icon-disabled={surface === 'tile' && disabled ? 'true' : undefined}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden',
        BADGE_SIZE_CLS[size],
        surfaceCls,
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

export interface McpIconStatusDot {
  dotClass: string;
  label: string;
  attrs?: Record<string, string | undefined>;
}

export interface McpSemanticIconProps extends McpSemanticIconInput {
  /** Optional user-picked icon slug; explicit non-default selections are preserved inside the tile */
  icon?: string | null;
  /** Compact 26px tile for 3-layer cards or 32px tile for 2-line list rows */
  size?: SemanticBadgeSize;
  /** Fades vector icon stroke to neutral gray when the service is disabled */
  disabled?: boolean;
  /** Optional 9px status dot anchored at the bottom-right corner of the icon tile */
  statusDot?: McpIconStatusDot;
  className?: string;
}

/** Anchors a corner status dot with instant tooltip at the bottom-right of an icon tile */
export function IconCornerStatusDot({
  tile,
  label,
  dotClassName = 'bg-[#19c5b1]',
  borderClassName = 'border-[var(--zv-card-outer)]',
  attrs,
}: {
  tile: React.ReactNode;
  label: string;
  dotClassName?: string;
  borderClassName?: string;
  attrs?: Record<string, string | undefined>;
}) {
  return (
    <span className="relative inline-flex shrink-0">
      {tile}
      <Tooltip delay={0} content={label} side="top" sideOffset={6}>
        <span
          role="img"
          {...attrs}
          title={label}
          aria-label={label}
          className={cn(
            'absolute -right-[2px] -bottom-[2px] size-[9px] rounded-full border-[2px] transition-transform duration-120 hover:scale-125',
            borderClassName,
            dotClassName,
          )}
        />
      </Tooltip>
    </span>
  );
}

/** MCP service icon tile combining explicit user icon override, semantic domain match, transport fallback, and corner status dot */
export function McpSemanticIcon({
  name,
  icon,
  description,
  command,
  args,
  url,
  transport,
  size = 'card',
  disabled = false,
  statusDot,
  className,
}: McpSemanticIconProps) {
  const resolved = resolveMcpSemanticIcon({ name, description, command, args, url, transport });
  const trimmedIcon = icon?.trim() ?? '';
  const hasExplicitCustomIcon = Boolean(trimmedIcon) && trimmedIcon !== DEFAULT_UPSTREAM_ICON_ID;

  const tile = (
    <SemanticIconTile
      surface="tile"
      size={size}
      disabled={disabled}
      data-mcp-semantic-icon={hasExplicitCustomIcon ? trimmedIcon : resolved.iconKey}
      data-semantic-domain={resolved.domain ?? 'fallback'}
      className={className}
    >
      {hasExplicitCustomIcon ? (
        <UpstreamIconGlyph icon={trimmedIcon} className={GLYPH_SIZE_CLS[size]} />
      ) : (
        <SemanticIconGlyph iconKey={resolved.iconKey} className={GLYPH_SIZE_CLS[size]} />
      )}
    </SemanticIconTile>
  );

  if (!statusDot) return tile;

  return (
    <IconCornerStatusDot
      tile={tile}
      label={statusDot.label}
      dotClassName={statusDot.dotClass}
      borderClassName={
        size === 'mcpCard' ? 'border-[var(--zv-mcp-card-bg)]' : 'border-[var(--zv-card-outer)]'
      }
      attrs={{ ...statusDot.attrs, 'data-mcp-icon-status-dot': 'true' }}
    />
  );
}

/** Shared bulk-select checkbox indicator for MCP cards and rows */
export function McpBulkCheckbox({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
        checked
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-border-strong bg-card',
      )}
    >
      {checked ? <Check weight="bold" className="size-2.5" /> : null}
    </span>
  );
}

/** Shared ModelScope single-layer flat MCP card layout slots */
export function McpCardBody({
  titleRow,
  tagsRow,
  icon,
  body,
  footer,
  footerAttrs,
}: {
  titleRow: React.ReactNode;
  tagsRow?: React.ReactNode;
  icon: React.ReactNode;
  body: React.ReactNode;
  footer: React.ReactNode;
  footerAttrs?: Record<string, string | undefined>;
}) {
  return (
    <>
      <div data-card-header-row="true" className="zv-mcp-card-head">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">{titleRow}</div>
          {tagsRow ? (
            <div className="flex min-h-[20px] min-w-0 items-center gap-1 overflow-hidden">
              {tagsRow}
            </div>
          ) : null}
        </div>
        {icon}
      </div>
      <div className="zv-mcp-card-body">{body}</div>
      <div {...footerAttrs} className="zv-card-footer zv-ms-card-foot h-[24px]">
        {footer}
      </div>
    </>
  );
}
