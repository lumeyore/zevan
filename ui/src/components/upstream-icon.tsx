import {
  BookmarkSimple,
  BookOpen,
  Browser,
  Bug,
  CalendarBlank,
  Camera,
  ChartBar,
  ChatText,
  CheckSquare,
  Cloud,
  Code,
  Cpu,
  Cube,
  Database,
  EnvelopeSimple,
  FileText,
  FolderSimple,
  GitBranch,
  Globe,
  Image,
  Key,
  Lightning,
  MagnifyingGlass,
  Microphone,
  PencilSimple,
  type Icon as PhosphorIcon,
  Plus,
  Shapes,
  Sparkle,
  Table,
  TerminalWindow,
  Users,
  VideoCamera,
  Wrench,
} from '@phosphor-icons/react';
import { forwardRef, lazy, Suspense, useEffect, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import type {
  IconPickerDialogProps,
  IconPickerPopoverProps,
} from '@/components/upstream-icon-picker';
import { useI18n } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { translate, translateForLocale } from '@/lib/locale-store';
import {
  DEFAULT_UPSTREAM_ICON_ID,
  normalizeUpstreamIconValue,
  validateUpstreamIconSlug,
} from '@/lib/upstream-json';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';

export { DEFAULT_UPSTREAM_ICON_ID, normalizeUpstreamIconValue, validateUpstreamIconSlug };

export type UpstreamIconCategory = 'ai' | 'dev' | 'media' | 'work';

export type UpstreamIconSize = 'xs' | 'sm' | 'md' | 'lg';

export interface UpstreamIconCategoryMeta {
  id: UpstreamIconCategory;
  labelKey: MessageKey;
  readonly label: string;
}

export interface UpstreamIconMeta {
  id: string;
  nameKey: MessageKey;
  category: UpstreamIconCategory;
  categoryLabelKey: MessageKey;
  keywordsKey: MessageKey;
  readonly name: string;
  readonly categoryLabel: string;
  phosphor?: PhosphorIcon;
}

const CATEGORY_LABEL_KEYS: Record<UpstreamIconCategory, MessageKey> = {
  ai: 'icons.category.ai',
  dev: 'icons.category.dev',
  media: 'icons.category.media',
  work: 'icons.category.work',
};

function makeCategoryMeta(id: UpstreamIconCategory): UpstreamIconCategoryMeta {
  const labelKey = CATEGORY_LABEL_KEYS[id];
  return {
    id,
    labelKey,
    get label() {
      return translate(labelKey);
    },
  };
}

function makeIconMeta(
  id: string,
  category: UpstreamIconCategory,
  phosphor?: PhosphorIcon,
): UpstreamIconMeta {
  const nameKey = `icons.item.${id}.name` as MessageKey;
  const keywordsKey = `icons.item.${id}.keywords` as MessageKey;
  const categoryLabelKey = CATEGORY_LABEL_KEYS[category];
  return {
    id,
    nameKey,
    category,
    categoryLabelKey,
    keywordsKey,
    get name() {
      return translate(nameKey);
    },
    get categoryLabel() {
      return translate(categoryLabelKey);
    },
    phosphor,
  };
}

export const UPSTREAM_ICON_CATEGORIES: readonly UpstreamIconCategoryMeta[] = [
  makeCategoryMeta('ai'),
  makeCategoryMeta('dev'),
  makeCategoryMeta('media'),
  makeCategoryMeta('work'),
];

export const UPSTREAM_ICON_CATALOG: readonly UpstreamIconMeta[] = [
  makeIconMeta('bridge', 'ai'),
  makeIconMeta('spark', 'ai', Sparkle),
  makeIconMeta('cpu', 'ai', Cpu),
  makeIconMeta('search', 'ai', MagnifyingGlass),
  makeIconMeta('globe', 'ai', Globe),
  makeIconMeta('bookmark', 'ai', BookmarkSimple),
  makeIconMeta('key', 'ai', Key),
  makeIconMeta('bolt', 'ai', Lightning),
  makeIconMeta('db', 'dev', Database),
  makeIconMeta('code', 'dev', Code),
  makeIconMeta('terminal', 'dev', TerminalWindow),
  makeIconMeta('git', 'dev', GitBranch),
  makeIconMeta('box', 'dev', Cube),
  makeIconMeta('cloud', 'dev', Cloud),
  makeIconMeta('bug', 'dev', Bug),
  makeIconMeta('wrench', 'dev', Wrench),
  makeIconMeta('image', 'media', Image),
  makeIconMeta('camera', 'media', Camera),
  makeIconMeta('video', 'media', VideoCamera),
  makeIconMeta('mic', 'media', Microphone),
  makeIconMeta('design', 'media', Shapes),
  makeIconMeta('doc', 'media', FileText),
  makeIconMeta('book', 'media', BookOpen),
  makeIconMeta('browser', 'media', Browser),
  makeIconMeta('calendar', 'work', CalendarBlank),
  makeIconMeta('chat', 'work', ChatText),
  makeIconMeta('mail', 'work', EnvelopeSimple),
  makeIconMeta('todo', 'work', CheckSquare),
  makeIconMeta('table', 'work', Table),
  makeIconMeta('folder', 'work', FolderSimple),
  makeIconMeta('users', 'work', Users),
  makeIconMeta('chart', 'work', ChartBar),
];

const ICON_BY_ID = new Map<string, UpstreamIconMeta>(
  UPSTREAM_ICON_CATALOG.map((item) => [item.id, item]),
);

const CONTAINER_SIZES: Record<UpstreamIconSize, string> = {
  xs: 'size-[26px] rounded-[7px]',
  sm: 'size-8 rounded-[8px]',
  md: 'size-9 rounded-[9px]',
  lg: 'size-[38px] rounded-[9px]',
};

const GLYPH_SIZES: Record<UpstreamIconSize, string> = {
  xs: 'size-[14px]',
  sm: 'size-4',
  md: 'size-[18px]',
  lg: 'size-[19px]',
};

const STYLE_A_SURFACE =
  'border border-border-strong bg-[#f8f9fd] text-ink-2 dark:bg-[#23252a] dark:text-foreground/90';

/** Resolve service icon metadata, falling back to protocol bridge for unknown or empty values */
export function resolveUpstreamIconMeta(icon?: string | null): UpstreamIconMeta {
  const normalized = normalizeUpstreamIconValue(icon);
  return (normalized && ICON_BY_ID.get(normalized)) || UPSTREAM_ICON_CATALOG[0];
}

/** Filters the icon catalog by category, slug, English name, localized name, and keywords. */
export function filterUpstreamIconCatalog(
  category: UpstreamIconCategory | 'all',
  query: string,
  locale?: ResolvedLanguage,
): UpstreamIconMeta[] {
  const q = query.trim().toLowerCase();
  return UPSTREAM_ICON_CATALOG.filter((item) => {
    if (category !== 'all' && item.category !== category) return false;
    if (!q) return true;
    const localizedName = translateForLocale(item.nameKey, undefined, locale).toLowerCase();
    const localizedCategory = translateForLocale(
      item.categoryLabelKey,
      undefined,
      locale,
    ).toLowerCase();
    const localizedKeywords = translateForLocale(item.keywordsKey, undefined, locale).toLowerCase();
    return (
      item.id.includes(q) ||
      translateForLocale(item.nameKey, undefined, 'en').toLowerCase().includes(q) ||
      localizedName.includes(q) ||
      localizedCategory.includes(q) ||
      localizedKeywords.includes(q) ||
      translateForLocale(item.keywordsKey, undefined, 'en').toLowerCase().includes(q)
    );
  });
}

/** Render monochrome semantic vector glyph */
export function UpstreamIconGlyph({
  icon,
  className,
}: {
  icon?: string | null;
  className?: string;
}) {
  const meta = resolveUpstreamIconMeta(icon);
  const Comp = meta.phosphor;
  if (!Comp) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn('size-4 shrink-0 select-none', className)}
      >
        <path d="M14.75 11.9V12.25A2.5 2.5 0 0 1 12.25 14.75H5.25A2.5 2.5 0 0 1 2.75 12.25V5.25A2.5 2.5 0 0 1 5.25 2.75H12.25A2.5 2.5 0 0 1 14.75 5.25V6.5" />
        <path d="M9.25 12.1V11.75A2.5 2.5 0 0 1 11.75 9.25H18.75A2.5 2.5 0 0 1 21.25 11.75V18.75A2.5 2.5 0 0 1 18.75 21.25H11.75A2.5 2.5 0 0 1 9.25 18.75V17.5" />
      </svg>
    );
  }
  return (
    <Comp
      weight="regular"
      aria-hidden="true"
      className={cn('size-4 shrink-0 select-none', className)}
    />
  );
}

