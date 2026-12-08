import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { CaretDown, Check } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClientAvatar } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/input';
import {
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import { RadioDotGroup } from '@/components/upstream-sheet-fields';
import {
  ClientVisibilityIcons,
  resolveVisibilityIconSummary,
} from '@/components/upstream-status-badge';
import { fetchTokens, type TokensResponse } from '@/lib/api';
import {
  findPresetClient,
  formatVisibilityClientLabel,
  normalizeVisibilityClientId,
  normalizeVisibilityClientList,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { cn } from '@/lib/utils';

export type AgentVisibilityMode = 'all' | 'only';

export interface AgentVisibilityRules {
  // Allowlisted client identifiers
  only?: string[];
}

export interface AgentVisibilityState {
  // Visibility mode
  mode: AgentVisibilityMode;
  // Selected client identifiers list
  items: string[];
}

export interface VisibilityClientOption {
  // Canonical client identifier
  id: string;
  // Client display name
  label: string;
  // Icon lookup key
  clientKind: string;
  // Registered token flag
  isRegistered: boolean;
}

/** Resolve visibility mode radio options in active locale */
function getModeOptions(): ReadonlyArray<{ value: AgentVisibilityMode; label: string }> {
  return [
    { value: 'all', label: translate('terms.allClients') },
    { value: 'only', label: translate('terms.selectedClients') },
  ];
}

/** Extract initial client visibility state for the form */
export function deriveAgentVisibilityState(only?: string[]): AgentVisibilityState {
  const cleanOnly = normalizeVisibilityClientList(only);
  if (cleanOnly.length > 0) {
    return { mode: 'only', items: cleanOnly };
  }
  return { mode: 'all', items: [] };
}

/** Build backend client visibility rule payload */
export function buildAgentVisibilityRules(state: AgentVisibilityState): {
  only: string[];
} {
  const normalized = normalizeVisibilityClientList(state.items);
  if (state.mode === 'only') {
    return { only: normalized };
  }
  return { only: [] };
}

/** Validate client visibility rule constraints */
export function validateAgentVisibilityState(state: AgentVisibilityState): string | null {
  if (state.mode === 'only' && normalizeVisibilityClientList(state.items).length === 0) {
    return translate('upstreams.visibility.minOneError');
  }
  return null;
}

/** Check whether two client visibility states are equivalent */
export function areAgentVisibilityStatesEqual(
  a: AgentVisibilityState,
  b: AgentVisibilityState,
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'all') return true;
  const listA = [...normalizeVisibilityClientList(a.items)].sort();
  const listB = [...normalizeVisibilityClientList(b.items)].sort();
  if (listA.length !== listB.length) return false;
  return listA.every((item, idx) => item === listB[idx]);
}

/** Merge registered tokens with any leftover selected clients */
export function buildVisibilityClientOptions(
  registeredTokens: TokensResponse['entryTokens'],
  selectedAgents: string[],
): VisibilityClientOption[] {
  const seen = new Set<string>();
  const list: VisibilityClientOption[] = [];

  for (const tok of registeredTokens) {
    if (tok.id === 'default') continue;
    const visId = resolveTokenVisibilityId(tok);
    if (!visId || seen.has(visId)) continue;
    seen.add(visId);
    const preset = findPresetClient(visId);
    const label = preset ? preset.name : tok.name.trim() || formatVisibilityClientLabel(visId);
    list.push({
      id: visId,
      label,
      clientKind: tok.clientKind || visId,
      isRegistered: true,
    });
  }

  for (const rawId of selectedAgents) {
    const clean = normalizeVisibilityClientId(rawId);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    list.push({
      id: clean,
      label: formatVisibilityClientLabel(clean),
      clientKind: clean,
      isRegistered: false,
    });
  }

  return list;
}

interface UpstreamVisibilityEditorProps {
  // Active visibility mode
  mode: AgentVisibilityMode;
  // Selected clients list
  selectedAgents: string[];
  // Registered client tokens list
  registeredTokens: TokensResponse['entryTokens'];
  // Dark theme flag
  isDark: boolean;
  // Compact popover layout flag
  compact?: boolean;
  // Validation error message
  error?: string | null;
  // Visibility mode change callback
  onModeChange: (nextMode: AgentVisibilityMode) => void;
  // Client checkbox toggle callback
  onToggleAgent: (clientId: string) => void;
}

/** Render shared two-mode client visibility editor */
export function UpstreamVisibilityEditor({
  mode,
  selectedAgents,
  registeredTokens,
  isDark,
  compact = false,
  error,
  onModeChange,
  onToggleAgent,
}: UpstreamVisibilityEditorProps) {
  const { t, locale } = useI18n();
  const modeOptions = useMemo(() => {
    void locale;
    return getModeOptions();
  }, [locale]);
  const options = useMemo(
    () => buildVisibilityClientOptions(registeredTokens, selectedAgents),
    [registeredTokens, selectedAgents],
  );

  return (
    <div className={cn('min-w-0', compact ? 'space-y-2' : 'space-y-2.5')}>
      <RadioDotGroup
        ariaLabel={t('upstreams.visibility.modeAria')}
        value={mode}
        options={modeOptions}
        onChange={onModeChange}
      />

      {mode === 'only' && (
        <div className="space-y-2">
          {options.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-border bg-card-subtle/40 px-3 py-3 text-center text-[0.75rem] text-ink-3">
              {t('upstreams.visibility.noTokensHint')}
            </div>
          ) : (
            <div
              data-testid="visibility-client-icon-grid"
              className="flex flex-wrap items-center gap-1.5"
            >
              {options.map((opt) => {
                const checked = selectedAgents.includes(opt.id);
                const tipText = opt.isRegistered
                  ? opt.label
                  : t('upstreams.visibility.unregisteredSuffix', { label: opt.label });
                return (
                  <Tooltip key={opt.id} content={tipText} side="top" sideOffset={6}>
                    <button
                      type="button"
                      aria-label={opt.label}
                      aria-pressed={checked}
                      data-client-id={opt.id}
                      onClick={() => onToggleAgent(opt.id)}
                      className={cn(
                        'relative grid size-9 shrink-0 place-items-center rounded-[8px] border transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45',
                        checked
                          ? 'border-sky-500/70 bg-sky-500/12 ring-1 ring-sky-500/20 dark:border-sky-400/70 dark:bg-sky-400/16 dark:ring-sky-400/25'
                          : 'border-border bg-card-subtle opacity-70 hover:border-border-strong hover:bg-surface-hover/65 hover:opacity-100',
                        !opt.isRegistered && !checked && 'border-dashed',
                      )}
                    >
                      <ClientAvatar
                        name={opt.label}
                        clientKind={opt.clientKind}
                        isDark={isDark}
                        size="md"
                        className="border-0 bg-transparent"
                      />
                      {checked && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute -right-1 -bottom-1 grid size-3.5 place-items-center rounded-[4px] bg-sky-600 text-white shadow-xs dark:bg-sky-500"
                        >
                          <Check weight="bold" className="size-2.5" />
                        </span>
                      )}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}

          <FieldError message={error} />
        </div>
      )}
    </div>
  );
}

interface UpstreamVisibilityPopoverProps {
  // Current unique upstream key
  upstreamKey: string;
  // Saved client visibility rule
  agents?: AgentVisibilityRules;
  // Dark theme flag
  isDark: boolean;
  // Save new visibility rule callback
  onSave: (nextAgents: { only: string[] }) => Promise<void>;
}

/** Render clickable client visibility popover in service detail header */
export function UpstreamVisibilityPopover({
  upstreamKey,
  agents,
  isDark,
  onSave,
}: UpstreamVisibilityPopoverProps) {
  const { t, plural, locale } = useI18n();
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);

  const savedItemsKey = normalizeVisibilityClientList(agents?.only).join('\u0000');
  const savedState = useMemo<AgentVisibilityState>(
    () =>
      savedItemsKey
        ? { mode: 'only', items: savedItemsKey.split('\u0000') }
        : { mode: 'all', items: [] },
    [savedItemsKey],
  );
  const savedStateRef = useRef(savedState);
  savedStateRef.current = savedState;
  const [draftMode, setDraftMode] = useState<AgentVisibilityMode>(savedState.mode);
  const [draftItems, setDraftItems] = useState<string[]>(savedState.items);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ x: number; y: number; placement: string } | null>(null);

  // Close popover and reset draft when switching selected upstream
  useEffect(() => {
    void upstreamKey;
    setOpen(false);
    setSaving(false);
    setDraftMode(savedStateRef.current.mode);
    setDraftItems(savedStateRef.current.items);
  }, [upstreamKey]);

  // Initialize draft and fetch registered tokens on popover open edge
  useEffect(() => {
    if (!open) return;
    setDraftMode(savedStateRef.current.mode);
    setDraftItems(savedStateRef.current.items);
    let cancelled = false;
    void fetchTokens()
      .then((res) => {
        if (!cancelled) {
          setRegisteredTokens(res.entryTokens || []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegisteredTokens([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Compute viewport-clamped popover coordinates
  useLayoutEffect(() => {
    if (!open) return;
    if (!triggerRef.current || !panelRef.current) return;
    const referenceEl = triggerRef.current;
    const floatingEl = panelRef.current;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y, placement }) => setCoords({ x, y, placement }));
    };
    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [open]);

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (saving) return;
      const target = ev.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !saving) {
        ev.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, saving]);

  const draftState = useMemo<AgentVisibilityState>(
    () => ({ mode: draftMode, items: draftItems }),
    [draftMode, draftItems],
  );
  const isDirty = useMemo(
    () => !areAgentVisibilityStatesEqual(savedState, draftState),
    [savedState, draftState],
  );
  const validationError = useMemo(() => {
    void locale;
    return validateAgentVisibilityState(draftState);
  }, [draftState, locale]);
  const iconSummary = useMemo(() => {
    void locale;
    return resolveVisibilityIconSummary(agents, 4);
  }, [agents, locale]);

  const triggerToneClass =
    iconSummary.kind === 'only'
      ? 'border-border-strong/85 bg-card text-foreground hover:border-border-strong hover:bg-surface-hover/85 dark:border-border-strong/80 dark:bg-card dark:hover:bg-surface-hover'
      : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-surface-hover/80 hover:text-foreground';

  // Toggle selection state for a single client
  const handleToggleAgent = (clientId: string) => {
    const clean = normalizeVisibilityClientId(clientId);
    if (!clean) return;
    setDraftItems((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [...prev, clean],
    );
  };

  // Submit and persist visibility rule
  const handleSave = async () => {
    if (saving || !isDirty || validationError) return;
    setSaving(true);
    try {
      await onSave(buildAgentVisibilityRules(draftState));
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const triggerAriaLabel =
    iconSummary.kind === 'only'
      ? t('upstreams.visibility.triggerAriaOnly', { summary: iconSummary.tooltip })
      : t('upstreams.visibility.triggerAriaAll');

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      aria-label={triggerAriaLabel}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-visibility-mode={iconSummary.kind}
      onClick={() => setOpen((prev) => !prev)}
      className={cn(
        'inline-flex h-6 shrink-0 items-center rounded-[6px] border text-[0.6875rem] font-medium transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45',
        iconSummary.kind === 'only' ? 'gap-[5px] px-[7px]' : 'gap-1 px-2',
        triggerToneClass,
        open && 'border-border-strong bg-surface-hover/85 ring-1 ring-border-strong/45',
      )}
    >
      {iconSummary.kind === 'only' ? (
        <ClientVisibilityIcons
          items={iconSummary.visible}
          overflow={iconSummary.overflow}
          size="sm"
        />
      ) : (
        <span>{t('terms.allClients')}</span>
      )}
      <CaretDown
        weight="bold"
        className={cn(
          'size-2.5 shrink-0 text-ink-3 transition-transform',
          reduce ? 'duration-0' : 'duration-150',
          open && 'rotate-180 text-foreground',
        )}
      />
    </button>
  );

  return (
    <>
      {open ? (
        triggerButton
      ) : (
        <Tooltip content={iconSummary.tooltip} side="top" sideOffset={6}>
          {triggerButton}
        </Tooltip>
      )}

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence onExitComplete={() => setCoords(null)}>
            {open && (
              <motion.div
                key="upstream-visibility-popover"
                ref={panelRef}
                role="dialog"
                aria-label={t('upstreams.visibility.popoverAria')}
                initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
                animate={
                  coords
                    ? {
                        opacity: 1,
                        scale: 1,
                        transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
                      }
                    : reduce
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.97 }
                }
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: 0 } }
                    : { opacity: 0, scale: 0.97, transition: OVERLAY_EXIT_TRANSITION }
                }
                style={{
                  position: 'fixed',
                  left: coords ? `${coords.x}px` : 0,
                  top: coords ? `${coords.y}px` : 0,
                  visibility: coords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
                }}
                className="z-50 w-[372px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_30px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.58)]"
              >
                {/* Popover header title and count */}
                <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[0.78125rem] font-semibold text-foreground">
                      {t('upstreams.visibility.title')}
                    </div>
                    <div className="text-[0.6875rem] text-ink-3">
                      {t('upstreams.visibility.subtitle')}
                    </div>
                  </div>
                  {draftMode === 'only' && draftItems.length > 0 && (
                    <span className="shrink-0 rounded-[6px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2">
                      {plural(
                        draftItems.length,
                        {
                          one: t('upstreams.visibility.selectedCountOne'),
                          other: t('upstreams.visibility.selectedCountOther'),
                        },
                        { count: draftItems.length },
                      )}
                    </span>
                  )}
                </div>

                {/* Shared visibility editor area */}
                <div className="px-3.5 py-3">
                  <UpstreamVisibilityEditor
                    mode={draftMode}
                    selectedAgents={draftItems}
                    registeredTokens={registeredTokens}
                    isDark={isDark}
                    compact
                    onModeChange={setDraftMode}
                    onToggleAgent={handleToggleAgent}
                  />
                </div>

                {/* Footer validation hint and action bar */}
                <div className="flex items-center justify-between gap-2 border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
                  <div className="min-w-0 text-[0.6875rem]">
                    {validationError ? (
                      <span className="text-destructive">
                        {t('upstreams.visibility.minOneShort')}
                      </span>
                    ) : isDirty ? (
                      <span className="text-ink-3">{t('upstreams.visibility.applyHint')}</span>
                    ) : (
                      <span className="text-ink-3">{t('upstreams.visibility.unchangedHint')}</span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={saving}
                      onClick={() => setOpen(false)}
                      className="rounded-[6px]"
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      size="xs"
                      disabled={saving || !isDirty || Boolean(validationError)}
                      onClick={() => void handleSave()}
                      className="rounded-[6px]"
                    >
                      {saving ? t('upstreams.visibility.saving') : t('common.save')}
                    </Button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
