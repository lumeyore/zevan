import { Export, Info } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { listProjects } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import {
  notifyBatchInstallOutcome,
  runSkillTaskWithToast,
  toggleSelectionSet,
} from '@/lib/skill-boundary';
import {
  listSkillClients,
  type SkillClientDto,
  type SkillInstallConflictDto,
  type SkillSummaryDto,
} from '@/lib/skills-api';
import {
  type AdoptAndInstallInput,
  adoptAndInstallTargets,
  buildDirectTargetKey,
  type InstallSkillTargetsInput,
  installSkillTargets,
  type MultiTargetInstallResponse,
  type PerTargetInstallResultDto,
} from '@/lib/skills-v030-api';
import { appToast } from '@/lib/toast';
import {
  buildConflictDialogTarget,
  SkillInstallConflictDialog,
} from './SkillInstallConflictDialog';
import {
  buildInstallDestinationOptions,
  formatInstallTargetError,
  type InstallDestinationOption,
  type InstallDestinationOutcome,
  type SkillInstallProjectTarget,
  SkillInstallTargetPicker,
  toDirectInstallTarget,
} from './SkillInstallTargetPicker';
import { captureActiveTrigger, restoreFocusToTrigger } from './skill-add-helpers';

export interface SkillInstallUnmanagedSource {
  dirName: string;
  displayName?: string;
  dirPath: string;
  sourceClientId?: string | null;
  sourceName?: string;
}

export interface SkillInstallExecutor {
  adoptAndInstallTargets?: (
    payload: AdoptAndInstallInput,
    signal?: AbortSignal,
  ) => Promise<MultiTargetInstallResponse>;
  installSkillTargets?: (
    skillId: string,
    payload: InstallSkillTargetsInput,
    signal?: AbortSignal,
  ) => Promise<MultiTargetInstallResponse>;
}

function mapMultiTargetResult(
  option: InstallDestinationOption,
  skillId: string,
  result: PerTargetInstallResultDto,
  t: TranslateFn,
): InstallDestinationOutcome {
  if (result.status === 'conflict' && result.conflict) {
    return {
      key: option.key,
      label: option.label,
      status: 'conflict',
      conflict: result.conflict,
      skillId,
    };
  }
  if (result.status === 'installed') {
    return {
      key: option.key,
      label: option.label,
      status: 'succeeded',
      skillId,
    };
  }
  return {
    key: option.key,
    label: option.label,
    status: 'failed',
    error: formatInstallTargetError(result, t),
    skillId,
  };
}

export interface SkillInstallModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Existing central-library skill to install. */
  skill?: SkillSummaryDto | null;
  /** Unmanaged local skill to copy to library once and install directly to chosen targets. */
  unmanagedSource?: SkillInstallUnmanagedSource | null;
  /** Optional preloaded clients; fetched on demand when omitted. */
  clients?: readonly SkillClientDto[];
  /** Optional preloaded projects; fetched on demand when omitted. */
  projects?: readonly SkillInstallProjectTarget[];
  /** Preselected destination keys (e.g., `client:codex` or `project:proj-1`). */
  preselectedKeys?: readonly string[];
  /** Optional API overrides for custom workspace data sources and isolated tests. */
  executor?: SkillInstallExecutor;
  onUpdated?: (resolvedSkillId: string) => Promise<void> | void;
  returnFocusTo?: HTMLElement | (() => HTMLElement | null) | null;
}

/**
 * Multi-destination install dialog supporting clients, shared directory, and projects.
 * Handles direct installs from unmanaged local skills without duplicate copies on retry.
 */
