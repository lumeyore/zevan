import { CaretDown, PencilSimple, Tag, Trash } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { runTagTaskWithToast, TagInlineRenameRow } from '@/components/skills/SkillTagPickerModal';
import { DialogPortalContainerContext, getPopoverMotionProps } from '@/components/ui/overlays';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useObservedWidth, useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import {
  getSkillTagFilterChipClass,
  getSkillTagPillClass,
  resolveSkillTagTone,
} from '@/lib/skill-tag-palette';
import { deleteSkillTag, renameSkillTag, type SkillTagWithCountDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';

export interface LibraryTagBarProps {
  tags: readonly SkillTagWithCountDto[];
  selectedTagId: string | null;
  onSelectTag: (tagId: string | null) => void;
  onTagsMutated: (() => Promise<unknown>) | (() => void);
  /** Optional deterministic width override for unit tests. */
  availableWidthPx?: number;
}

const POPOVER_WIDTH_PX = 296;
const POPOVER_GAP_PX = 6;
const VIEWPORT_PAD_PX = 8;
const TAG_CHIP_SIZE_CLS = 'h-[22px] shrink-0 whitespace-nowrap';

interface TagPopoverCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  transformOrigin: 'top left' | 'bottom left';
}

function estimateTagChipWidth(name: string): number {
  let width = 18;
  for (const ch of name) {
    width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 12 : 7;
  }
  return Math.max(38, width);
}

