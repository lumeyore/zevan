import { X } from '@phosphor-icons/react';
import { useI18n } from '@/lib/i18n';
import { getSkillTagChipClass, resolveSkillTagTone } from '@/lib/skill-tag-palette';
import { cn } from '@/lib/utils';

export interface SkillRemovableTagChipProps {
  tagId: string;
  name: string;
  variant?: 'card' | 'list' | 'detail';
  disabled?: boolean;
  onRemove?: () => void;
  className?: string;
}

/** Custom 22px untruncated skill tag chip with zero-shift hover-reveal circular corner remove badge */
export function SkillRemovableTagChip({
  tagId,
  name,
  variant = 'card',
  disabled = false,
  onRemove,
  className,
}: SkillRemovableTagChipProps) {
  const { t } = useI18n();
  const isDetail = variant === 'detail';
  const tone = resolveSkillTagTone(name);

  return (
    <span
      data-card-tag={variant === 'card' ? tagId : undefined}
      data-list-tag={variant === 'list' ? tagId : undefined}
      data-detail-tag={isDetail ? tagId : undefined}
      data-tag-tone={tone}
      className={cn(
        'group/tag relative inline-flex shrink-0 items-center whitespace-nowrap rounded-[6px] px-2 text-[11.5px] font-medium leading-none select-none',
        variant === 'card' ? 'h-[20px]' : 'h-[22px]',
        getSkillTagChipClass(name),
        className,
      )}
    >
      <span>{name}</span>
      {onRemove ? (
        <button
          type="button"
          disabled={disabled}
          aria-label={t('skills.tags.removeTagAria', { tag: name })}
          data-tag-remove-btn={tagId}
          onClick={(event) => {
            event.stopPropagation();
            if (disabled) return;
            onRemove();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.stopPropagation();
            }
          }}
          className="zv-skill-tag-remove"
        >
          <X weight="bold" aria-hidden="true" className="size-[9px]" />
        </button>
      ) : null}
    </span>
  );
}
