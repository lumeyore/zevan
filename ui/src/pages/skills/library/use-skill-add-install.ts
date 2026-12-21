import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listProjects } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import {
  formatInstallConflictDialog,
  notifyBatchInstallOutcome,
  runSkillTaskWithToast,
  toggleSelectionSet,
} from '@/lib/skill-boundary';
import {
  type commitSkillImport,
  listSkillClients,
  type SkillClientDto,
  type SkillImportInspectionDto,
  type SkillInstallConflictDto,
  type SkillSummaryDto,
} from '@/lib/skills-api';
import {
  buildDirectTargetKey,
  commitImportAndInstall,
  installSkillTargets,
  type MultiTargetInstallResponse,
  type PerTargetInstallResultDto,
} from '@/lib/skills-v030-api';
import { appToast } from '@/lib/toast';
import {
  buildInstallDestinationOptions,
  formatInstallTargetError,
  type InstallDestinationOption,
  type InstallDestinationOutcome,
  type InstallDestinationStatus,
  type SkillInstallProjectTarget,
  toDirectInstallTarget,
} from './SkillInstallTargetPicker';

export interface ActiveInstallConflict {
  option: InstallDestinationOption;
  conflict: SkillInstallConflictDto;
  skillId: string;
  skillName: string;
}

export interface UseSkillAddInstallOptions {
  open: boolean;
  inspection: SkillImportInspectionDto | null;
  clientsProp?: readonly SkillClientDto[];
  projectsProp?: readonly SkillInstallProjectTarget[];
  canReturnToProject: boolean;
  committing: boolean;
  setCommitting: (busy: boolean) => void;
  setSourceError: (msg: string | null) => void;
  onImported?: (skills: SkillSummaryDto[]) => void;
  onAllFinished: (skills: SkillSummaryDto[]) => void;
}

interface SkillTargetOutcome {
  skillId: string;
  status: InstallDestinationStatus;
  error?: string | null;
  conflict?: SkillInstallConflictDto | null;
}

function mapSkillTargetResult(
  skillId: string,
  result: PerTargetInstallResultDto,
  t: TranslateFn,
): SkillTargetOutcome {
  if (result.status === 'conflict' && result.conflict) {
    return {
      skillId,
      status: 'conflict',
      conflict: result.conflict,
    };
  }
  if (result.status === 'installed') {
    return {
      skillId,
      status: 'succeeded',
    };
  }
  return {
    skillId,
    status: 'failed',
    error: formatInstallTargetError(result, t),
  };
}

function buildActiveConflict(
  skills: readonly SkillSummaryDto[],
  option: InstallDestinationOption,
  conflict: SkillInstallConflictDto,
  explicitSkillId?: string,
): ActiveInstallConflict | null {
  const matchedSkill = resolveConflictSkill(skills, explicitSkillId, conflict);
  if (!matchedSkill) return null;
  return {
    option,
    conflict,
    skillId: matchedSkill.id,
    skillName: matchedSkill.displayName || matchedSkill.dirName,
  };
}

function resolveConflictSkill(
  skills: readonly SkillSummaryDto[],
  explicitSkillId: string | undefined,
  conflict: SkillInstallConflictDto,
): SkillSummaryDto | null {
  const targetId = explicitSkillId || conflict.skillId;
  if (targetId) {
    const byId = skills.find((skill) => skill.id === targetId);
    if (byId) return byId;
  }
  if (conflict.dirName) {
    const byDir = skills.find((skill) => skill.dirName === conflict.dirName);
    if (byDir) return byDir;
  }
  return skills[0] ?? null;
}

