import { Check, Plus } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DialogPortalContainerContext, getPopoverMotionProps } from '@/components/ui/overlays';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { getSkillTagPillClass, resolveSkillTagTone } from '@/lib/skill-tag-palette';
import type { SkillTagDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import type { SkillTagItem } from './types';

export interface SkillInlineTagPopoverProps {
  /** Skill identifier used for deterministic DOM attributes */
  skillId: string;
  /** Tags currently applied to this skill */
  skillTags: readonly SkillTagDto[];
  /** All existing tags across the Skill Library */
  allTags: readonly SkillTagItem[];
  /** Disables opening or mutating tags */
  disabled?: boolean;
  /** Toggles an existing tag on or off for this skill */
  onToggleTag: (tagName: string, currentlyApplied: boolean) => Promise<void> | void;
  /** Creates and attaches a new tag by name */
  onAddTag: (tagName: string) => Promise<void> | void;
  /** Extra classes merged onto the `+` trigger button */
  triggerClassName?: string;
}

interface PopoverCoords {
  left: number;
  top: number;
  transformOrigin: 'top left' | 'bottom left';
}

const POPOVER_WIDTH_PX = 212;
const POPOVER_EST_HEIGHT_PX = 220;
const POPOVER_GAP_PX = 5;
const VIEWPORT_PADDING_PX = 8;

function computeInlineTagCoords(
  triggerRect: Pick<DOMRect, 'left' | 'top' | 'bottom'>,
  viewport: { width: number; height: number },
): PopoverCoords {
  const maxLeft = Math.max(
    VIEWPORT_PADDING_PX,
    viewport.width - POPOVER_WIDTH_PX - VIEWPORT_PADDING_PX,
  );
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(triggerRect.left, maxLeft));
  const spaceBelow = viewport.height - triggerRect.bottom - POPOVER_GAP_PX - VIEWPORT_PADDING_PX;
  const openAbove = spaceBelow < 140 && triggerRect.top > spaceBelow;
  const top = openAbove
    ? Math.max(VIEWPORT_PADDING_PX, triggerRect.top - POPOVER_GAP_PX - POPOVER_EST_HEIGHT_PX)
    : Math.max(VIEWPORT_PADDING_PX, triggerRect.bottom + POPOVER_GAP_PX);
  return { left, top, transformOrigin: openAbove ? 'bottom left' : 'top left' };
}

