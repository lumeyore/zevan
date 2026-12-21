import { CaretDown, Check } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import {
  buildCompactClientOptions,
  McpAnchoredPopover,
  McpCompactClientsPopover,
  visibilityEqual,
} from '@/components/mcp-compact-popovers';
import { Tooltip } from '@/components/motion/tooltip';
import { FieldError } from '@/components/ui/input';
import { RadioDotGroup } from '@/components/upstream-sheet-fields';
import {
  ClientVisibilityIcons,
  resolveVisibilityIconSummary,
} from '@/components/upstream-status-badge';
import { fetchTokens, type TokensResponse } from '@/lib/api';
import { normalizeVisibilityClientList } from '@/lib/format';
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
export const areAgentVisibilityStatesEqual = visibilityEqual;

/** Merge registered tokens with any leftover selected clients */
export const buildVisibilityClientOptions = buildCompactClientOptions;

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
                          ? 'border-sky-500/70 bg-sky-500/12 dark:border-sky-400/70 dark:bg-sky-400/16'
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
                          className="pointer-events-none absolute -right-1 -bottom-1 grid size-3.5 place-items-center rounded-[4px] bg-sky-600 text-white dark:bg-sky-500"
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

/** Render compact clickable client visibility popover in service detail header */
export function UpstreamVisibilityPopover({
  upstreamKey,
  agents,
  onSave,
}: UpstreamVisibilityPopoverProps) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [openSession, setOpenSession] = useState(0);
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

  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Close popover when switching selected upstream
  useEffect(() => {
    void upstreamKey;
    setOpen(false);
    setSaving(false);
  }, [upstreamKey]);

  // Fetch registered tokens on popover open edge
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchTokens()
      .then((res) => {
        if (!cancelled) setRegisteredTokens(res.entryTokens || []);
      })
      .catch(() => {
        if (!cancelled) setRegisteredTokens([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const iconSummary = useMemo(() => {
    void locale;
    return resolveVisibilityIconSummary(agents, 4);
  }, [agents, locale]);

  const handleApplyClients = async (nextAgents: { only: string[] }) => {
    if (saving) return;
    setSaving(true);
    try {
      await onSave(nextAgents);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={saving}
        aria-label={t('upstreamsForm.form.visibilityLabel')}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-mcp-detail-visibility-trigger="true"
        data-visibility-mode={savedState.mode}
        title={iconSummary.tooltip}
        onClick={() => {
          if (saving) return;
          if (!open) setOpenSession((n) => n + 1);
          setOpen((prev) => !prev);
        }}
        className={cn(
          'zv-focus-ring zv-control-flat inline-flex h-7 max-w-[18rem] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[13px] font-medium text-[#0f172a] shadow-none transition-colors select-none disabled:cursor-not-allowed disabled:opacity-55 dark:text-foreground',
          open && 'border-[var(--zv-control-border-focus)]',
        )}
      >
        {savedState.mode === 'only' && iconSummary.kind === 'only' && iconSummary.total > 0 ? (
          <ClientVisibilityIcons
            items={iconSummary.visible}
            overflow={iconSummary.overflow}
            size="xs"
          />
        ) : (
          <span className="truncate">{t('terms.allClients')}</span>
        )}
        <CaretDown
          aria-hidden="true"
          className={cn(
            'size-3 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
            open && 'rotate-180 text-foreground',
          )}
        />
      </button>

      <McpAnchoredPopover
        open={open}
        onDismiss={() => {
          if (!saving) setOpen(false);
        }}
        anchorRef={triggerRef}
        popoverKind="clients"
        ariaLabel={t('upstreams.visibility.popoverAria')}
        widthClass="w-[228px]"
      >
        <McpCompactClientsPopover
          key={openSession}
          savedMode={savedState.mode}
          savedItems={savedState.items}
          registeredTokens={registeredTokens}
          saving={saving}
          onApplyClients={handleApplyClients}
        />
      </McpAnchoredPopover>
    </>
  );
}
