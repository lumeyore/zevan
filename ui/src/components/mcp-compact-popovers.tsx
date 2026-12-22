import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { CaretDown, Check, MagnifyingGlass } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { ClientIcon } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { getPopoverMotionProps, resolvePopoverTransformOrigin } from '@/components/ui/overlays';
import type { ProjectScope, TokensResponse } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import {
  findPresetClient,
  formatVisibilityClientLabel,
  normalizeVisibilityClientId,
  normalizeVisibilityClientList,
  resolveClientIconId,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram, resolveProjectColorHex } from '@/lib/palette';
import { cn } from '@/lib/utils';
import { useMcpV3Text } from '@/locales/v3/mcp-redesign';

const POPOVER_MARGIN_PX = 12;
const CANVAS_LEFT_INSET_PX = 8;
const DISCLOSURE_ENTER = { duration: 0.15, ease: EASE_OUT } as const;
const DISCLOSURE_EXIT = { duration: 0.12, ease: EASE_OUT } as const;
const SCOPE_MENU_BTN_CLS =
  'flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 text-left transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-55';
const CLIENTS_MENU_BTN_CLS =
  'flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2.5 text-left text-[12.5px] transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-55';

export interface CompactProjectOption {
  id: string;
  name?: string;
  color?: string | null;
}

export interface ClampedPopoverCoords {
  x: number;
  y: number;
  placement: string;
}

export function normalizeScope(scope?: ProjectScope | null): ProjectScope {
  if (!scope) return { mode: 'all', projects: [] };
  if (scope.mode === 'unassigned') return { mode: 'unassigned', projects: [] };
  if (scope.mode === 'selected') {
    const deduped: string[] = [];
    for (const raw of scope.projects || []) {
      const clean = raw.trim();
      if (clean && !deduped.includes(clean)) deduped.push(clean);
    }
    return { mode: 'selected', projects: deduped };
  }
  return { mode: 'all', projects: [] };
}

export function scopesEqual(a: ProjectScope, b: ProjectScope): boolean {
  const na = normalizeScope(a);
  const nb = normalizeScope(b);
  if (na.mode !== nb.mode) return false;
  if (na.mode !== 'selected') return true;
  if (na.projects.length !== nb.projects.length) return false;
  const sa = [...na.projects].sort();
  const sb = [...nb.projects].sort();
  return sa.every((item, idx) => item === sb[idx]);
}

export function normalizeProjectItems(
  projects: ReadonlyArray<string | CompactProjectOption>,
  selectedIds: readonly string[] = [],
): Array<{ id: string; label: string; color?: string | null }> {
  const seen = new Set<string>();
  const out: Array<{ id: string; label: string; color?: string | null }> = [];
  for (const item of projects) {
    const id = (typeof item === 'string' ? item : item.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === 'string' ? id : item.name?.trim() || id;
    const color = typeof item === 'string' ? undefined : item.color;
    out.push({ id, label, color });
  }
  for (const raw of selectedIds) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id });
  }
  return out;
}

export function buildCompactClientOptions(
  registeredTokens: TokensResponse['entryTokens'],
  selectedAgents: readonly string[],
): Array<{ id: string; label: string; clientKind: string; isRegistered: boolean }> {
  const seen = new Set<string>();
  const out: Array<{ id: string; label: string; clientKind: string; isRegistered: boolean }> = [];
  for (const tok of registeredTokens) {
    if (tok.id === 'default') continue;
    const visId = resolveTokenVisibilityId(tok);
    if (!visId || seen.has(visId)) continue;
    seen.add(visId);
    const preset = findPresetClient(visId);
    const label = preset ? preset.name : tok.name.trim() || formatVisibilityClientLabel(visId);
    out.push({ id: visId, label, clientKind: tok.clientKind || visId, isRegistered: true });
  }
  for (const rawId of selectedAgents) {
    const clean = normalizeVisibilityClientId(rawId);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push({
      id: clean,
      label: formatVisibilityClientLabel(clean),
      clientKind: clean,
      isRegistered: false,
    });
  }
  return out;
}

