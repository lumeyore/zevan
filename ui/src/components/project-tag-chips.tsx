import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import { cn } from '@/lib/utils';

export type ProjectTagMetaMap = ReadonlyMap<string, { name: string; color?: string | null }>;

export interface ProjectTagChipsProps {
  projectIds: readonly string[];
  projectMetaMap: ProjectTagMetaMap;
  maxVisible?: number;
  chipMaxWidthClass?: string;
  chipClassName?: string;
  className?: string;
}

/** Render compact Line-2 bordered project tag chips with route color dots and +N overflow */
export function ProjectTagChips({
  projectIds,
  projectMetaMap,
  maxVisible = 3,
  chipMaxWidthClass,
  chipClassName,
  className,
}: ProjectTagChipsProps) {
  const { t } = useI18n();
  if (projectIds.length === 0) return null;
  const visiblePids = projectIds.slice(0, maxVisible);
  const overflowCount = Math.max(0, projectIds.length - maxVisible);
  const fullTitle = projectIds
    .map((pid) => projectMetaMap.get(pid)?.name || pid)
    .join(t('upstreams.visibility.listSeparator'));
  const resolvedChipMaxWidth =
    chipMaxWidthClass ??
    (visiblePids.length === 1 && overflowCount === 0 ? 'max-w-full' : 'max-w-[11rem]');

  return (
    <div
      data-project-tag-chips=""
      className={cn('mt-1.5 flex flex-wrap items-center gap-1.5', className)}
    >
      {visiblePids.map((pid) => {
        const meta = projectMetaMap.get(pid);
        const label = meta?.name || pid;
        const dotColor = meta ? resolveProjectColorHex(meta.color) : undefined;
        return (
          <span
            key={pid}
            title={label}
            data-project-tag-chip={pid}
            className={cn(
              'inline-flex min-w-0 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.6875rem] leading-tight text-ink-2',
              resolvedChipMaxWidth,
              chipClassName,
            )}
          >
            <span
              aria-hidden="true"
              className={cn('size-[6px] shrink-0 rounded-full', !dotColor && 'bg-ink-3/60')}
              style={dotColor ? { backgroundColor: dotColor } : undefined}
            />
            <span className="truncate">{label}</span>
          </span>
        );
      })}
      {overflowCount > 0 && (
        <span
          title={fullTitle}
          data-project-tag-overflow={String(overflowCount)}
          className={cn(
            'inline-flex shrink-0 items-center rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.6875rem] leading-tight tabular-nums text-ink-3',
            chipClassName,
          )}
        >
          +{overflowCount}
        </span>
      )}
    </div>
  );
}