export function SkillInstallModal({
  open,
  onOpenChange,
  skill,
  unmanagedSource,
  clients: clientsProp,
  projects: projectsProp,
  preselectedKeys,
  executor,
  onUpdated,
  returnFocusTo,
}: SkillInstallModalProps) {
  const { t } = useI18n();
  const runAdoptAndInstall = executor?.adoptAndInstallTargets ?? adoptAndInstallTargets;
  const runInstallTargets = executor?.installSkillTargets ?? installSkillTargets;
  const [clients, setClients] = useState<SkillClientDto[]>(() =>
    clientsProp ? [...clientsProp] : [],
  );
  const [projects, setProjects] = useState<SkillInstallProjectTarget[]>(() =>
    projectsProp ? [...projectsProp] : [],
  );
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [outcomes, setOutcomes] = useState<Map<string, InstallDestinationOutcome>>(() => new Map());
  const [resolvedSkillId, setResolvedSkillId] = useState<string | null>(skill?.id ?? null);
  const [activeConflict, setActiveConflict] = useState<{
    option: InstallDestinationOption;
    conflict: SkillInstallConflictDto;
  } | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);

  const isMounted = useIsMounted();
  const seqRef = useRef(0);
  const triggerRef = useRef<HTMLElement | null>(null);
  const fallbackReasonsRef = useRef<string[]>([]);

  const skillName =
    skill?.displayName ||
    skill?.dirName ||
    unmanagedSource?.displayName ||
    unmanagedSource?.dirName ||
    '';

  const loadDestinations = useCallback(async () => {
    if (clientsProp && projectsProp) {
      setClients([...clientsProp]);
      setProjects([...projectsProp]);
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const [clientsRes, projectsRes] = await Promise.all([
        clientsProp ? Promise.resolve(null) : listSkillClients(),
        projectsProp ? Promise.resolve(null) : listProjects(),
      ]);
      if (!isMounted() || seq !== seqRef.current) return;
      if (clientsRes) setClients(clientsRes.targets ?? []);
      else if (clientsProp) setClients([...clientsProp]);
      if (projectsRes) setProjects(projectsRes.items ?? []);
      else if (projectsProp) setProjects([...projectsProp]);
    } catch (err) {
      if (!isMounted() || seq !== seqRef.current) return;
      appToast.error(t('skills.library.actionFailed'), getErrorMessage(err));
    } finally {
      if (isMounted() && seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [clientsProp, isMounted, projectsProp, t]);

  const loadDestinationsRef = useRef(loadDestinations);
  loadDestinationsRef.current = loadDestinations;
  const preselectedKeysRef = useRef(preselectedKeys);
  preselectedKeysRef.current = preselectedKeys;

  useEffect(() => {
    if (!open) return;
    if (clientsProp) setClients([...clientsProp]);
  }, [open, clientsProp]);

  useEffect(() => {
    if (!open) return;
    if (projectsProp) setProjects([...projectsProp]);
  }, [open, projectsProp]);

  useEffect(() => {
    void unmanagedSource?.dirPath;
    if (!open) return;
    triggerRef.current = captureActiveTrigger();
    setResolvedSkillId(skill?.id ?? null);
    setSelectedKeys(new Set(preselectedKeysRef.current ?? []));
    setOutcomes(new Map());
    setActiveConflict(null);
    fallbackReasonsRef.current = [];
    void loadDestinationsRef.current();
  }, [open, skill?.id, unmanagedSource?.dirPath]);

  const { all: allOptions } = useMemo(
    () =>
      buildInstallDestinationOptions(
        clients,
        projects,
        skill?.installs ?? [],
        t('skills.common.sharedDir'),
      ),
    [clients, projects, skill?.installs, t],
  );

  const optionByKey = useMemo(() => {
    const map = new Map<string, InstallDestinationOption>();
    for (const opt of allOptions) map.set(opt.key, opt);
    return map;
  }, [allOptions]);

  const installedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const opt of allOptions) {
      if (opt.alreadyInstalled) set.add(opt.key);
    }
    return set;
  }, [allOptions]);

  const selectableSelectedKeys = useMemo(() => {
    const next = new Set<string>();
    for (const key of selectedKeys) {
      if (!installedKeySet.has(key)) next.add(key);
    }
    return next;
  }, [selectedKeys, installedKeySet]);

  const busy = submitting || conflictBusy;

  const closeModal = () => {
    if (busy) return;
    onOpenChange(false);
    restoreFocusToTrigger(returnFocusTo, triggerRef.current);
  };

  const applyMultiTargetResponse = (
    optionsToRun: readonly InstallDestinationOption[],
    res: MultiTargetInstallResponse,
    snapshot: Map<string, InstallDestinationOutcome>,
  ): {
    targetSkillId: string;
    firstConflict: { option: InstallDestinationOption; conflict: SkillInstallConflictDto } | null;
  } => {
    const targetSkillId = res.skillId || resolvedSkillId || skill?.id || '';
    if (targetSkillId) {
      setResolvedSkillId(targetSkillId);
    }
    const optionByDirectKey = new Map<string, InstallDestinationOption>();
    for (const opt of optionsToRun) {
      optionByDirectKey.set(buildDirectTargetKey(toDirectInstallTarget(opt)), opt);
    }

    let firstConflict: {
      option: InstallDestinationOption;
      conflict: SkillInstallConflictDto;
    } | null = null;
    for (const item of res.results) {
      const opt = optionByDirectKey.get(buildDirectTargetKey(item));
      if (!opt) continue;
      if (item.fallbackReason) {
        fallbackReasonsRef.current.push(item.fallbackReason);
      }
      const mapped = mapMultiTargetResult(opt, targetSkillId, item, t);
      snapshot.set(opt.key, mapped);
      if (!firstConflict && mapped.status === 'conflict' && mapped.conflict) {
        firstConflict = { option: opt, conflict: mapped.conflict };
      }
    }
    setOutcomes(new Map(snapshot));
    return { targetSkillId, firstConflict };
  };

  const executeV030Targets = async (
    optionsToRun: readonly InstallDestinationOption[],
    forceOverwrite: boolean,
    snapshot: Map<string, InstallDestinationOutcome>,
  ) => {
    const previousOutcomes = new Map(snapshot);
    for (const opt of optionsToRun) {
      snapshot.set(opt.key, {
        key: opt.key,
        label: opt.label,
        status: 'installing',
        skillId: resolvedSkillId ?? skill?.id,
      });
    }
    setOutcomes(new Map(snapshot));

    const targetSpecs = optionsToRun.map((opt) => toDirectInstallTarget(opt, forceOverwrite));
    const currentSkillId = resolvedSkillId ?? skill?.id ?? null;
    let res: MultiTargetInstallResponse;
    try {
      if (!currentSkillId && unmanagedSource) {
        res = await runAdoptAndInstall({
          sourcePath: unmanagedSource.dirPath,
          variantNote: null,
          targets: targetSpecs,
        });
      } else if (currentSkillId) {
        res = await runInstallTargets(currentSkillId, { targets: targetSpecs });
      } else {
        throw new Error('No skill selected for installation');
      }
    } catch (err) {
      if (!currentSkillId && unmanagedSource) {
        setOutcomes(previousOutcomes);
      } else {
        const message = getErrorMessage(err);
        for (const opt of optionsToRun) {
          snapshot.set(opt.key, {
            key: opt.key,
            label: opt.label,
            status: 'failed',
            error: message,
            skillId: currentSkillId ?? undefined,
          });
        }
        setOutcomes(new Map(snapshot));
      }
      throw err;
    }

    const { targetSkillId, firstConflict } = applyMultiTargetResponse(optionsToRun, res, snapshot);
    if (firstConflict) setActiveConflict(firstConflict);
    await finalizeIfAllSucceeded(targetSkillId, snapshot);
  };

  const finalizeIfAllSucceeded = async (
    targetSkillId: string,
    nextMap: ReadonlyMap<string, InstallDestinationOutcome>,
  ) => {
    const entries = Array.from(nextMap.values());
    const anySucceeded = entries.some((item) => item.status === 'succeeded');
    if (anySucceeded) {
      clearPageCache('skills:');
      await onUpdated?.(targetSkillId);
    }
    const allDone = entries.length > 0 && entries.every((item) => item.status === 'succeeded');
    if (allDone) {
      notifyBatchInstallOutcome(
        t('skills.library.installedToast', {
          name: skillName,
          target: entries.map((item) => item.label).join(', '),
        }),
        fallbackReasonsRef.current,
        t,
        true,
      );
      fallbackReasonsRef.current = [];
      onOpenChange(false);
      restoreFocusToTrigger(returnFocusTo, triggerRef.current);
    }
  };

  const handleInstallSelected = async () => {
    if (busy || pendingSelectedCount === 0) return;
    setSubmitting(true);
    try {
      const snapshot = new Map(outcomes);
      const targetsToRun: InstallDestinationOption[] = [];
      for (const key of selectableSelectedKeys) {
        const option = optionByKey.get(key);
        if (!option || option.alreadyInstalled) continue;
        if (snapshot.get(key)?.status === 'succeeded') continue;
        targetsToRun.push(option);
      }
      if (targetsToRun.length === 0) return;
      await executeV030Targets(targetsToRun, false, snapshot);
    } catch (err) {
      appToast.error(t('skills.library.actionFailed'), getErrorMessage(err));
    } finally {
      if (isMounted()) setSubmitting(false);
    }
  };

  const handleRetrySingleTarget = async (option: InstallDestinationOption) => {
    if (busy) return;
    setSubmitting(true);
    try {
      await executeV030Targets([option], false, new Map(outcomes));
    } catch (err) {
      appToast.error(t('skills.library.actionFailed'), getErrorMessage(err));
    } finally {
      if (isMounted()) setSubmitting(false);
    }
  };

  const handleConfirmOverwrite = async () => {
    if (!activeConflict || conflictBusy || activeConflict.conflict.gitTracked) return;
    const { option } = activeConflict;
    await runSkillTaskWithToast(
      t('skills.library.actionFailed'),
      async () => {
        setActiveConflict(null);
        await executeV030Targets([option], true, new Map(outcomes));
      },
      setConflictBusy,
    );
  };

  const hasOutcomes = outcomes.size > 0;
  const pendingSelectedCount = Array.from(selectableSelectedKeys).filter(
    (key) => outcomes.get(key)?.status !== 'succeeded',
  ).length;
  const conflictSkillId = activeConflict
    ? activeConflict.conflict.skillId || resolvedSkillId || skill?.id || ''
    : '';
  const conflictDialogTarget = activeConflict
    ? buildConflictDialogTarget({
        skillId: conflictSkillId,
        skillName: skill?.dirName || unmanagedSource?.dirName || skillName,
        skillDisplayName: skillName,
        skillVariantNote: skill?.variantNote ?? null,
        skillContentHash: skill?.contentHash ?? null,
        targetLabel: activeConflict.option.label,
        conflict: activeConflict.conflict,
        t,
      })
    : null;

  const handleConflictDriftResolved = async (resolvedSkill: SkillSummaryDto | null) => {
    if (!activeConflict) return;
    const resolvedOption = activeConflict.option;
    const targetSkillId = conflictSkillId;
    setActiveConflict(null);
    const snapshot = new Map(outcomes);
    if (!resolvedSkill || resolvedSkill.id === targetSkillId) {
      snapshot.set(resolvedOption.key, {
        key: resolvedOption.key,
        label: resolvedOption.label,
        status: 'succeeded',
        skillId: targetSkillId,
      });
      setOutcomes(snapshot);
      await finalizeIfAllSucceeded(targetSkillId, snapshot);
      return;
    }
    snapshot.delete(resolvedOption.key);
    setOutcomes(snapshot);
    clearPageCache('skills:');
    if (targetSkillId) await onUpdated?.(targetSkillId);
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeModal();
          else onOpenChange(true);
        }}
      >
        <DialogContent
          data-skill-install-modal="true"
          aria-describedby={undefined}
          className="max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>{t('skills.install.modalTitle', { name: skillName })}</DialogTitle>
          </DialogHeader>

          {unmanagedSource && !resolvedSkillId ? (
            <div
              data-install-unmanaged-note="true"
              className="flex items-start gap-2 rounded-[8px] border border-border bg-card-subtle/70 px-3 py-2 text-[0.75rem] text-ink-2"
            >
              <Info className="mt-0.5 size-3.5 shrink-0 text-ink-3" />
              <span>{t('skills.install.unmanagedNote')}</span>
            </div>
          ) : null}

          {loading ? (
            <div className="space-y-2 py-4">
              <div className="h-10 animate-pulse rounded-[8px] bg-secondary/70" />
              <div className="h-10 animate-pulse rounded-[8px] bg-secondary/70" />
            </div>
          ) : (
            <SkillInstallTargetPicker
              clients={clients}
              projects={projects}
              existingInstalls={skill?.installs ?? []}
              selectedKeys={selectableSelectedKeys}
              onToggleKey={(key) => {
                if (installedKeySet.has(key)) return;
                setSelectedKeys((prev) => toggleSelectionSet(prev, key));
              }}
              disabled={busy}
              outcomes={outcomes}
              onRetryTarget={(opt) => void handleRetrySingleTarget(opt)}
              onResolveConflict={(opt, conflict) => setActiveConflict({ option: opt, conflict })}
              sourceClientId={unmanagedSource?.sourceClientId ?? null}
            />
          )}

          <DialogFooter className="flex-wrap">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-skill-install-cancel="true"
              onClick={closeModal}
            >
              {hasOutcomes ? t('skills.add.installDoneCloseBtn') : t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || loading || pendingSelectedCount === 0}
              data-skill-install-submit="true"
              onClick={() => void handleInstallSelected()}
            >
              <Export className="size-3.5" />
              <span>
                {unmanagedSource && !resolvedSkillId
                  ? t('skills.install.submitWithImport', { count: pendingSelectedCount })
                  : t('skills.install.submitToTargets', { count: pendingSelectedCount })}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SkillInstallConflictDialog
        conflict={open ? conflictDialogTarget : null}
        busy={conflictBusy}
        onDismiss={() => {
          if (!conflictBusy) setActiveConflict(null);
        }}
        onConfirm={handleConfirmOverwrite}
        onDriftResolved={handleConflictDriftResolved}
      />
    </>
  );
}
