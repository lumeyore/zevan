import { CaretDown, Check, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ClientIcon, findPresetClient } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { OVERLAY_ENTER_TRANSITION, OVERLAY_EXIT_TRANSITION } from '@/components/ui/overlays';
import { GLOBAL_PROJECT_SENTINEL, normalizeCallProjectQueryValue } from '@/lib/api';
import { isBuiltinGatewayUpstream } from '@/lib/call-helpers';
import { resolveClientIconId } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram, type ProjectTagStyle } from '@/lib/palette';
import { cn } from '@/lib/utils';

export interface MultiFilterOption {
  // Submitted query value
  value: string;
  // Dropdown display label
  label: string;
  // Additional search keywords
  keywords?: readonly string[];
  // Option dot hex color
  colorHex?: string;
  // Project tag color tint styles
  tagStyle?: ProjectTagStyle;
  // Monospace font flag
  mono?: boolean;
}

export interface MultiFilterComboboxProps {
  // Combobox semantic variant
  variant: 'project' | 'client' | 'upstream';
  // Input placeholder text
  placeholder: string;
  // Accessible name
  ariaLabel: string;
  // Selected values list
  values: string[];
  // Dropdown candidate options
  options: MultiFilterOption[];
  // Input draft text value
  draftValue?: string;
  // Draft change callback
  onDraftChange?: (next: string) => void;
  // Dark theme flag
  isDark?: boolean;
  // Normalizer for Enter-submitted free-text input
  normalizeFreeInput?: (raw: string) => string;
  // Selected values change callback
  onChange: (next: string[]) => void;
  // Extra container class name
  className?: string;
}