/** Hover-revealed `+` button opening a portaled lightweight popover for inline skill tag toggling and creation */
export function SkillInlineTagPopover({
  skillId,
  skillTags,
  allTags,
  disabled = false,
  onToggleTag,
  onAddTag,
  triggerClassName,
}: SkillInlineTagPopoverProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalContainer = useContext(DialogPortalContainerContext);
  const popoverId = useId();

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewport = {
      width: Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280,
      height:
        Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 800,
    };
    setCoords(computeInlineTagCoords(rect, viewport));
  }, []);

  useWindowReposition(open, updatePosition);

  useEffect(() => {
    if (!open) return;
    const focusInput = () => inputRef.current?.focus({ preventScroll: true });
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(focusInput);
      return () => window.cancelAnimationFrame(frame);
    }
    const timer = setTimeout(focusInput, 0);
    return () => clearTimeout(timer);
  }, [open]);

  const handleDismiss = useCallback((reason: 'escape' | 'pointer' | 'focus') => {
    setOpen(false);
    if (reason === 'escape') {
      triggerRef.current?.focus();
    }
  }, []);

  useDismiss(open, handleDismiss, popoverRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  const appliedNames = useMemo(
    () => new Set(skillTags.map((item) => item.name.trim().toLowerCase())),
    [skillTags],
  );

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredTags = useMemo(() => {
    if (!normalizedQuery) return allTags;
    return allTags.filter((tag) => tag.name.toLowerCase().includes(normalizedQuery));
  }, [allTags, normalizedQuery]);

  const exactExistingTag = useMemo(
    () => allTags.find((tag) => tag.name.trim().toLowerCase() === normalizedQuery) ?? null,
    [allTags, normalizedQuery],
  );

  const stopBubble = (event: React.SyntheticEvent) => {
    event.stopPropagation();
  };

  const handleSubmitNewTag = async () => {
    if (busy || disabled || !trimmedQuery) return;
    setBusy(true);
    try {
      if (exactExistingTag) {
        const applied = appliedNames.has(exactExistingTag.name.trim().toLowerCase());
        if (!applied) {
          await onToggleTag(exactExistingTag.name, false);
        }
      } else {
        await onAddTag(trimmedQuery);
      }
      setQuery('');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleExisting = async (tagName: string) => {
    if (busy || disabled) return;
    const applied = appliedNames.has(tagName.trim().toLowerCase());
    setBusy(true);
    try {
      await onToggleTag(tagName, applied);
    } finally {
      setBusy(false);
    }
  };

  const renderPopover = () => {
    if (typeof document === 'undefined') return null;
    const mountHost = portalContainer ?? document.body;
    const motionProps = getPopoverMotionProps(reduce, Boolean(coords));

    return createPortal(
      <AnimatePresence
        onExitComplete={() => {
          if (!openRef.current) {
            setCoords(null);
            setQuery('');
          }
        }}
      >
        {open ? (
          <motion.div
            key="skill-inline-tag-popover"
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={t('skills.tags.inlineAddAria')}
            data-inline-tag-popover={skillId}
            {...motionProps}
            onClick={stopBubble}
            onPointerDown={stopBubble}
            onMouseDown={stopBubble}
            style={{
              position: 'fixed',
              left: coords ? `${coords.left}px` : 0,
              top: coords ? `${coords.top}px` : 0,
              width: `${POPOVER_WIDTH_PX}px`,
              visibility: coords ? 'visible' : 'hidden',
              transformOrigin: coords?.transformOrigin ?? 'top left',
            }}
            className="z-50 rounded-[10px] border border-border-strong/90 bg-popover p-2 text-popover-foreground shadow-[0_12px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.62)]"
          >
            <input
              ref={inputRef}
              type="text"
              value={query}
              disabled={busy || disabled}
              data-inline-tag-input="true"
              placeholder={t('skills.tags.inlineInputPlaceholder')}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleSubmitNewTag();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setOpen(false);
                  triggerRef.current?.focus();
                }
              }}
              className="zv-input-base h-7 px-2 text-[12px]"
            />

            {trimmedQuery && !exactExistingTag ? (
              <button
                type="button"
                disabled={busy || disabled}
                data-inline-tag-create="true"
                onClick={() => void handleSubmitNewTag()}
                className="mt-1.5 flex w-full cursor-pointer items-center gap-1.5 rounded-[6px] px-2 py-1 text-left text-[12px] font-medium text-foreground transition-colors hover:bg-surface-hover disabled:cursor-default disabled:opacity-50"
              >
                <Plus weight="bold" aria-hidden="true" className="size-3 shrink-0 text-ink-2" />
                <span className="truncate">
                  {t('skills.tags.inlineCreateAction', { name: trimmedQuery })}
                </span>
              </button>
            ) : null}

            {filteredTags.length > 0 ? (
              <div className="mt-1.5 border-t border-border/60 pt-1.5">
                <div className="px-1.5 pb-1 text-[11.5px] font-medium text-ink-3 select-none">
                  {t('skills.tags.inlineExistingHeader')}
                </div>
                <div className="max-h-[144px] space-y-0.5 overflow-y-auto">
                  {filteredTags.map((tag) => {
                    const applied = appliedNames.has(tag.name.trim().toLowerCase());
                    const tone = resolveSkillTagTone(tag.name);
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        disabled={busy || disabled}
                        data-inline-tag-option={tag.id}
                        data-inline-tag-active={applied ? 'true' : 'false'}
                        data-tag-tone={tone}
                        onClick={() => void handleToggleExisting(tag.name)}
                        className={cn(
                          'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-1.5 py-1 text-left text-[13px] transition-colors hover:bg-surface-hover disabled:cursor-default disabled:opacity-50',
                          applied ? 'font-medium text-foreground' : 'text-ink-2',
                        )}
                      >
                        <span className={getSkillTagPillClass(tag.name)}>
                          <span>{tag.name}</span>
                        </span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex size-3.5 shrink-0 items-center justify-center',
                            applied ? 'text-emerald-600 dark:text-emerald-400' : 'opacity-0',
                          )}
                        >
                          <Check weight="bold" className="size-3" />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : !trimmedQuery ? (
              <div className="mt-1.5 px-1.5 py-1 text-[11.5px] text-ink-3 select-none">
                {t('skills.tags.inlineEmpty')}
              </div>
            ) : null}
          </motion.div>
        ) : null}
      </AnimatePresence>,
      mountHost,
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={t('skills.tags.inlineAddAria')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        data-inline-tag-add-btn={skillId}
        onPointerDown={stopBubble}
        onMouseDown={stopBubble}
        onClick={(event) => {
          stopBubble(event);
          if (disabled) return;
          setOpen((prev) => {
            if (!prev) setQuery('');
            return !prev;
          });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            stopBubble(event);
          }
        }}
        className={cn(
          'inline-flex h-[18px] w-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] border border-dashed border-border-strong/80 text-ink-3 transition-opacity duration-120 hover:border-foreground/50 hover:bg-black/[0.04] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.06]',
          open ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
          triggerClassName,
        )}
      >
        <Plus weight="bold" aria-hidden="true" className="size-2.5" />
      </button>
      {renderPopover()}
    </>
  );
}
