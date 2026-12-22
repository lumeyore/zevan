import { NoteBlank, X } from '@phosphor-icons/react';
import { useI18n } from '@/lib/i18n';

export interface ItemNotePillProps {
  note: string;
  interactive: boolean;
  showIcon?: boolean;
  ariaLabel?: string;
  onEdit?: () => void;
  onClear?: () => void;
  pillAttrs: Record<string, string | undefined>;
  textAttrName: string;
  clearAttrName: string;
  itemId: string;
  className: string;
}

/** Shared compact inline note pill for card headers and list rows: click pill to edit, click X to clear */
export function ItemNotePill({
  note,
  interactive,
  showIcon = true,
  ariaLabel,
  onEdit,
  onClear,
  pillAttrs,
  textAttrName,
  clearAttrName,
  itemId,
  className,
}: ItemNotePillProps) {
  const { t } = useI18n();
  const inner = (
    <>
      {showIcon ? (
        <NoteBlank weight="regular" aria-hidden="true" className="size-3 shrink-0 text-ink-3" />
      ) : null}
      <span {...{ [textAttrName]: itemId }} className="min-w-0 truncate">
        {note}
      </span>
    </>
  );

  if (!interactive) {
    return (
      <span {...pillAttrs} title={note} className={className}>
        {inner}
      </span>
    );
  }

  const clearLabel = t('skills.library.noteClearBtn');
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      {...pillAttrs}
      title={note}
      onClick={(e) => {
        e.stopPropagation();
        onEdit?.();
      }}
      onKeyDown={(e) => {
        if (onEdit && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          e.stopPropagation();
          onEdit();
        }
      }}
      className={className}
    >
      {inner}
      {onClear ? (
        <button
          type="button"
          aria-label={clearLabel}
          title={clearLabel}
          {...{ [clearAttrName]: itemId }}
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
          }}
          className="zv-focus-ring zv-note-clear-btn size-3.5 rounded-[3px]"
        >
          <X weight="bold" aria-hidden="true" className="size-2.5" />
        </button>
      ) : null}
    </div>
  );
}