function summarizeOptionOutcome(
  option: InstallDestinationOption,
  skills: readonly SkillSummaryDto[],
  perSkillMap: ReadonlyMap<string, ReadonlyMap<string, SkillTargetOutcome>>,
): InstallDestinationOutcome {
  const skillStates = perSkillMap.get(option.key);
  if (!skillStates || skills.length === 0) {
    return { key: option.key, label: option.label, status: 'pending' };
  }

  let firstConflict: SkillTargetOutcome | null = null;
  let firstFailed: SkillTargetOutcome | null = null;
  let allSucceeded = true;

  for (const skill of skills) {
    const entry = skillStates.get(skill.id);
    if (!entry) {
      allSucceeded = false;
      continue;
    }
    if (entry.status === 'installing') {
      return { key: option.key, label: option.label, status: 'installing', skillId: skill.id };
    }
    if (entry.status === 'conflict' && entry.conflict && !firstConflict) {
      firstConflict = entry;
    }
    if (entry.status === 'failed' && !firstFailed) {
      firstFailed = entry;
    }
    if (entry.status !== 'succeeded') {
      allSucceeded = false;
    }
  }

  if (firstConflict?.conflict) {
    return {
      key: option.key,
      label: option.label,
      status: 'conflict',
      conflict: firstConflict.conflict,
      skillId: firstConflict.skillId,
    };
  }
  if (firstFailed) {
    return {
      key: option.key,
      label: option.label,
      status: 'failed',
      error: firstFailed.error,
      skillId: firstFailed.skillId,
    };
  }
  if (allSucceeded) {
    return { key: option.key, label: option.label, status: 'succeeded' };
  }
  return { key: option.key, label: option.label, status: 'pending' };
}