/** Slim dedicated Row-2 skill tag filter bar with deterministic hash tones and inline manage popover. */
export function LibraryTagBar({
  tags,
  selectedTagId,
  onSelectTag,
  onTagsMutated,
  availableWidthPx,
}: LibraryTagBarProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalHost = useContext(DialogPortalContainerContext);

  const rowRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const [measuredWidthPx, setMeasuredWidthPx] = useState(720);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverOpenRef = useRef(popoverOpen);
  popoverOpenRef.current = popoverOpen;
  const [popoverCoords, setPopoverCoords] = useState<TagPopoverCoords | null>(null);
  const [editingTagId, setEditingTagId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SkillTagWithCountDto | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  const isHidden = tags.length === 0 && selectedTagId === null;

  const handleMeasureWidth = useCallback((next: number) => {
    if (next > 0) setMeasuredWidthPx((prev) => (prev === next ? prev : next));
  }, []);

  useObservedWidth(rowRef, availableWidthPx !== undefined || isHidden, handleMeasureWidth);

  const effectiveWidth = availableWidthPx ?? measuredWidthPx;

  const { visibleTags, overflowTags } = useMemo(() => {
    if (tags.length === 0) return { visibleTags: [], overflowTags: [] };
    // Reserve space for the trailing manage icon button (32px) or overflow trigger (92px)
    const manageBtnReserve = 34;
    const moreBtnReserve = 96;
    const gap = 6;
    let used = 0;
    let fitCount = 0;

    for (let i = 0; i < tags.length; i += 1) {
      const chipW = estimateTagChipWidth(tags[i].name) + gap;
      const isLast = i === tags.length - 1;
      const budget = effectiveWidth - (isLast ? manageBtnReserve : moreBtnReserve);
      if (used + chipW <= budget) {
        used += chipW;
        fitCount += 1;
      } else {
        break;
      }
    }

    return {
      visibleTags: tags.slice(0, fitCount),
      overflowTags: tags.slice(fitCount),
    };
  }, [effectiveWidth, tags]);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1200;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const left = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(rect.left, vw - POPOVER_WIDTH_PX - VIEWPORT_PAD_PX),
    );
    const spaceBelow = vh - rect.bottom - POPOVER_GAP_PX - VIEWPORT_PAD_PX;
    const spaceAbove = rect.top - POPOVER_GAP_PX - VIEWPORT_PAD_PX;
    const openAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(160, Math.min(340, openAbove ? spaceAbove : spaceBelow));
    const top = openAbove
      ? undefined
      : Math.min(rect.bottom + POPOVER_GAP_PX, vh - maxHeight - VIEWPORT_PAD_PX);
    const bottom = openAbove
      ? Math.max(VIEWPORT_PAD_PX, vh - rect.top + POPOVER_GAP_PX)
      : undefined;
    setPopoverCoords({
      left,
      top,
      bottom,
      maxHeight,
      transformOrigin: openAbove ? 'bottom left' : 'top left',
    });
  }, []);

  useWindowReposition(popoverOpen, updatePopoverPosition);

  const closePopover = useCallback(() => {
    setPopoverOpen(false);
    setEditingTagId(null);
    setEditingName('');
  }, []);

  useDismiss(popoverOpen, closePopover, popoverRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  const handleCommitRename = async () => {
    if (!editingTagId || renamingBusy) return;
    const nextName = editingName.trim();
    if (!nextName) {
      setEditingTagId(null);
      return;
    }
    await runTagTaskWithToast(setRenamingBusy, t('skills.library.tagRenameFailed'), async () => {
      await renameSkillTag(editingTagId, { name: nextName });
      setEditingTagId(null);
      setEditingName('');
      await onTagsMutated();
    });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deletingBusy) return;
    const targetId = deleteTarget.id;
    await runTagTaskWithToast(setDeletingBusy, t('skills.library.tagDeleteFailed'), async () => {
      await deleteSkillTag(targetId);
      if (selectedTagId === targetId) onSelectTag(null);
      setDeleteTarget(null);
      await onTagsMutated();
    });
  };

  const hasOverflowSelected =
    selectedTagId !== null && overflowTags.some((tag) => tag.id === selectedTagId);

  const renderPopover = () => {
    if (typeof document === 'undefined') return null;
    const mountHost = portalHost ?? document.body;
    const motionProps = getPopoverMotionProps(reduce, Boolean(popoverCoords));

    return createPortal(
      <AnimatePresence
        onExitComplete={() => {
          if (!popoverOpenRef.current) setPopoverCoords(null);
        }}
      >
        {popoverOpen && tags.length > 0 ? (
          <motion.div
            key="library-more-tags-popover"
            ref={popoverRef}
            role="dialog"
            aria-label={t('skills.library.moreTagsTitle', { count: tags.length })}
            data-more-tags-popover="true"
            {...motionProps}
            style={{
              position: 'fixed',
              left: popoverCoords ? popoverCoords.left : 0,
              ...(popoverCoords?.bottom !== undefined
                ? { bottom: popoverCoords.bottom }
                : { top: popoverCoords ? popoverCoords.top : 0 }),
              width: POPOVER_WIDTH_PX,
              maxHeight: popoverCoords?.maxHeight,
              visibility: popoverCoords ? 'visible' : 'hidden',
              transformOrigin: popoverCoords?.transformOrigin ?? 'top left',
              zIndex: 55,
            }}
            className="flex flex-col overflow-hidden rounded-[10px] border border-border-strong/90 bg-popover text-popover-foreground shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
              <span className="text-[13px] font-semibold text-foreground">
                {t('skills.library.moreTagsTitle', { count: tags.length })}
              </span>
            </div>

            <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5">
              {tags.map((tag) => {
                const active = selectedTagId === tag.id;
                const isEditing = editingTagId === tag.id;
                const activeTone = resolveSkillTagTone(tag.name);
                if (isEditing) {
                  return (
                    <TagInlineRenameRow
                      key={tag.id}
                      value={editingName}
                      busy={renamingBusy}
                      inputAttr={{ 'data-tag-rename-input': tag.id }}
                      confirmAttr={{ 'data-tag-rename-confirm': tag.id }}
                      onChange={setEditingName}
                      onCommit={() => void handleCommitRename()}
                      onCancel={() => {
                        setEditingTagId(null);
                        setEditingName('');
                      }}
                    />
                  );
                }

                return (
                  <div
                    key={tag.id}
                    data-popover-tag-item={tag.id}
                    className={cn(
                      'group flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 transition-colors hover:bg-surface-hover',
                      active && 'bg-surface-hover',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectTag(active ? null : tag.id);
                        closePopover();
                      }}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-[13px] font-medium text-foreground cursor-pointer"
                    >
                      <span data-tag-tone={activeTone} className={getSkillTagPillClass(tag.name)}>
                        <span>{tag.name}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-3">
                        {tag.skillCount}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={t('skills.tags.renameAria', { name: tag.name })}
                      data-tag-rename-btn={tag.id}
                      onClick={() => {
                        setEditingTagId(tag.id);
                        setEditingName(tag.name);
                      }}
                      className="inline-flex size-5.5 shrink-0 items-center justify-center rounded-[5px] text-ink-3 hover:bg-card hover:text-foreground cursor-pointer"
                    >
                      <PencilSimple className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={t('skills.tags.deleteAria', { name: tag.name })}
                      data-tag-delete-btn={tag.id}
                      onClick={() => {
                        closePopover();
                        setDeleteTarget(tag);
                      }}
                      className="inline-flex size-5.5 shrink-0 items-center justify-center rounded-[5px] text-ink-3 hover:bg-destructive/10 hover:text-destructive cursor-pointer"
                    >
                      <Trash className="size-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>,
      mountHost,
    );
  };

  if (isHidden) return null;

  return (
    <>
      <div
        ref={rowRef}
        data-library-tag-bar="true"
        className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden"
      >
        {visibleTags.map((tag) => {
          const active = selectedTagId === tag.id;
          const tone = resolveSkillTagTone(tag.name);
          return (
            <button
              key={tag.id}
              type="button"
              data-tag-chip={tag.id}
              data-tag-tone={tone}
              data-tag-active={active ? 'true' : 'false'}
              aria-pressed={active}
              onClick={() => onSelectTag(active ? null : tag.id)}
              className={getSkillTagFilterChipClass(
                tag.name,
                active,
                `${TAG_CHIP_SIZE_CLS} gap-1 px-2 text-[11.5px]`,
              )}
            >
              <span>{tag.name}</span>
            </button>
          );
        })}

        {tags.length > 0 ? (
          <button
            ref={triggerRef}
            type="button"
            data-more-tags-trigger="true"
            aria-label={t('skills.library.moreTagsTitle', { count: tags.length })}
            aria-expanded={popoverOpen}
            aria-haspopup="dialog"
            onClick={() => {
              setPopoverOpen((prev) => !prev);
            }}
            className={cn(
              'zv-focus-ring inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-[11.5px] leading-none shadow-none transition-colors select-none',
              hasOverflowSelected || popoverOpen
                ? 'zv-control-flat-active font-medium'
                : 'zv-control-flat',
            )}
          >
            {overflowTags.length > 0 ? (
              <>
                <span>{t('skills.library.moreTags')}</span>
                <CaretDown
                  aria-hidden="true"
                  className={cn(
                    'size-3 shrink-0 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
                    popoverOpen && 'rotate-180',
                  )}
                />
              </>
            ) : (
              <Tag className="size-3 shrink-0" />
            )}
          </button>
        ) : null}
      </div>

      {renderPopover()}

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteTarget(null);
        }}
        title={t('skills.tags.deleteTitle', { name: deleteTarget?.name ?? '' })}
        description={t('skills.tags.deleteDesc')}
        confirmText={t('skills.tags.deleteConfirm')}
        busy={deletingBusy}
        destructive
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