export function visibilityEqual(
  a: { mode: 'all' | 'only'; items: readonly string[] },
  b: { mode: 'all' | 'only'; items: readonly string[] },
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'all') return true;
  const la = [...normalizeVisibilityClientList([...a.items])].sort();
  const lb = [...normalizeVisibilityClientList([...b.items])].sort();
  if (la.length !== lb.length) return false;
  return la.every((item, idx) => item === lb[idx]);
}

/** Compute popover coordinates clamped inside the main canvas so it never overlaps the sidebar */
export async function computeClampedMcpPopoverCoords(
  anchor: HTMLElement,
  panel: HTMLElement,
  preferredPlacement: 'bottom-end' | 'bottom-start' = 'bottom-end',
): Promise<ClampedPopoverCoords> {
  const { x, y, placement } = await computePosition(anchor, panel, {
    strategy: 'fixed',
    placement: preferredPlacement,
    middleware: [
      offset(6),
      flip({ padding: POPOVER_MARGIN_PX }),
      shift({ padding: POPOVER_MARGIN_PX }),
    ],
  });

  const viewportWidth =
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1280;
  const panelWidth = panel.getBoundingClientRect().width || panel.offsetWidth || 228;

  // Keep popover inside main content canvas when sidebar is present
  const mainCanvas =
    anchor.closest('main') ??
    (typeof document !== 'undefined' ? document.getElementById('zevan-main-overlay-root') : null);
  const canvasRect = mainCanvas?.getBoundingClientRect();
  const minLeft =
    canvasRect && canvasRect.width > 0
      ? Math.max(POPOVER_MARGIN_PX, canvasRect.left + CANVAS_LEFT_INSET_PX)
      : POPOVER_MARGIN_PX;
  const maxLeft = Math.max(minLeft, viewportWidth - panelWidth - POPOVER_MARGIN_PX);
  const clampedX = Math.max(minLeft, Math.min(x, maxLeft));

  return { x: clampedX, y, placement };
}

export interface McpAnchoredPopoverProps {
  open: boolean;
  onDismiss: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  popoverKind: 'scope' | 'clients';
  ariaLabel: string;
  widthClass: string;
  children: ReactNode;
}

