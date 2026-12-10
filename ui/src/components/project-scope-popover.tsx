import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { CaretDown, Check, MagnifyingGlass } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import {
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import { SHEET_FOCUS_RING } from '@/components/upstream-sheet-fields';
import type { ProjectScope, ProjectScopeMode, ResolvedLanguage } from '@/lib/api';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { translateForLocale } from '@/lib/locale-store';
import { resolveProjectColorHex } from '@/lib/palette';
import { cn } from '@/lib/utils';

export interface ProjectScopeOption {
  // Registered project ID
  id: string;
  // Optional project display name
  name?: string;
  // Optional project accent color hex
  color?: string | null;
}

export interface NormalizedProjectOption {
  // Canonical project ID
  id: string;
  // Resolved display label
  label: string;
  // Optional project accent color hex
  color?: string | null;
}

/** Normalize a ProjectScope payload so non-selected modes carry empty project lists */
export function normalizeProjectScope(scope?: ProjectScope | null): ProjectScope {
  if (!scope) {
    return { mode: 'all', projects: [] };
  }
  if (scope.mode === 'unassigned') {
    return { mode: 'unassigned', projects: [] };
  }
  if (scope.mode === 'selected') {
    const deduped: string[] = [];
    for (const raw of scope.projects || []) {
      const clean = raw.trim();
      if (clean && !deduped.includes(clean)) {
        deduped.push(clean);
      }
    }
    return { mode: 'selected', projects: deduped };
  }
  return { mode: 'all', projects: [] };
}

/** Check whether two ProjectScope states are semantically equivalent */
export function areProjectScopesEqual(a: ProjectScope, b: ProjectScope): boolean {
  const normA = normalizeProjectScope(a);
  const normB = normalizeProjectScope(b);
  if (normA.mode !== normB.mode) return false;
  if (normA.mode !== 'selected') return true;
  const listA = [...normA.projects].sort();
  const listB = [...normB.projects].sort();
  if (listA.length !== listB.length) return false;
  return listA.every((item, idx) => item === listB[idx]);
}

/** Validate that selected mode chooses at least one project */
export function validateProjectScope(
  scope: ProjectScope,
  locale?: ResolvedLanguage,
): string | null {
  const norm = normalizeProjectScope(scope);
  if (norm.mode === 'selected' && norm.projects.length === 0) {
    return translateForLocale('upstreams.projectScope.selectAtLeastOne', undefined, locale);
  }
  return null;
}

/** Merge project options with any already-selected project IDs into a stable option list */
export function normalizeProjectScopeOptions(
  projects: ReadonlyArray<string | ProjectScopeOption>,
  selectedIds: readonly string[] = [],
): NormalizedProjectOption[] {
  const seen = new Set<string>();
  const out: NormalizedProjectOption[] = [];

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

export interface ProjectScopeEditorProps {
  // Active project scope mode
  mode: ProjectScopeMode;
  // Selected project IDs when mode is 'selected'
  selectedProjects: readonly string[];
  // Available projects to choose from
  projects: ReadonlyArray<string | ProjectScopeOption>;
  // Compact vertical spacing for popovers
  compact?: boolean;
  // Optional inline validation message
  error?: string | null;
  // Mode change handler
  onModeChange: (nextMode: ProjectScopeMode) => void;
  // Single project checkbox toggle handler
  onToggleProject: (projectId: string) => void;
}

/** Shared three-way project scope segmented control and vertical multi-select project list */
export function ProjectScopeEditor({
  mode,
  selectedProjects,
  projects,
  compact = false,
  error,
  onModeChange,
  onToggleProject,
}: ProjectScopeEditorProps) {
  const { t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const options = useMemo(
    () => normalizeProjectScopeOptions(projects, selectedProjects),
    [projects, selectedProjects],
  );
  const showSearch = options.length > 4;

  // Reset search filter when leaving selected mode or when the list becomes short
  useEffect(() => {
    if (mode !== 'selected' || !showSearch) {
      setSearchQuery('');
    }
  }, [mode, showSearch]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredOptions = useMemo(() => {
    if (!normalizedQuery) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(normalizedQuery) ||
        opt.id.toLowerCase().includes(normalizedQuery),
    );
  }, [options, normalizedQuery]);

  const modeOptions: ReadonlyArray<{ value: ProjectScopeMode; label: string }> = [
    { value: 'unassigned', label: t('common.unbound') },
    { value: 'all', label: t('common.global') },
    { value: 'selected', label: t('upstreams.projectScope.selectedProjects') },
  ];

  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const ariaLabel = t('upstreams.projectScope.label');

  const handleRadioKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
      nextIndex = (index + 1) % modeOptions.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
      nextIndex = (index - 1 + modeOptions.length) % modeOptions.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = modeOptions.length - 1;
    if (nextIndex === -1) return;
    event.preventDefault();
    onModeChange(modeOptions[nextIndex].value);
    radioRefs.current[nextIndex]?.focus();
  };

  return (
    <div className={cn('min-w-0', compact ? 'space-y-2' : 'space-y-2.5')}>
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className="grid grid-cols-3 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
      >
        {modeOptions.map((opt, index) => {
          const active = mode === opt.value;
          return (
            <button
              key={opt.value}
              ref={(el) => {
                radioRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              title={opt.label}
              data-project-scope-mode={opt.value}
              onClick={() => onModeChange(opt.value)}
              onKeyDown={(e) => handleRadioKeyDown(e, index)}
              className={cn(
                'flex h-7 min-w-0 items-center justify-center rounded-[6px] px-2 text-center whitespace-nowrap text-[0.75rem] leading-normal transition-colors cursor-pointer select-none',
                SHEET_FOCUS_RING,
                active
                  ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                  : 'font-medium text-ink-2 hover:text-foreground',
              )}
            >
              <span className="truncate">{opt.label}</span>
            </button>
          );
        })}
      </div>

      {mode === 'selected' && (
        <div className="space-y-2">
          {options.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-border bg-card-subtle/40 px-3 py-3 text-center text-[0.75rem] text-ink-3">
              {t('upstreams.projectScope.noProjectsHint')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {showSearch && (
                <div className="relative">
                  <MagnifyingGlass
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
                  />
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('upstreams.projectScope.searchPlaceholder')}
                    aria-label={t('upstreams.projectScope.searchPlaceholder')}
                    data-testid="project-scope-search"
                    className="h-7 rounded-[6px] pl-8 text-[0.75rem]"
                  />
                </div>
              )}

              {filteredOptions.length === 0 ? (
                <div
                  data-testid="project-scope-search-empty"
                  className="rounded-[8px] border border-dashed border-border bg-card-subtle/40 px-3 py-4 text-center text-[0.75rem] text-ink-3"
                >
                  {t('upstreams.projectScope.noMatchingProjects')}
                </div>
              ) : (
                <div
                  role="group"
                  aria-label={t('upstreams.projectScope.selectedProjects')}
                  data-testid="project-scope-list"
                  className="max-h-[210px] divide-y divide-border/60 overflow-y-auto rounded-[8px] border border-border bg-card"
                >
                  {filteredOptions.map((opt) => {
                    const checked = selectedProjects.includes(opt.id);
                    const showId = opt.label !== opt.id;
                    const dotColor = resolveProjectColorHex(opt.color);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        data-project-scope-id={opt.id}
                        onClick={() => onToggleProject(opt.id)}
                        className={cn(
                          'flex w-full items-center gap-2.5 px-2.5 text-left transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45',
                          compact ? 'py-2' : 'py-2.5',
                          checked
                            ? 'bg-card-subtle/60 hover:bg-surface-hover/70'
                            : 'hover:bg-surface-hover/70',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors',
                            checked
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border-strong bg-card',
                          )}
                        >
                          {checked && <Check weight="bold" className="size-2.5" />}
                        </span>
                        <span
                          aria-hidden="true"
                          data-project-color-dot={opt.id}
                          className="size-[7px] shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                        <span className="flex min-w-0 flex-1 items-baseline gap-2">
                          <span className="truncate text-[0.78125rem] font-medium text-foreground">
                            {opt.label}
                          </span>
                          {showId && (
                            <span className="max-w-[45%] shrink-0 truncate font-mono text-[0.6875rem] text-ink-3">
                              {opt.id}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <FieldError message={error} />
        </div>
      )}
    </div>
  );
}

export interface ProjectScopePopoverProps {
  // Unique upstream key for resetting draft on service switch
  upstreamKey: string;
  // Saved project scope assignment
  projectScope: ProjectScope;
  // Available projects with display names and route colors
  projects: ReadonlyArray<ProjectScopeOption>;
  // Persist updated project scope; returns true on success so the popover closes
  onSave: (nextScope: ProjectScope) => Promise<boolean>;
}

/** Render clickable project scope popover in service detail header symmetric with UpstreamVisibilityPopover */
export function ProjectScopePopover({
  upstreamKey,
  projectScope,
  projects,
  onSave,
}: ProjectScopePopoverProps) {
  const { t, plural, locale } = useI18n();
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const savedScopeKey = `${projectScope.mode}:${normalizeProjectScope(projectScope).projects.join('\u0000')}`;
  const savedState = useMemo<ProjectScope>(() => {
    const colonIdx = savedScopeKey.indexOf(':');
    const mode = savedScopeKey.slice(0, colonIdx) as ProjectScopeMode;
    const rest = savedScopeKey.slice(colonIdx + 1);
    return {
      mode,
      projects: mode === 'selected' && rest ? rest.split('\u0000') : [],
    };
  }, [savedScopeKey]);

  const savedStateRef = useRef(savedState);
  savedStateRef.current = savedState;

  const [draftMode, setDraftMode] = useState<ProjectScopeMode>(savedState.mode);
  const [draftProjects, setDraftProjects] = useState<string[]>(savedState.projects);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ x: number; y: number; placement: string } | null>(null);

  // Close popover and reset draft when switching selected upstream
  useEffect(() => {
    void upstreamKey;
    setOpen(false);
    setSaving(false);
    setDraftMode(savedStateRef.current.mode);
    setDraftProjects(savedStateRef.current.projects);
  }, [upstreamKey]);

  // Reset draft from saved state on popover open edge
  useEffect(() => {
    if (!open) return;
    setDraftMode(savedStateRef.current.mode);
    setDraftProjects(savedStateRef.current.projects);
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

  // Coordinate outside clicks and Escape with nested overlays via shared layer stack
  const ignoreTrigger = useCallback(
    (target: Element) => Boolean(triggerRef.current?.contains(target)),
    [],
  );
  useDismiss(
    open,
    () => {
      if (!saving) setOpen(false);
    },
    panelRef,
    { ignore: ignoreTrigger },
  );

  const projectMap = useMemo(() => {
    const map = new Map<string, NormalizedProjectOption>();
    for (const opt of normalizeProjectScopeOptions(projects, savedState.projects)) {
      map.set(opt.id, opt);
    }
    return map;
  }, [projects, savedState.projects]);

  const draftScope = useMemo<ProjectScope>(
    () =>
      draftMode === 'selected'
        ? { mode: 'selected', projects: draftProjects }
        : { mode: draftMode, projects: [] },
    [draftMode, draftProjects],
  );
  const isDirty = useMemo(
    () => !areProjectScopesEqual(savedState, draftScope),
    [savedState, draftScope],
  );
  const validationError = useMemo(() => {
    void locale;
    return validateProjectScope(draftScope, locale);
  }, [draftScope, locale]);

  const handleToggleProject = (projectId: string) => {
    const clean = projectId.trim();
    if (!clean) return;
    setDraftProjects((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [...prev, clean],
    );
  };

  const handleSave = async () => {
    if (saving || !isDirty || validationError) return;
    setSaving(true);
    try {
      if (await onSave(normalizeProjectScope(draftScope))) {
        setOpen(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const visibleProjects = savedState.mode === 'selected' ? savedState.projects.slice(0, 2) : [];
  const overflowCount =
    savedState.mode === 'selected' ? Math.max(0, savedState.projects.length - 2) : 0;

  const triggerTooltip = useMemo(() => {
    if (savedState.mode === 'all') {
      return t('upstreams.projectScope.globalHint');
    }
    if (savedState.mode === 'unassigned') {
      return t('upstreams.projectScope.unboundHint');
    }
    const labels = savedState.projects.map((pid) => projectMap.get(pid)?.label ?? pid);
    return `${t('upstreams.projectScope.selectedProjects')}: ${labels.join(t('upstreams.visibility.listSeparator'))}`;
  }, [savedState, projectMap, t]);

  const triggerToneClass =
    savedState.mode === 'unassigned'
      ? 'border-dashed border-border-strong bg-transparent text-ink-3 hover:border-border-strong hover:bg-surface-hover/65 hover:text-ink-2'
      : savedState.mode === 'selected'
        ? 'border-border-strong/85 bg-card text-foreground hover:border-border-strong hover:bg-surface-hover/85 dark:border-border-strong/80 dark:bg-card dark:hover:bg-surface-hover'
        : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-surface-hover/80 hover:text-foreground';

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      aria-label={`${t('upstreams.projectScope.label')}: ${triggerTooltip}`}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-project-scope-trigger={savedState.mode}
      onClick={() => {
        if (saving) return;
        setOpen((prev) => !prev);
      }}
      className={cn(
        'inline-flex h-6 shrink-0 items-center rounded-[6px] border text-[0.6875rem] font-medium transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45',
        savedState.mode === 'selected' ? 'gap-1.5 px-2' : 'gap-1 px-2',
        triggerToneClass,
        open && 'border-border-strong bg-surface-hover/85 ring-1 ring-border-strong/45',
      )}
    >
      {savedState.mode === 'all' ? (
        <span>{t('common.global')}</span>
      ) : savedState.mode === 'unassigned' ? (
        <span>{t('common.unbound')}</span>
      ) : (
        <span className="inline-flex items-center gap-1.5">
          {visibleProjects.map((pid) => {
            const meta = projectMap.get(pid);
            const dotColor = resolveProjectColorHex(meta?.color);
            return (
              <span key={pid} className="inline-flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: dotColor }}
                />
                <span className="max-w-[6.5rem] truncate">{meta?.label ?? pid}</span>
              </span>
            );
          })}
          {overflowCount > 0 && (
            <span className="shrink-0 text-[0.65625rem] tabular-nums text-ink-3">
              +{overflowCount}
            </span>
          )}
        </span>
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
        <Tooltip content={triggerTooltip} side="top" sideOffset={6}>
          {triggerButton}
        </Tooltip>
      )}

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence onExitComplete={() => setCoords(null)}>
            {open && (
              <motion.div
                key="project-scope-popover"
                ref={panelRef}
                role="dialog"
                aria-label={t('upstreams.projectScope.label')}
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
                {/* Popover header title, tooltip, and selected count */}
                <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
                  <div className="inline-flex min-w-0 items-center gap-1.5">
                    <span className="text-[0.78125rem] font-semibold text-foreground">
                      {t('upstreams.projectScope.label')}
                    </span>
                    <InfoTooltip
                      content={t('upstreams.projectScope.tooltip')}
                      ariaLabel={t('upstreams.projectScope.label')}
                      side="top"
                    />
                  </div>
                  {draftMode === 'selected' && (
                    <span
                      data-testid="project-scope-popover-count"
                      className="shrink-0 rounded-[6px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2"
                    >
                      {plural(draftProjects.length, {
                        one: t('upstreams.projectScope.selectedCountOne'),
                        other: t('upstreams.projectScope.selectedCountOther'),
                      })}
                    </span>
                  )}
                </div>

                {/* Shared 3-way project scope editor */}
                <div className="px-3.5 py-3">
                  <ProjectScopeEditor
                    mode={draftMode}
                    selectedProjects={draftProjects}
                    projects={projects}
                    compact
                    onModeChange={setDraftMode}
                    onToggleProject={handleToggleProject}
                  />
                </div>

                {/* Footer hint and action bar symmetric with UpstreamVisibilityPopover */}
                <div className="flex items-center justify-between gap-2 border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
                  <div className="min-w-0 text-[0.6875rem]">
                    {validationError ? (
                      <span className="text-destructive">{validationError}</span>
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