/** Render multi-select filter combobox supporting free-text tags and compact client icon chips */
export function MultiFilterCombobox({
  variant,
  placeholder,
  ariaLabel,
  values,
  options,
  draftValue,
  onDraftChange,
  isDark = false,
  normalizeFreeInput,
  onChange,
  className,
}: MultiFilterComboboxProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const listboxId = useId();
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [internalDraft, setInternalDraft] = useState('');

  const draft = draftValue !== undefined ? draftValue : internalDraft;
  const setDraft = (next: string) => {
    if (draftValue === undefined) {
      setInternalDraft(next);
    }
    onDraftChange?.(next);
  };

  const handleDismiss = useCallback(() => {
    setOpen(false);
    setHighlightedIndex(-1);
  }, []);

  useDismiss(open, handleDismiss, rootRef, { focusOutside: true });

  const optionMap = useMemo(() => {
    const map = new Map<string, MultiFilterOption>();
    for (const opt of options) {
      map.set(opt.value, opt);
    }
    return map;
  }, [options]);

  const filteredOptions = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) => {
      if (opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q)) {
        return true;
      }
      return Boolean(opt.keywords?.some((kw) => kw.toLowerCase().includes(q)));
    });
  }, [options, draft]);

  useEffect(() => {
    if (!open) {
      setHighlightedIndex(-1);
      return;
    }
    setHighlightedIndex((prev) => {
      if (filteredOptions.length === 0) return -1;
      return prev >= filteredOptions.length ? 0 : prev;
    });
  }, [open, filteredOptions.length]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    optionRefs.current[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const handleToggleValue = (val: string) => {
    const next = values.includes(val) ? values.filter((item) => item !== val) : [...values, val];
    setDraft('');
    onChange(next);
  };

  const handleRemoveValue = (val: string) => {
    onChange(values.filter((item) => item !== val));
  };

  const handleCommitDraft = () => {
    const raw = draft.trim();
    if (!raw) return;
    const normalized = normalizeFreeInput ? normalizeFreeInput(raw) : raw;
    if (!normalized) return;
    setDraft('');
    if (!values.includes(normalized)) {
      onChange([...values, normalized]);
    }
  };

  return (
    <div ref={rootRef} className={cn('relative min-w-[168px] flex-1', className)}>
      <div
        onClick={() => {
          inputRef.current?.focus();
          setOpen(true);
        }}
        className={cn(
          'relative flex min-h-8 w-full flex-wrap items-center gap-1 rounded-[7px] border bg-card py-[3px] pr-6 pl-1.5 transition-colors cursor-text',
          open ? 'border-foreground' : 'border-border-strong hover:border-foreground/60',
        )}
      >
        {values.map((val) => {
          const opt = optionMap.get(val);
          if (variant === 'client') {
            const preset = findPresetClient(val);
            const displayLabel = opt?.label || preset?.name || val;
            const iconId = resolveClientIconId(val, displayLabel);
            return (
              <Tooltip
                key={val}
                content={t('filter.clientChipTooltip', { label: displayLabel })}
                side="top"
                sideOffset={5}
              >
                <button
                  type="button"
                  aria-label={t('filter.removeClientAria', { label: displayLabel })}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveValue(val);
                  }}
                  className="inline-flex h-[22px] shrink-0 items-center gap-0.5 rounded-[5px] border border-border-strong bg-card-subtle pr-1 pl-1 text-foreground transition-colors hover:border-destructive/50 hover:bg-destructive/8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none"
                >
                  {iconId ? (
                    <ClientIcon id={iconId} className="size-3.5" />
                  ) : (
                    <span className="grid size-3.5 place-items-center rounded-[3px] bg-secondary text-[8.5px] font-bold leading-none text-ink-2">
                      {buildNodeMonogram(displayLabel)}
                    </span>
                  )}
                  <X className="size-2.5 text-ink-3" />
                </button>
              </Tooltip>
            );
          }

          if (variant === 'project') {
            const isGlobal = normalizeCallProjectQueryValue(val) === GLOBAL_PROJECT_SENTINEL;
            const label = isGlobal ? t('common.global') : opt?.label || val;
            const tagStyle = !isGlobal ? opt?.tagStyle : undefined;
            return (
              <span
                key={val}
                style={
                  tagStyle
                    ? {
                        backgroundColor: tagStyle.backgroundColor,
                        borderColor: tagStyle.borderColor,
                        color: tagStyle.color,
                      }
                    : undefined
                }
                className={cn(
                  'inline-flex h-[22px] max-w-[148px] shrink-0 items-center gap-1 rounded-[5px] border pr-1 pl-1.5 text-[0.6875rem] font-medium select-none',
                  !tagStyle && 'border-border bg-secondary text-foreground',
                )}
              >
                {tagStyle && (
                  <span
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tagStyle.hex }}
                  />
                )}
                <span className={cn('truncate', !isGlobal && 'font-mono')}>{label}</span>
                <button
                  type="button"
                  aria-label={t('filter.removeProjectAria', { label })}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveValue(val);
                  }}
                  className="relative inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] opacity-65 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-2 after:-inset-x-1.5"
                >
                  <X className="size-2.5" />
                </button>
              </span>
            );
          }

          const isBuiltin = isBuiltinGatewayUpstream(val);
          const label = isBuiltin ? t('common.builtinGateway') : opt?.label || val;
          return (
            <span
              key={val}
              className={cn(
                'inline-flex h-[22px] max-w-[152px] shrink-0 items-center gap-1 rounded-[5px] border pr-1 pl-1.5 text-[0.6875rem] font-medium select-none',
                isBuiltin
                  ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-700 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'border-border bg-secondary text-foreground',
              )}
            >
              <span className={cn('truncate', !isBuiltin && 'font-mono')}>{label}</span>
              <button
                type="button"
                aria-label={t('filter.removeUpstreamAria', { label })}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemoveValue(val);
                }}
                className="relative inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] opacity-65 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-2 after:-inset-x-1.5"
              >
                <X className="size-2.5" />
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          type="text"
          role="combobox"
          value={draft}
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            open && highlightedIndex >= 0 && filteredOptions[highlightedIndex]
              ? `${listboxId}-opt-${highlightedIndex}`
              : undefined
          }
          placeholder={values.length === 0 ? placeholder : ''}
          autoComplete="off"
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setDraft(e.target.value);
            setHighlightedIndex(-1);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setHighlightedIndex(filteredOptions.length > 0 ? 0 : -1);
              } else if (filteredOptions.length > 0) {
                setHighlightedIndex((prev) => (prev + 1) % filteredOptions.length);
              }
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setHighlightedIndex(filteredOptions.length > 0 ? filteredOptions.length - 1 : -1);
              } else if (filteredOptions.length > 0) {
                setHighlightedIndex((prev) => (prev <= 0 ? filteredOptions.length - 1 : prev - 1));
              }
            } else if (e.key === 'Enter') {
              if (open && highlightedIndex >= 0 && filteredOptions[highlightedIndex]) {
                e.preventDefault();
                handleToggleValue(filteredOptions[highlightedIndex].value);
              } else if (draft.trim()) {
                e.preventDefault();
                handleCommitDraft();
              }
            } else if (e.key === 'Backspace' && !draft && values.length > 0) {
              e.preventDefault();
              handleRemoveValue(values[values.length - 1]);
            }
          }}
          className="h-[22px] min-w-[44px] flex-1 border-none bg-transparent px-1 text-[0.75rem] text-foreground placeholder:text-ink-3 outline-none"
        />

        <CaretDown
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-ink-3 transition-transform duration-150',
            open && 'rotate-180',
          )}
        />
      </div>

      {/* Multi-select dropdown menu */}
      <AnimatePresence>
        {open && (
          <motion.div
            key="multi-filter-listbox"
            id={listboxId}
            role="listbox"
            aria-multiselectable="true"
            aria-label={t('filter.listboxAria', { label: ariaLabel })}
            initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: -3 }}
            animate={{
              opacity: 1,
              scale: 1,
              y: 0,
              transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
            }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0 } }
                : { opacity: 0, scale: 0.97, y: -3, transition: OVERLAY_EXIT_TRANSITION }
            }
            style={{ transformOrigin: 'top center' }}
            className={cn(
              'absolute top-[calc(100%+4px)] left-0 right-0 z-40 max-h-56 overflow-y-auto rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_18px_40px_-14px_rgba(15,23,42,0.22)]',
              isDark && 'shadow-[0_20px_44px_-14px_rgba(0,0,0,0.65)]',
            )}
          >
            {filteredOptions.length === 0 ? (
              <div className="px-2.5 py-2 text-[0.71875rem] text-ink-3">
                {draft.trim()
                  ? t('filter.pressEnterCustom', { query: draft.trim() })
                  : t('filter.noPresetsHint')}
              </div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const picked = values.includes(opt.value);
                const active = idx === highlightedIndex;
                const clientIconId =
                  variant === 'client' ? resolveClientIconId(opt.value, opt.label) : null;
                return (
                  <div
                    key={opt.value}
                    id={`${listboxId}-opt-${idx}`}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    role="option"
                    tabIndex={-1}
                    aria-selected={picked}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleToggleValue(opt.value);
                    }}
                    className={cn(
                      'flex items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-[0.75rem] transition-colors cursor-pointer select-none',
                      picked
                        ? active
                          ? 'bg-indigo-500/18 font-semibold text-foreground dark:bg-indigo-400/22'
                          : 'bg-indigo-500/10 font-semibold text-foreground dark:bg-indigo-400/14'
                        : active
                          ? 'bg-surface-hover text-foreground'
                          : 'text-foreground hover:bg-surface-hover',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {variant === 'client' &&
                        (clientIconId ? (
                          <ClientIcon id={clientIconId} className="size-4" />
                        ) : (
                          <span className="grid size-4 shrink-0 place-items-center rounded-[4px] bg-secondary text-[9px] font-bold text-ink-2">
                            {buildNodeMonogram(opt.label)}
                          </span>
                        ))}
                      {variant === 'project' && opt.colorHex && (
                        <span
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: opt.colorHex }}
                        />
                      )}
                      <span className={cn('truncate', opt.mono && 'font-mono')}>{opt.label}</span>
                    </span>
                    <Check
                      weight="bold"
                      className={cn(
                        'size-3.5 shrink-0',
                        picked ? 'text-indigo-600 dark:text-indigo-400' : 'text-transparent',
                      )}
                    />
                  </div>
                );
              })
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
