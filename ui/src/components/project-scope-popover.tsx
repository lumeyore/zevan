import { CaretDown, Check, MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  McpAnchoredPopover,
  McpCompactScopePopover,
  normalizeProjectItems,
  normalizeScope,
  scopesEqual,
} from '@/components/mcp-compact-popovers';
import { FieldError, Input } from '@/components/ui/input';
import { RadioDotGroup } from '@/components/upstream-sheet-fields';
import type { ProjectScope, ProjectScopeMode, ResolvedLanguage } from '@/lib/api';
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
export const normalizeProjectScope = normalizeScope;

/** Check whether two ProjectScope states are semantically equivalent */
export const areProjectScopesEqual = scopesEqual;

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
export const normalizeProjectScopeOptions = normalizeProjectItems;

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

/** Shared three-way project scope radio group and vertical multi-select project list */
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

  return (
    <div className={cn('min-w-0', compact ? 'space-y-2' : 'space-y-2.5')}>
      <RadioDotGroup
        ariaLabel={t('upstreams.projectScope.label')}
        value={mode}
        options={modeOptions}
        compact={compact}
        onChange={onModeChange}
      />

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

/** Render compact clickable project scope popover in service detail header */
export function ProjectScopePopover({
  upstreamKey,
  projectScope,
  projects,
  onSave,
}: ProjectScopePopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [openSession, setOpenSession] = useState(0);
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

  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // Close popover when switching selected upstream
  useEffect(() => {
    void upstreamKey;
    setOpen(false);
    setSaving(false);
  }, [upstreamKey]);

  const projectMap = useMemo(() => {
    const map = new Map<string, NormalizedProjectOption>();
    for (const opt of normalizeProjectScopeOptions(projects, savedState.projects)) {
      map.set(opt.id, opt);
    }
    return map;
  }, [projects, savedState.projects]);

  const handleApplyScope = async (nextScope: ProjectScope) => {
    if (saving) return;
    const normalized = normalizeProjectScope(nextScope);
    if (areProjectScopesEqual(savedState, normalized)) {
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      if (await onSave(normalized)) {
        setOpen(false);
      }
    } finally {
      setSaving(false);
    }
  };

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

  const visibleSelectedProjects =
    savedState.mode === 'selected' ? savedState.projects.slice(0, 2) : [];
  const overflowProjects =
    savedState.mode === 'selected'
      ? Math.max(0, savedState.projects.length - visibleSelectedProjects.length)
      : 0;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={saving}
        aria-label={t('upstreams.projectScope.label')}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-mcp-detail-scope-trigger="true"
        data-scope-mode={savedState.mode}
        title={triggerTooltip}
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
        {savedState.mode === 'all' ? (
          <span className="truncate">{t('common.global')}</span>
        ) : savedState.mode === 'unassigned' ? (
          <span className="truncate text-ink-2">{t('common.unbound')}</span>
        ) : visibleSelectedProjects.length > 0 ? (
          <span className="flex min-w-0 items-center gap-1.5">
            {visibleSelectedProjects.map((pid) => {
              const opt = projectMap.get(pid);
              return (
                <span key={pid} className="inline-flex min-w-0 items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="size-[6px] shrink-0 rounded-full"
                    style={{ backgroundColor: resolveProjectColorHex(opt?.color) }}
                  />
                  <span className="max-w-[7rem] truncate">{opt?.label ?? pid}</span>
                </span>
              );
            })}
            {overflowProjects > 0 ? (
              <span className="shrink-0 text-[11.5px] tabular-nums text-ink-3">
                +{overflowProjects}
              </span>
            ) : null}
          </span>
        ) : (
          <span className="truncate">{t('upstreams.projectScope.selectedProjects')}</span>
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
        popoverKind="scope"
        ariaLabel={t('upstreams.projectScope.label')}
        widthClass="w-[224px]"
      >
        <McpCompactScopePopover
          key={openSession}
          savedScope={savedState}
          projects={projects}
          saving={saving}
          onApplyScope={handleApplyScope}
        />
      </McpAnchoredPopover>
    </>
  );
}
