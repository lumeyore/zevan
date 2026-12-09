import { MagnifyingGlass, X } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { UpstreamIcon } from '@/components/upstream-icon';
import {
  type ProjectSummary,
  type UpdateProjectServicesResponse,
  type UpstreamSummary,
  updateProjectServices,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface ProjectServicesPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  allUpstreams: UpstreamSummary[];
  allProjects: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  currentlyBoundNames: ReadonlySet<string>;
  globalServiceCount?: number;
  globalRevision?: string;
  onSaved: (res: UpdateProjectServicesResponse) => void;
}

/** Multi-select dialog for associating existing non-global MCP services with a project */
export function ProjectServicesPickerDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  allUpstreams,
  allProjects,
  currentlyBoundNames,
  globalServiceCount,
  globalRevision,
  onSaved,
}: ProjectServicesPickerDialogProps) {
  const { t, plural } = useI18n();
  const [search, setSearch] = useState('');
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  const currentlyBoundNamesRef = useRef(currentlyBoundNames);
  currentlyBoundNamesRef.current = currentlyBoundNames;

  // Reset search and draft selection only on open edge or project switch so background refreshes keep edits
  useEffect(() => {
    void projectId;
    if (!open) return;
    setSearch('');
    setSelectedNames(new Set(currentlyBoundNamesRef.current));
    setSaving(false);
  }, [open, projectId]);

  const projectMetaMap = useMemo(() => {
    const map = new Map<string, Pick<ProjectSummary, 'id' | 'name' | 'color'>>();
    for (const proj of allProjects) {
      map.set(proj.id, proj);
    }
    return map;
  }, [allProjects]);

  const nonGlobalUpstreams = useMemo(
    () => allUpstreams.filter((u) => u.projectScope.mode !== 'all'),
    [allUpstreams],
  );

  const effectiveGlobalCount = useMemo(
    () => globalServiceCount ?? allUpstreams.filter((u) => u.projectScope.mode === 'all').length,
    [globalServiceCount, allUpstreams],
  );

  const trimmedSearch = search.trim();
  const candidates = useMemo(() => {
    const q = trimmedSearch.toLowerCase();
    if (!q) return nonGlobalUpstreams;
    return nonGlobalUpstreams.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        (u.title?.toLowerCase().includes(q) ?? false) ||
        (u.description?.toLowerCase().includes(q) ?? false),
    );
  }, [nonGlobalUpstreams, trimmedSearch]);

  const isDirty = useMemo(() => {
    if (selectedNames.size !== currentlyBoundNames.size) return true;
    for (const name of selectedNames) {
      if (!currentlyBoundNames.has(name)) return true;
    }
    return false;
  }, [selectedNames, currentlyBoundNames]);

  const toggleName = (name: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await updateProjectServices(projectId, {
        serviceNames: Array.from(selectedNames),
        revision: globalRevision || null,
      });
      appToast.toolMutationSuccess(t('projects.pickerDialog.savedToast', { project: projectName }));
      onOpenChange(false);
      onSaved(res);
    } catch (err: unknown) {
      appToast.error(t('projects.detail.saveFailed'), getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-w-[28rem]">
        <DialogHeader>
          <DialogTitle>{t('projects.pickerDialog.title', { project: projectName })}</DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <div className="relative">
            <MagnifyingGlass className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-ink-3" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('projects.pickerDialog.searchPlaceholder')}
              className={cn('pl-8', search.length > 0 && 'pr-8')}
            />
            {search.length > 0 && (
              <button
                type="button"
                aria-label={t('projects.pickerDialog.clearSearchAria')}
                onClick={() => setSearch('')}
                className="absolute top-1/2 right-2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          {candidates.length === 0 ? (
            <div className="flex min-h-[120px] flex-col items-center justify-center gap-1.5 rounded-[9px] border border-dashed border-border bg-card-subtle/40 px-4 py-8 text-center">
              <p className="text-[0.75rem] font-medium text-ink-2">
                {trimmedSearch.length > 0
                  ? t('projects.pickerDialog.noMatch', { query: trimmedSearch })
                  : t('projects.pickerDialog.empty')}
              </p>
              <p className="max-w-[21rem] text-[0.6875rem] leading-relaxed text-ink-3">
                {t('projects.pickerDialog.globalNote')}
              </p>
            </div>
          ) : (
            <div className="max-h-[19rem] divide-y divide-border overflow-y-auto rounded-[9px] border border-border bg-card">
              {candidates.map((u) => {
                const checked = selectedNames.has(u.name);
                const displayName = u.title || u.name;
                const isUnbound = u.projectScope.mode === 'unassigned';
                const boundProjects =
                  u.projectScope.mode === 'selected' ? u.projectScope.projects : [];
                const boundTitle = boundProjects
                  .map((pid) => projectMetaMap.get(pid)?.name || pid)
                  .join(t('upstreams.visibility.listSeparator'));

                const checkboxId = `project-service-pick-${u.name}`;

                return (
                  <label
                    key={u.name}
                    htmlFor={checkboxId}
                    className={cn(
                      'flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-[0.78125rem] transition-colors hover:bg-card-subtle/70 select-none',
                      !u.enabled && 'opacity-65',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        disabled={saving}
                        onCheckedChange={() => toggleName(u.name)}
                        aria-label={displayName}
                        className="rounded-[6px]"
                      />
                      <UpstreamIcon
                        icon={u.icon ?? u.definition.icon}
                        size="xs"
                        className="size-6 rounded-[6px]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">
                            {displayName}
                          </span>
                          {!u.enabled && (
                            <span className="shrink-0 text-[0.65625rem] text-ink-3">
                              {t('status.disabled')}
                            </span>
                          )}
                        </div>
                        {u.title && u.title !== u.name && (
                          <div className="truncate font-mono text-[0.6875rem] text-ink-3">
                            {u.name}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isUnbound || boundProjects.length === 0 ? (
                        <span className="inline-flex items-center rounded-[5px] border border-dashed border-border-strong bg-card-subtle/60 px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-3">
                          {t('common.unbound')}
                        </span>
                      ) : boundProjects.length === 1 ? (
                        <span
                          title={boundTitle || undefined}
                          className="inline-flex max-w-[10.5rem] items-center gap-1.5 text-[0.6875rem] text-ink-3"
                        >
                          <span
                            aria-hidden="true"
                            className="size-[5.5px] shrink-0 rounded-full"
                            style={{
                              backgroundColor: resolveProjectColorHex(
                                projectMetaMap.get(boundProjects[0])?.color,
                              ),
                            }}
                          />
                          <span className="truncate">
                            {projectMetaMap.get(boundProjects[0])?.name || boundProjects[0]}
                          </span>
                        </span>
                      ) : (
                        <span
                          title={boundTitle || undefined}
                          className="inline-flex items-center gap-1.5 text-[0.6875rem] tabular-nums text-ink-3"
                        >
                          <span className="inline-flex items-center gap-1">
                            {boundProjects.slice(0, 4).map((pid) => (
                              <span
                                key={pid}
                                aria-hidden="true"
                                className="size-[5.5px] shrink-0 rounded-full"
                                style={{
                                  backgroundColor: resolveProjectColorHex(
                                    projectMetaMap.get(pid)?.color,
                                  ),
                                }}
                              />
                            ))}
                          </span>
                          <span>
                            {plural(boundProjects.length, {
                              one: t('projects.pickerDialog.boundCountOne'),
                              other: t('projects.pickerDialog.boundCountOther'),
                            })}
                          </span>
                        </span>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <DialogFooter className="items-center justify-between gap-3 pt-2">
          {effectiveGlobalCount > 0 ? (
            <span
              data-testid="picker-footer-global-hint"
              title={t('projects.pickerDialog.globalNote')}
              className="mr-auto min-w-0 truncate text-[0.6875rem] tabular-nums text-ink-3"
            >
              {plural(effectiveGlobalCount, {
                one: t('projects.pickerDialog.footerGlobalHintOne'),
                other: t('projects.pickerDialog.footerGlobalHintOther'),
              })}
            </span>
          ) : (
            <span />
          )}
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || !isDirty}
              onClick={() => void handleConfirm()}
            >
              {saving ? t('common.processing') : t('projects.pickerDialog.confirm')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
