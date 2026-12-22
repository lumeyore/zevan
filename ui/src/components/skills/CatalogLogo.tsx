import { useEffect, useRef, useState } from 'react';
import { UpstreamIconGlyph } from '@/components/upstream-icon';
import { apiRequest } from '@/lib/api';

/** Default geometric four-point sparkle icon representing a skill */
export function DefaultSkillGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-default-skill-glyph="true"
      className={className}
    >
      <path d="M11 3.5L13.2 9.8L19.5 12L13.2 14.2L11 20.5L8.8 14.2L2.5 12L8.8 9.8L11 3.5Z" />
      <path d="M19 4v3.2M17.4 5.6h3.2" />
    </svg>
  );
}

// A list item and its review share a single request for as long as the list owns it.
const previews = new WeakMap<object, Promise<string>>();

interface LogoProps {
  preview?: object;
  imageRef?: React.Ref<HTMLImageElement>;
  url?: string;
  logoId?: string | null;
  mcp?: boolean;
  compact?: boolean;
  tileSize?: 'card' | 'row' | 'mcpCard' | 'default';
}

const CATALOG_TILE_CLS = {
  card: 'size-[26px] rounded-[6px]',
  row: 'size-[32px] rounded-[8px]',
  mcpCard: 'size-[34px] rounded-[8px]',
  default: 'size-8 rounded-[7px]',
} as const;

const CATALOG_GLYPH_CLS = {
  card: 'size-[15px]',
  row: 'size-4',
  mcpCard: 'size-[18px]',
  default: 'size-4',
} as const;

/** Catalog previews go through the proxy. Installed cards only read local, content-addressed logos. */
export function CatalogLogo({
  url,
  logoId,
  mcp,
  compact,
  tileSize = 'default',
  imageRef,
  preview,
}: LogoProps) {
  const glyphSize = CATALOG_GLYPH_CLS[tileSize];
  const glyph = mcp ? (
    <UpstreamIconGlyph className={glyphSize} />
  ) : (
    <DefaultSkillGlyph className={compact ? `${glyphSize} shrink-0 text-ink-2` : glyphSize} />
  );
  const fallback = compact ? (
    glyph
  ) : (
    <span
      className={`zv-icon-tile flex shrink-0 items-center justify-center ${CATALOG_TILE_CLS[tileSize]}`}
    >
      {glyph}
    </span>
  );
  return url || (logoId && /^[a-f0-9]{64}$/.test(logoId)) ? (
    <LogoImage
      preview={preview}
      imageRef={imageRef}
      key={logoId || url}
      url={url}
      logoId={logoId}
      compact={compact}
      tileSize={tileSize}
    >
      {fallback}
    </LogoImage>
  ) : (
    fallback
  );
}

function LogoImage({
  preview,
  url,
  logoId,
  compact,
  tileSize = 'default',
  children,
  imageRef,
}: React.PropsWithChildren<LogoProps>) {
  const [image, setImage] = useState('');
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    let owned: Promise<string> | undefined;
    const release = () => {
      if (preview && owned && previews.get(preview) === owned) previews.delete(preview);
    };
    const load = () => {
      const shared = preview && previews.get(preview);
      const req =
        shared ??
        (logoId
          ? apiRequest<string>(`/skills/logos/${encodeURIComponent(logoId)}`, {
              signal: ctrl.signal,
            })
          : apiRequest<string>('/market/logo', {
              method: 'POST',
              body: JSON.stringify({ url }),
              signal: ctrl.signal,
            }));
      if (preview && !shared) {
        owned = req;
        previews.set(preview, req);
      }
      req
        .then((src) => {
          if (!ctrl.signal.aborted && /^data:image\/(png|jpeg|webp|gif);base64,/.test(src))
            setImage(src);
        })
        .catch(release);
    };
    let observer: IntersectionObserver | undefined;
    if (logoId && slot.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        ([entry]) => {
          if (entry?.isIntersecting) {
            observer?.disconnect();
            load();
          }
        },
        { rootMargin: '180px' },
      );
      observer.observe(slot.current);
    } else load();
    return () => {
      observer?.disconnect();
      release();
      ctrl.abort();
    };
  }, [url, logoId, preview]);
  const tileCls = CATALOG_TILE_CLS[tileSize];
  return (
    <span
      ref={slot}
      aria-hidden="true"
      className={
        compact
          ? 'inline-flex size-4 shrink-0'
          : `inline-flex shrink-0 items-center justify-center overflow-hidden bg-[var(--zv-card-inner)] ${tileCls}`
      }
    >
      {image ? (
        <img
          ref={imageRef}
          alt=""
          className={
            compact ? 'size-4 rounded-[4px] object-contain' : `object-contain p-[2px] ${tileCls}`
          }
          src={image}
          onError={() => setImage('')}
        />
      ) : (
        children
      )}
    </span>
  );
}