export interface UpstreamIconProps {
  // Custom icon identifier
  icon?: string | null;
  // Container size preset
  size?: UpstreamIconSize;
  // Extra class name
  className?: string;
}

/** Render style-A monochrome service icon container */
export function UpstreamIcon({ icon, size = 'sm', className }: UpstreamIconProps) {
  const meta = resolveUpstreamIconMeta(icon);
  return (
    <span
      aria-hidden="true"
      data-upstream-icon={meta.id}
      className={cn(
        'grid shrink-0 place-items-center select-none',
        STYLE_A_SURFACE,
        CONTAINER_SIZES[size],
        className,
      )}
    >
      <UpstreamIconGlyph icon={meta.id} className={GLYPH_SIZES[size]} />
    </span>
  );
}

export interface UpstreamIconButtonProps {
  // Current icon identifier
  icon?: string | null;
  // Button size preset
  size?: UpstreamIconSize;
  // Show dashed plus placeholder slot when no icon is selected
  placeholderWhenEmpty?: boolean;
  // Show subtle bottom-right edit badge when an icon is selected
  showEditBadge?: boolean;
  // Disable interaction flag
  disabled?: boolean;
  // Hide hover tooltip flag
  tooltipDisabled?: boolean;
  // Hover tooltip placement side
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
  // Popover expanded active state flag
  active?: boolean;
  // Accessible expanded state
  ariaExpanded?: boolean;
  // Accessible popup type
  ariaHaspopup?: 'dialog' | 'listbox' | 'menu' | 'true' | boolean;
  // Accessible label
  ariaLabel?: string;
  // Click handler to change icon
  onClick: () => void;
  // Extra class name
  className?: string;
}