/** Manages post-preview destination loading, commit caching, per-target installs, and retries */
export function useSkillAddInstall({
  open,
  inspection,
  clientsProp,
  projectsProp,
  canReturnToProject,
  committing,
  setCommitting,
  setSourceError,
  onImported,
  onAllFinished,
}: UseSkillAddInstallOptions) {
  const { t } = useI18n();
  const isMounted = useIsMounted();

  const [clients, setClients] = useState<SkillClientDto[]>(() =>
    clientsProp ? [...clientsProp] : [],
  );
  const [projects, setProjects] = useState<SkillInstallProjectTarget[]>(() =>
    projectsProp ? [...projectsProp] : [],
  );
  const [selectedTargetKeys, setSelectedTargetKeys] = useState<Set<string>>(() => new Set());
  const [installOutcomes, setInstallOutcomes] = useState<Map<string, InstallDestinationOutcome>>(
    () => new Map(),
  );
  const [activeConflict, setActiveConflict] = useState<ActiveInstallConflict | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);

  const committedSkillsRef = useRef<SkillSummaryDto[] | null>(null);
  const perSkillOutcomesRef = useRef<Map<string, Map<string, SkillTargetOutcome>>>(new Map());
  const fallbackReasonsRef = useRef<string[]>([]);

  const resetInstallState = useCallback(() => {
    setSelectedTargetKeys(new Set());
    setInstallOutcomes(new Map());
    setActiveConflict(null);
    committedSkillsRef.current = null;
    perSkillOutcomesRef.current = new Map();
    fallbackReasonsRef.current = [];
  }, []);

  useEffect(() => {
    if (!open || !inspection) return;
    if (clientsProp && projectsProp) {
      setClients([...clientsProp]);
      setProjects([...projectsProp]);
      return;
    }
    let active = true;
    void Promise.all([
      clientsProp
        ? Promise.resolve(null)
        : Promise.resolve()
            .then(() => listSkillClients())
            .catch(() => null),
      projectsProp
        ? Promise.resolve(null)
        : Promise.resolve()
            .then(() => listProjects())
            .catch(() => null),
    ]).then(([clientsRes, projectsRes]) => {
      if (!active || !isMounted()) return;
      if (clientsRes?.targets) setClients(clientsRes.targets);
      else if (clientsProp) setClients([...clientsProp]);
      if (projectsRes?.items) setProjects(projectsRes.items);
      else if (projectsProp) setProjects([...projectsProp]);
    });
    return () => {
      active = false;
    };
  }, [open, inspection, clientsProp, projectsProp, isMounted]);

  const { all: destinationOptions } = useMemo(
    () => buildInstallDestinationOptions(clients, projects, [], t('skills.common.sharedDir')),
    [clients, projects, t],
  );

  const optionByKey = useMemo(() => {
    const map = new Map<string, InstallDestinationOption>();
    for (const opt of destinationOptions) map.set(opt.key, opt);
    return map;
  }, [destinationOptions]);

  const toggleTargetKey = useCallback((key: string) => {
    setSelectedTargetKeys((prev) => toggleSelectionSet(prev, key));
  }, []);

  const ensureOptionSkillStates = (
    optionKey: string,
    skills: readonly SkillSummaryDto[],
  ): Map<string, SkillTargetOutcome> => {
    let map = perSkillOutcomesRef.current.get(optionKey);
    if (!map) {
      map = new Map();
      perSkillOutcomesRef.current.set(optionKey, map);
    }
    for (const skill of skills) {
      if (!map.has(skill.id)) {
        map.set(skill.id, { skillId: skill.id, status: 'pending' });
      }
    }
    return map;
  };

  const runSingleSkillTarget = async (
    option: InstallDestinationOption,
    skill: SkillSummaryDto,
    skills: readonly SkillSummaryDto[],
    forceOverwrite: boolean,
  ): Promise<SkillTargetOutcome> => {
    const skillStates = ensureOptionSkillStates(option.key, skills);
    skillStates.set(skill.id, { skillId: skill.id, status: 'installing' });
    setInstallOutcomes((prev) =>
      new Map(prev).set(option.key, {
        key: option.key,
        label: option.label,
        status: 'installing',
        skillId: skill.id,
      }),
    );

    const targetSpec = toDirectInstallTarget(option, forceOverwrite);
    try {
      const res = await installSkillTargets(skill.id, { targets: [targetSpec] });
      const result = res.results[0];
      if (!result) {
        const succeeded: SkillTargetOutcome = { skillId: skill.id, status: 'succeeded' };
        skillStates.set(skill.id, succeeded);
        return succeeded;
      }
      if (result.fallbackReason) {
        fallbackReasonsRef.current.push(result.fallbackReason);
      }
      const mapped = mapSkillTargetResult(skill.id, result, t);
      skillStates.set(skill.id, mapped);
      return mapped;
    } catch (err) {
      const failed: SkillTargetOutcome = {
        skillId: skill.id,
        status: 'failed',
        error: getErrorMessage(err),
      };
      skillStates.set(skill.id, failed);
      return failed;
    }
  };

  const runSkillsForTarget = async (
    skills: readonly SkillSummaryDto[],
    option: InstallDestinationOption,
    predicate: (entry: SkillTargetOutcome | undefined) => boolean,
  ): Promise<InstallDestinationOutcome> => {
    const skillStates = ensureOptionSkillStates(option.key, skills);
    for (const skill of skills) {
      if (!predicate(skillStates.get(skill.id))) continue;
      await runSingleSkillTarget(option, skill, skills, false);
    }
    const summarized = summarizeOptionOutcome(option, skills, perSkillOutcomesRef.current);
    setInstallOutcomes((prev) => new Map(prev).set(option.key, summarized));
    return summarized;
  };

  const applyBatchOutcomes = (
    skills: readonly SkillSummaryDto[],
    selectedOptions: readonly InstallDestinationOption[],
    batchResponses: readonly MultiTargetInstallResponse[],
    baseSnapshot: Map<string, InstallDestinationOutcome>,
  ): ActiveInstallConflict | null => {
    const optionByDirectKey = new Map<string, InstallDestinationOption>();
    for (const opt of selectedOptions) {
      optionByDirectKey.set(buildDirectTargetKey(toDirectInstallTarget(opt)), opt);
      ensureOptionSkillStates(opt.key, skills);
    }

    for (const batch of batchResponses) {
      for (const result of batch.results) {
        const opt = optionByDirectKey.get(buildDirectTargetKey(result));
        if (!opt) continue;
        if (result.fallbackReason) {
          fallbackReasonsRef.current.push(result.fallbackReason);
        }
        const skillStates = ensureOptionSkillStates(opt.key, skills);
        skillStates.set(batch.skillId, mapSkillTargetResult(batch.skillId, result, t));
      }
    }

    let firstConflict: ActiveInstallConflict | null = null;
    for (const opt of selectedOptions) {
      const summarized = summarizeOptionOutcome(opt, skills, perSkillOutcomesRef.current);
      baseSnapshot.set(opt.key, summarized);
      if (!firstConflict && summarized.status === 'conflict' && summarized.conflict) {
        firstConflict = buildActiveConflict(skills, opt, summarized.conflict, summarized.skillId);
      }
    }

    setInstallOutcomes(new Map(baseSnapshot));
    return firstConflict;
  };

  const notifyAndFinish = (skills: SkillSummaryDto[], installedCount: number) => {
    clearPageCache('skills:');
    if (installedCount > 0) {
      notifyBatchInstallOutcome(
        t('skills.common.importedCountToast', { count: skills.length }),
        fallbackReasonsRef.current,
        t,
        true,
      );
      fallbackReasonsRef.current = [];
    } else {
      appToast.success(t('skills.common.importedCountToast', { count: skills.length }));
    }
    onAllFinished(skills);
  };

  const maybeFinishAllSucceeded = (
    skills: SkillSummaryDto[],
    snapshot: ReadonlyMap<string, InstallDestinationOutcome>,
  ) => {
    const allOutcomes = Array.from(snapshot.values());
    if (allOutcomes.length > 0 && allOutcomes.every((item) => item.status === 'succeeded')) {
      notifyAndFinish(skills, allOutcomes.length);
    }
  };

  const commitAndInstall = async (
    stagingId: string,
    selections: Parameters<typeof commitSkillImport>[0]['selections'],
  ) => {
    setCommitting(true);
    setSourceError(null);
    const previousOutcomes = new Map(installOutcomes);
    try {
      const selectedOptions: InstallDestinationOption[] = [];
      if (!canReturnToProject) {
        for (const key of selectedTargetKeys) {
          const opt = optionByKey.get(key);
          if (opt && installOutcomes.get(key)?.status !== 'succeeded') {
            selectedOptions.push(opt);
          }
        }
      }

      const snapshot = new Map(installOutcomes);
      let committedSkills = committedSkillsRef.current;

      if (!committedSkills) {
        if (selectedOptions.length > 0) {
          for (const opt of selectedOptions) {
            snapshot.set(opt.key, { key: opt.key, label: opt.label, status: 'installing' });
          }
          setInstallOutcomes(new Map(snapshot));
        }

        const res = await commitImportAndInstall({
          stagingId,
          selections,
          targets: selectedOptions.map((opt) => toDirectInstallTarget(opt, false)),
        });
        committedSkills = res.skills ?? [];
        committedSkillsRef.current = committedSkills;
        clearPageCache('skills:');
        onImported?.(committedSkills);

        if (selectedOptions.length === 0 || committedSkills.length === 0) {
          setInstallOutcomes(previousOutcomes);
          notifyAndFinish(committedSkills, 0);
          return;
        }

        const firstConflict = applyBatchOutcomes(
          committedSkills,
          selectedOptions,
          res.installOutcomes ?? [],
          snapshot,
        );
        if (firstConflict) setActiveConflict(firstConflict);
        maybeFinishAllSucceeded(committedSkills, snapshot);
        return;
      }

      if (selectedOptions.length === 0 || committedSkills.length === 0) {
        notifyAndFinish(committedSkills, 0);
        return;
      }

      let firstConflict: ActiveInstallConflict | null = null;
      for (const opt of selectedOptions) {
        const outcome = await runSkillsForTarget(
          committedSkills,
          opt,
          (entry) => !entry || entry.status === 'pending' || entry.status === 'failed',
        );
        snapshot.set(opt.key, outcome);
        if (!firstConflict && outcome.status === 'conflict' && outcome.conflict) {
          firstConflict = buildActiveConflict(
            committedSkills,
            opt,
            outcome.conflict,
            outcome.skillId,
          );
        }
      }

      if (firstConflict) setActiveConflict(firstConflict);
      maybeFinishAllSucceeded(committedSkills, snapshot);
    } catch (err) {
      if (!committedSkillsRef.current) {
        setInstallOutcomes(previousOutcomes);
      }
      setSourceError(getErrorMessage(err));
    } finally {
      if (isMounted()) setCommitting(false);
    }
  };

  const retryInstallTarget = async (option: InstallDestinationOption) => {
    const committedSkills = committedSkillsRef.current;
    if (!committedSkills || committedSkills.length === 0 || committing) return;
    setCommitting(true);
    try {
      const outcome = await runSkillsForTarget(
        committedSkills,
        option,
        (entry) => !entry || entry.status === 'pending' || entry.status === 'failed',
      );
      const snapshot = new Map(installOutcomes).set(option.key, outcome);
      if (outcome.status === 'conflict' && outcome.conflict) {
        const conflictState = buildActiveConflict(
          committedSkills,
          option,
          outcome.conflict,
          outcome.skillId,
        );
        if (conflictState) setActiveConflict(conflictState);
      }
      maybeFinishAllSucceeded(committedSkills, snapshot);
    } finally {
      if (isMounted()) setCommitting(false);
    }
  };

  const confirmOverwrite = async () => {
    if (!activeConflict || conflictBusy || activeConflict.conflict.gitTracked) return;
    const committedSkills = committedSkillsRef.current;
    if (!committedSkills) return;
    const { option, skillId } = activeConflict;
    const targetSkill = committedSkills.find((skill) => skill.id === skillId);
    if (!targetSkill) {
      setActiveConflict(null);
      return;
    }

    await runSkillTaskWithToast(
      t('skills.library.actionFailed'),
      async () => {
        await runSingleSkillTarget(option, targetSkill, committedSkills, true);
        const skillStates = ensureOptionSkillStates(option.key, committedSkills);
        for (const skill of committedSkills) {
          if (skill.id === targetSkill.id) continue;
          if (skillStates.get(skill.id)?.status === 'pending') {
            await runSingleSkillTarget(option, skill, committedSkills, false);
          }
        }
        const summarized = summarizeOptionOutcome(
          option,
          committedSkills,
          perSkillOutcomesRef.current,
        );
        const snapshot = new Map(installOutcomes).set(option.key, summarized);
        setInstallOutcomes(snapshot);
        setActiveConflict(null);
        maybeFinishAllSucceeded(committedSkills, snapshot);
      },
      setConflictBusy,
    );
  };

  const openConflict = (
    option: InstallDestinationOption,
    conflict: SkillInstallConflictDto,
    explicitSkillId?: string,
  ) => {
    const committedSkills = committedSkillsRef.current;
    if (!committedSkills || committedSkills.length === 0) return;
    const conflictState = buildActiveConflict(
      committedSkills,
      option,
      conflict,
      explicitSkillId ?? installOutcomes.get(option.key)?.skillId,
    );
    if (conflictState) setActiveConflict(conflictState);
  };

  const conflictDialog = activeConflict
    ? formatInstallConflictDialog(activeConflict.conflict, activeConflict.skillName, t, 'library')
    : null;

  return {
    clients,
    projects,
    selectedTargetKeys,
    installOutcomes,
    activeConflict,
    conflictBusy,
    conflictDialog,
    setActiveConflict,
    toggleTargetKey,
    resetInstallState,
    commitAndInstall,
    retryInstallTarget,
    confirmOverwrite,
    openConflict,
  };
}