/** Portaled clamped floating shell shared by MCP detail scope and visibility triggers */
export function McpAnchoredPopover({
  open,
  onDismiss,
  anchorRef,
  popoverKind,
  ariaLabel,
  widthClass,
  children,
}: McpAnchoredPopoverProps) {
  const reduce = useReducedMotion();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [coords, setCoords] = useState<ClampedPopoverCoords | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !panelRef.current) return;
    const referenceEl = anchorRef.current;
    const floatingEl = panelRef.current;
    let cancelled = false;
    const update = () => {
      void computeClampedMcpPopoverCoords(referenceEl, floatingEl, 'bottom-start').then((next) => {
        if (!cancelled) setCoords(next);
      });
    };
    update();
    const cleanup = autoUpdate(referenceEl, floatingEl, update);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [anchorRef, open]);

  const ignoreAnchor = useCallback(
    (target: Element) => Boolean(anchorRef.current?.contains(target)),
    [anchorRef],
  );
  useDismiss(open, onDismiss, panelRef, { ignore: ignoreAnchor });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence
      onExitComplete={() => {
        if (!openRef.current) setCoords(null);
      }}
    >
      {open ? (
        <motion.div
          key={`mcp-anchored-${popoverKind}`}
          ref={panelRef}
          role="dialog"
          data-mcp-compact-popover={popoverKind}
          aria-label={ariaLabel}
          {...getPopoverMotionProps(reduce, Boolean(coords))}
          style={{
            position: 'fixed',
            left: coords ? `${coords.x}px` : 0,
            top: coords ? `${coords.y}px` : 0,
            visibility: coords ? 'visible' : 'hidden',
            transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
          }}
          className={cn('zv-popover-shell p-1.5', widthClass)}
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

export interface McpCompactScopePopoverProps {
  savedScope: ProjectScope;
  projects: readonly CompactProjectOption[];
  saving: boolean;
  onApplyScope: (nextScope: ProjectScope) => Promise<void>;
}

/** Compact ~224px vertical menu for MCP project scope with instant global/unbound switch and inline project checklist */
export function McpCompactScopePopover({
  savedScope,
  projects,
  saving,
  onApplyScope,
}: McpCompactScopePopoverProps) {
  const { locale, t } = useI18n();
  const reduce = useReducedMotion();
  const text = useMcpV3Text(locale);
  const normalizedSaved = normalizeScope(savedScope);
  const savedScopeKey = `${normalizedSaved.mode}:${normalizedSaved.projects.join('\u0000')}`;

  const [selectedExpanded, setSelectedExpanded] = useState(normalizedSaved.mode === 'selected');
  const [draftProjects, setDraftProjects] = useState<string[]>(normalizedSaved.projects);
  const [searchQuery, setSearchQuery] = useState('');

  // Reset draft only when saved scope semantics actually change (SSE-safe)
  useEffect(() => {
    const colonIdx = savedScopeKey.indexOf(':');
    const mode = savedScopeKey.slice(0, colonIdx) as ProjectScope['mode'];
    const rest = savedScopeKey.slice(colonIdx + 1);
    const items = mode === 'selected' && rest ? rest.split('\u0000') : [];
    setSelectedExpanded(mode === 'selected');
    setDraftProjects(items);
    setSearchQuery('');
  }, [savedScopeKey]);

  const options = useMemo(
    () => normalizeProjectItems(projects, draftProjects),
    [projects, draftProjects],
  );
  const showSearch = options.length > 4;
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredOptions = useMemo(() => {
    if (!trimmedQuery) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(trimmedQuery) ||
        opt.id.toLowerCase().includes(trimmedQuery),
    );
  }, [options, trimmedQuery]);

  const draftSelectedScope = useMemo<ProjectScope>(
    () => normalizeScope({ mode: 'selected', projects: draftProjects }),
    [draftProjects],
  );
  const canApplySelected =
    !saving &&
    draftSelectedScope.projects.length > 0 &&
    !scopesEqual(normalizedSaved, draftSelectedScope);

  const toggleProject = (projectId: string) => {
    setDraftProjects((prev) =>
      prev.includes(projectId) ? prev.filter((item) => item !== projectId) : [...prev, projectId],
    );
  };

  return (
    <div data-mcp-compact-scope-menu="true" className="space-y-0.5 text-[12px]">
      <button
        type="button"
        disabled={saving}
        data-mcp-scope-option="all"
        aria-current={normalizedSaved.mode === 'all' ? 'true' : undefined}
        onClick={() => void onApplyScope({ mode: 'all', projects: [] })}
        className={cn(
          SCOPE_MENU_BTN_CLS,
          normalizedSaved.mode === 'all' ? 'font-medium text-foreground' : 'text-ink-2',
        )}
      >
        <span className="truncate">{text.popover.globalScope}</span>
        {normalizedSaved.mode === 'all' ? (
          <Check weight="bold" aria-hidden="true" className="size-3 shrink-0 text-emerald-500" />
        ) : null}
      </button>

      <button
        type="button"
        disabled={saving}
        data-mcp-scope-option="unassigned"
        aria-current={normalizedSaved.mode === 'unassigned' ? 'true' : undefined}
        onClick={() => void onApplyScope({ mode: 'unassigned', projects: [] })}
        className={cn(
          SCOPE_MENU_BTN_CLS,
          normalizedSaved.mode === 'unassigned' ? 'font-medium text-foreground' : 'text-ink-2',
        )}
      >
        <span className="truncate">{text.popover.unassignedScope}</span>
        {normalizedSaved.mode === 'unassigned' ? (
          <Check weight="bold" aria-hidden="true" className="size-3 shrink-0 text-emerald-500" />
        ) : null}
      </button>

      <button
        type="button"
        disabled={saving}
        data-mcp-scope-option="selected"
        aria-expanded={selectedExpanded}
        onClick={() => setSelectedExpanded((prev) => !prev)}
        className={cn(
          SCOPE_MENU_BTN_CLS,
          normalizedSaved.mode === 'selected' || selectedExpanded
            ? 'font-medium text-foreground'
            : 'text-ink-2',
        )}
      >
        <span className="truncate">{text.popover.selectedProjects}</span>
        <span className="inline-flex shrink-0 items-center gap-1">
          {normalizedSaved.mode === 'selected' ? (
            <Check weight="bold" aria-hidden="true" className="size-3 text-emerald-500" />
          ) : null}
          <CaretDown
            weight="bold"
            aria-hidden="true"
            className={cn(
              'size-2.5 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
              selectedExpanded && 'rotate-180 text-foreground',
            )}
          />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {selectedExpanded ? (
          <motion.div
            key="mcp-scope-checklist-panel"
            data-mcp-scope-checklist-panel="true"
            initial={reduce ? false : { height: 0, opacity: 0 }}
            animate={{
              height: 'auto',
              opacity: 1,
              transition: reduce ? { duration: 0 } : DISCLOSURE_ENTER,
            }}
            exit={{
              height: 0,
              opacity: 0,
              transition: reduce ? { duration: 0 } : DISCLOSURE_EXIT,
            }}
            className="mt-1 space-y-1.5 overflow-hidden border-t border-border pt-1.5"
          >
            {showSearch ? (
              <div className="relative">
                <MagnifyingGlass
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-ink-3"
                />
                <input
                  type="text"
                  value={searchQuery}
                  data-mcp-scope-search="true"
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('upstreams.projectScope.searchPlaceholder')}
                  aria-label={t('upstreams.projectScope.searchPlaceholder')}
                  className="h-6.5 w-full rounded-[6px] border border-border bg-card pr-2 pl-6.5 text-[11.5px] text-foreground placeholder:text-ink-3 focus:border-border-strong focus:outline-none"
                />
              </div>
            ) : null}

            {options.length === 0 ? (
              <div className="px-2 py-2 text-center text-[11px] text-ink-3">
                {t('upstreams.projectScope.noProjectsHint')}
              </div>
            ) : filteredOptions.length === 0 ? (
              <div className="px-2 py-2 text-center text-[11px] text-ink-3">
                {t('upstreams.projectScope.noMatchingProjects')}
              </div>
            ) : (
              <div
                role="group"
                aria-label={text.popover.selectedProjects}
                data-mcp-scope-checklist="true"
                className="max-h-[164px] space-y-0.5 overflow-y-auto"
              >
                {filteredOptions.map((opt) => {
                  const checked = draftProjects.includes(opt.id);
                  const dotColor = resolveProjectColorHex(opt.color);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      disabled={saving}
                      data-project-scope-id={opt.id}
                      data-mcp-scope-project={opt.id}
                      onClick={() => toggleProject(opt.id)}
                      className={cn(
                        'flex h-7 w-full cursor-pointer items-center gap-2 rounded-[6px] px-1.5 text-left transition-colors hover:bg-surface-hover',
                        checked && 'bg-card-subtle/75',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'grid size-3.5 shrink-0 place-items-center rounded-[3.5px] border transition-colors',
                          checked
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border-strong bg-card',
                        )}
                      >
                        {checked ? <Check weight="bold" className="size-2.5" /> : null}
                      </span>
                      <span
                        aria-hidden="true"
                        data-project-color-dot={opt.id}
                        className="size-[6px] shrink-0 rounded-full"
                        style={{ backgroundColor: dotColor }}
                      />
                      <span className="min-w-0 flex-1 truncate text-[12px] text-foreground">
                        {opt.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-end pt-0.5">
              <Button
                type="button"
                size="xs"
                disabled={!canApplySelected}
                data-mcp-scope-apply="true"
                onClick={() => void onApplyScope(draftSelectedScope)}
                className="h-6 rounded-[6px] px-2.5 text-[11.5px]"
              >
                {saving ? text.actions.saving : text.actions.apply}
              </Button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

export interface McpCompactClientsPopoverProps {
  savedMode: 'all' | 'only';
  savedItems: readonly string[];
  registeredTokens: TokensResponse['entryTokens'];
  saving: boolean;
  onApplyClients: (nextAgents: { only: string[] }) => Promise<void>;
}

/** Compact ~228px vertical menu for MCP client visibility with instant all-clients switch and pure 5-column icon grid */
export function McpCompactClientsPopover({
  savedMode,
  savedItems,
  registeredTokens,
  saving,
  onApplyClients,
}: McpCompactClientsPopoverProps) {
  const { locale, t, plural } = useI18n();
  const reduce = useReducedMotion();
  const text = useMcpV3Text(locale);
  const normalizedSavedItems = normalizeVisibilityClientList([...savedItems]);
  const savedKey = `${savedMode}:${normalizedSavedItems.join('\u0000')}`;

  const [selectedExpanded, setSelectedExpanded] = useState(savedMode === 'only');
  const [draftItems, setDraftItems] = useState<string[]>(normalizedSavedItems);

  // Reset draft only when saved visibility semantics actually change (SSE-safe)
  useEffect(() => {
    const colonIdx = savedKey.indexOf(':');
    const mode = savedKey.slice(0, colonIdx) as 'all' | 'only';
    const rest = savedKey.slice(colonIdx + 1);
    setSelectedExpanded(mode === 'only');
    setDraftItems(mode === 'only' && rest ? rest.split('\u0000') : []);
  }, [savedKey]);

  const options = useMemo(
    () => buildCompactClientOptions(registeredTokens, draftItems),
    [registeredTokens, draftItems],
  );

  const canApplyOnly =
    !saving &&
    draftItems.length > 0 &&
    !visibilityEqual(
      { mode: savedMode, items: normalizedSavedItems },
      { mode: 'only', items: draftItems },
    );

  const selectedCountLabel = plural(draftItems.length, {
    one: t('upstreams.visibility.selectedCountOne', { count: draftItems.length }),
    other: t('upstreams.visibility.selectedCountOther', { count: draftItems.length }),
  });

  const toggleClient = (clientId: string) => {
    const clean = normalizeVisibilityClientId(clientId);
    if (!clean) return;
    setDraftItems((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [...prev, clean],
    );
  };

  return (
    <div data-mcp-compact-clients-menu="true" className="space-y-0.5 text-[12.5px]">
      <button
        type="button"
        disabled={saving}
        data-mcp-clients-option="all"
        aria-current={savedMode === 'all' ? 'true' : undefined}
        onClick={() => {
          if (saving) return;
          setSelectedExpanded(false);
          void onApplyClients({ only: [] });
        }}
        className={cn(
          CLIENTS_MENU_BTN_CLS,
          savedMode === 'all' ? 'font-medium text-foreground' : 'text-ink-2',
        )}
      >
        <span className="truncate">{t('terms.allClients')}</span>
        {savedMode === 'all' ? (
          <Check weight="bold" aria-hidden="true" className="size-3.5 shrink-0 text-emerald-500" />
        ) : null}
      </button>

      <button
        type="button"
        disabled={saving}
        data-mcp-clients-option="only"
        aria-expanded={selectedExpanded}
        aria-current={savedMode === 'only' ? 'true' : undefined}
        onClick={() => setSelectedExpanded((prev) => !prev)}
        className={cn(
          CLIENTS_MENU_BTN_CLS,
          savedMode === 'only' || selectedExpanded ? 'font-medium text-foreground' : 'text-ink-2',
        )}
      >
        <span className="truncate">{t('terms.selectedClients')}</span>
        <span className="inline-flex shrink-0 items-center gap-1">
          {savedMode === 'only' ? (
            <Check weight="bold" aria-hidden="true" className="size-3.5 text-emerald-500" />
          ) : null}
          <CaretDown
            weight="bold"
            aria-hidden="true"
            className={cn(
              'size-2.5 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
              selectedExpanded && 'rotate-180 text-foreground',
            )}
          />
        </span>
      </button>
      <AnimatePresence initial={false}>
        {selectedExpanded ? (
          <motion.div
            key="mcp-clients-panel"
            data-mcp-clients-panel="true"
            initial={reduce ? false : { height: 0, opacity: 0 }}
            animate={{
              height: 'auto',
              opacity: 1,
              transition: reduce ? { duration: 0 } : DISCLOSURE_ENTER,
            }}
            exit={{
              height: 0,
              opacity: 0,
              transition: reduce ? { duration: 0 } : DISCLOSURE_EXIT,
            }}
            className="mt-1 overflow-hidden border-t border-border/60"
          >
            {options.length === 0 ? (
              <div className="px-2 py-3 text-center text-[11px] text-ink-3">
                {t('upstreams.visibility.noTokensHint')}
              </div>
            ) : (
              <div
                role="group"
                aria-label={t('terms.selectedClients')}
                data-mcp-clients-grid="true"
                className={cn(
                  'grid grid-cols-5 gap-1.5 px-1.5 pt-2 pb-1',
                  options.length > 15 && 'max-h-[168px] overflow-y-auto',
                )}
              >
                {options.map((opt) => {
                  const checked = draftItems.includes(opt.id);
                  const iconId = resolveClientIconId(opt.clientKind, opt.label);
                  const tipText = opt.isRegistered
                    ? opt.label
                    : t('upstreams.visibility.unregisteredSuffix', { label: opt.label });
                  return (
                    <Tooltip key={opt.id} content={tipText} side="top" sideOffset={6} delay={0}>
                      <button
                        type="button"
                        aria-label={opt.label}
                        aria-pressed={checked}
                        disabled={saving}
                        data-client-id={opt.id}
                        data-mcp-client-option={opt.id}
                        data-selected={checked ? 'true' : 'false'}
                        onClick={() => toggleClient(opt.id)}
                        className={cn(
                          'relative inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[7px] transition-[opacity,filter,background-color,border-color,transform] select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45',
                          checked
                            ? 'opacity-100 grayscale-0 border border-border-strong bg-white dark:bg-secondary/80'
                            : 'opacity-35 grayscale-[0.85] border border-transparent hover:opacity-80 hover:grayscale-[0.2] hover:bg-black/[0.05] dark:hover:bg-white/[0.06]',
                        )}
                      >
                        {iconId ? (
                          <ClientIcon id={iconId} className="size-[18px] shrink-0" />
                        ) : (
                          <span
                            data-client-monogram="true"
                            className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[4px] bg-secondary text-[10px] font-semibold text-ink-2"
                          >
                            {buildNodeMonogram(opt.label)}
                          </span>
                        )}
                        {checked ? (
                          <span
                            aria-hidden="true"
                            data-mcp-client-active-dot="true"
                            className="pointer-events-none absolute right-[3px] bottom-[3px] h-[5px] w-[5px] rounded-full bg-[#19c5b1]"
                          />
                        ) : null}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}

            <div
              data-mcp-clients-footer="true"
              className="mt-1 flex items-center justify-between border-t border-border/60 px-1.5 pt-1.5"
            >
              <span
                data-mcp-clients-count={draftItems.length}
                className="text-[11px] tabular-nums text-ink-3"
              >
                {selectedCountLabel}
              </span>
              <Button
                type="button"
                size="xs"
                disabled={!canApplyOnly}
                data-mcp-clients-apply="true"
                onClick={() =>
                  void onApplyClients({ only: normalizeVisibilityClientList(draftItems) })
                }
                className="h-6 rounded-[6px] px-2.5 text-[11.5px]"
              >
                {saving ? text.actions.saving : text.actions.apply}
              </Button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