export interface UpstreamIconButtonState {
  // Button display variant
  mode: 'placeholder' | 'selected';
  // Hover tooltip text
  tooltip: string;
  // Default accessible label
  ariaLabel: string;
  // Resolved icon identifier
  resolvedIconId?: string;
}

/** Resolves placeholder vs selected display state for the icon button. */
export function resolveUpstreamIconButtonState(
  icon: string | null | undefined,
  placeholderWhenEmpty = false,
  locale?: ResolvedLanguage,
): UpstreamIconButtonState {
  const hasSelection = Boolean(icon?.trim());
  if (placeholderWhenEmpty && !hasSelection) {
    return {
      mode: 'placeholder',
      tooltip: translateForLocale('icons.button.placeholderTooltip', undefined, locale),
      ariaLabel: translateForLocale('icons.button.placeholderAria', undefined, locale),
    };
  }
  const meta = resolveUpstreamIconMeta(icon);
  return {
    mode: 'selected',
    tooltip: translateForLocale('icons.button.selectedTooltip', undefined, locale),
    ariaLabel: translateForLocale('icons.button.selectedAria', undefined, locale),
    resolvedIconId: meta.id,
  };
}

/** Render editable service icon trigger button or unselected dashed-plus slot */
export const UpstreamIconButton = forwardRef<HTMLButtonElement, UpstreamIconButtonProps>(
  function UpstreamIconButton(
    {
      icon,
      size = 'lg',
      placeholderWhenEmpty = false,
      showEditBadge = false,
      disabled = false,
      tooltipDisabled = false,
      tooltipSide,
      active = false,
      ariaExpanded,
      ariaHaspopup,
      ariaLabel,
      onClick,
      className,
    },
    ref,
  ) {
    const { locale } = useI18n();
    const state = resolveUpstreamIconButtonState(icon, placeholderWhenEmpty, locale);
    const isPlaceholder = state.mode === 'placeholder';
    const effectiveSide = tooltipSide ?? (placeholderWhenEmpty ? 'bottom' : 'top');
    return (
      <Tooltip
        content={state.tooltip}
        side={effectiveSide}
        sideOffset={6}
        disabled={disabled || tooltipDisabled}
      >
        <button
          ref={ref}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? state.ariaLabel}
          aria-expanded={ariaExpanded}
          aria-haspopup={ariaHaspopup}
          data-upstream-icon={isPlaceholder ? undefined : state.resolvedIconId}
          data-upstream-icon-empty={isPlaceholder ? 'true' : undefined}
          onClick={onClick}
          className={cn(
            'group/uico relative inline-flex shrink-0 items-center justify-center p-0 outline-none select-none cursor-pointer transition-[border-color,transform,background-color,color] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50',
            isPlaceholder
              ? cn(
                  'border-[1.5px] border-dashed border-slate-300/95 bg-[#fafafa] text-ink-3 hover:border-foreground hover:bg-surface-hover hover:text-foreground dark:border-white/25 dark:bg-white/[0.03] dark:hover:border-foreground dark:hover:bg-surface-hover dark:hover:text-foreground',
                  active &&
                    'border-foreground bg-surface-hover text-foreground ring-2 ring-ring/20',
                )
              : cn(
                  'border border-border-strong bg-[#f8f9fd] text-foreground hover:border-foreground dark:bg-[#23252a]',
                  active && 'border-foreground ring-2 ring-ring/20',
                ),
            CONTAINER_SIZES[size],
            className,
          )}
        >
          {isPlaceholder ? (
            <Plus weight="regular" aria-hidden="true" className="size-4" />
          ) : (
            <>
              <span className="inline-flex transition-[opacity,transform] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] group-hover/uico:scale-[0.84] group-hover/uico:opacity-[0.14]">
                <UpstreamIconGlyph icon={state.resolvedIconId} className={GLYPH_SIZES[size]} />
              </span>
              <span className="pointer-events-none absolute inset-0 inline-flex scale-[0.76] items-center justify-center opacity-0 blur-[2px] transition-[opacity,transform,filter] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] group-hover/uico:scale-100 group-hover/uico:opacity-100 group-hover/uico:blur-none">
                <PencilSimple weight="regular" className="size-4" />
              </span>
              {showEditBadge && (
                <span
                  aria-hidden="true"
                  data-upstream-icon-edit-badge="true"
                  className="pointer-events-none absolute -right-1 -bottom-1 grid size-3.5 place-items-center rounded-[4px] border border-border-strong bg-card text-ink-2"
                >
                  <PencilSimple weight="regular" className="size-2.5" />
                </span>
              )}
            </>
          )}
        </button>
      </Tooltip>
    );
  },
);

export type { IconPickerDialogProps, IconPickerPopoverProps };

const LazyIconPickerPopover = lazy(() =>
  import('@/components/upstream-icon-picker').then((m) => ({ default: m.IconPickerPopover })),
);

const LazyIconPickerDialog = lazy(() =>
  import('@/components/upstream-icon-picker').then((m) => ({ default: m.IconPickerDialog })),
);

/** Lazily load and render lightweight icon picker popover anchored to trigger */
export function IconPickerPopover(props: IconPickerPopoverProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyIconPickerPopover {...props} />
    </Suspense>
  );
}

/** Lazily load and render 32-icon, 4-category monochrome semantic icon picker dialog */
export function IconPickerDialog(props: IconPickerDialogProps) {
  const [hasOpened, setHasOpened] = useState(props.open);
  useEffect(() => {
    if (props.open) setHasOpened(true);
  }, [props.open]);
  if (!hasOpened) return null;
  return (
    <Suspense fallback={null}>
      <LazyIconPickerDialog {...props} />
    </Suspense>
  );
}
