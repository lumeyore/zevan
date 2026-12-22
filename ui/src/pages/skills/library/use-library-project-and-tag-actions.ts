import { useCallback, useEffect, useRef, useState } from 'react';
import type { SkillStripProjectTarget } from '@/components/skills';
import { listProjects } from '@/lib/api';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import type { TranslateFn } from '@/lib/i18n';
import type { SkillBatchJobContextValue } from '@/lib/skill-batch-jobs';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import {
  batchUpdateSkillTags,
  type SkillInstallMode,
  type SkillSummaryDto,
  type SkillsListResponse,
  type SkillTagDto,
  type SkillTagWithCountDto,
  setSkillTags,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import {
  type ConflictBatchEntry,
  enqueueLibraryInstallBatch,
  enqueueLibraryUninstallBatch,
  runInlineGroupProject,
  SHARED_TARGET_ID,
} from './library-strip-batch';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';

/** Resolves available registered projects from parent props or an optional lazy fetch fallback */
export function useResolvedLibraryProjects(
  projectsProp?: readonly SkillInstallProjectTarget[],
): readonly SkillInstallProjectTarget[] {
  const isMounted = useIsMounted();
  const [fetched, setFetched] = useState<SkillInstallProjectTarget[]>([]);

  useEffect(() => {
    if (projectsProp !== undefined) return;
    let cancelled = false;
    void listProjects()
      .then((res) => {
        if (!cancelled && isMounted() && Array.isArray(res?.items)) {
          setFetched(res.items);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isMounted, projectsProp]);

  return projectsProp ?? fetched;
}

/** Removes a single custom tag from a skill and presents a bottom-center Toast with Undo restore */
export function useRemoveSkillTagWithUndo(params: {
  t: TranslateFn;
  onUpdated: () => Promise<unknown>;
}) {
  const { t, onUpdated } = params;

  return useCallback(
    async (skill: Pick<SkillSummaryDto, 'id' | 'tags'>, tag: Pick<SkillTagDto, 'id' | 'name'>) => {
      const prevTagNames = skill.tags.map((item) => item.name);
      const nextTagNames = skill.tags.filter((item) => item.id !== tag.id).map((item) => item.name);
      if (nextTagNames.length === prevTagNames.length) return;

      const ok = await runSkillTaskWithToast(t('skills.library.tagSaveFailed'), async () => {
        await setSkillTags(skill.id, { tags: nextTagNames });
        await onUpdated();
      });
      if (!ok) return;

      let undone = false;
      appToast.show({
        title: t('skills.tags.removedFromSkillToast', { tag: tag.name }),
        status: 'neutral',
        duration: 4200,
        action: {
          label: t('skills.library.undoAction'),
          onClick: (toastItem) => {
            if (undone) return;
            undone = true;
            appToast.dismiss(toastItem.id);
            void runSkillTaskWithToast(t('skills.library.tagSaveFailed'), async () => {
              await setSkillTags(skill.id, { tags: prevTagNames });
              await onUpdated();
              appToast.success(t('skills.tags.restoredToSkillToast', { tag: tag.name }));
            });
          },
        },
      });
    },
    [onUpdated, t],
  );
}

/** Toggles or appends a single custom tag directly from a skill card or list row inline popover */
export function useInlineSkillTagActions(params: {
  t: TranslateFn;
  onUpdated: () => Promise<unknown>;
}) {
  const { t, onUpdated } = params;

  const toggleTag = useCallback(
    async (
      skill: Pick<SkillSummaryDto, 'id' | 'tags'>,
      tagName: string,
      currentlyApplied: boolean,
    ) => {
      const trimmed = tagName.trim();
      if (!trimmed) return;
      const lower = trimmed.toLowerCase();
      const prevNames = skill.tags.map((item) => item.name);
      const nextNames = currentlyApplied
        ? prevNames.filter((name) => name.trim().toLowerCase() !== lower)
        : prevNames.some((name) => name.trim().toLowerCase() === lower)
          ? prevNames
          : [...prevNames, trimmed];
      if (nextNames.length === prevNames.length) return;
      await runSkillTaskWithToast(t('skills.library.tagSaveFailed'), async () => {
        await setSkillTags(skill.id, { tags: nextNames });
        await onUpdated();
      });
    },
    [onUpdated, t],
  );

  const addTag = useCallback(
    async (skill: Pick<SkillSummaryDto, 'id' | 'tags'>, tagName: string) => {
      await toggleTag(skill, tagName, false);
    },
    [toggleTag],
  );

  return { toggleTag, addTag };
}

/** Provides single-skill and group-level quick project toggle actions for `useSkillLibraryActions` */
export function useSkillLibraryProjectActions(params: {
  t: TranslateFn;
  batchJobs: SkillBatchJobContextValue | null;
  notifyMutation: () => Promise<void>;
  queueBatchConflicts: (entries: ConflictBatchEntry[]) => void;
  runLockedGroupTask: (
    repoKey: string,
    actionKey: string,
    task: () => Promise<void>,
  ) => Promise<void> | Promise<boolean>;
  toggleTarget: (args: {
    skill: SkillSummaryDto;
    busyKey: string;
    targetKind: 'shared' | 'client' | 'project';
    targetId: string;
    targetClientId?: string | null;
    targetLabel: string;
    active: boolean;
    status: string;
    install?: { id: string; mode?: SkillInstallMode | string };
  }) => Promise<void>;
}) {
  const { t, batchJobs, notifyMutation, queueBatchConflicts, runLockedGroupTask, toggleTarget } =
    params;

  const toggleProject = useCallback(
    async (skill: SkillSummaryDto, project: SkillStripProjectTarget) => {
      const install = skill.installs.find(
        (inst) => inst.targetKind === 'project' && inst.targetId === project.id,
      );
      await toggleTarget({
        skill,
        busyKey: `${skill.id}:project:${project.id}`,
        targetKind: 'project',
        targetId: project.id,
        targetClientId: install?.targetClientId || SHARED_TARGET_ID,
        targetLabel: project.name,
        active: Boolean(install),
        status: project.status,
        install,
      });
    },
    [toggleTarget],
  );

  const toggleGroupProject = useCallback(
    async (
      repoKey: string,
      skills: readonly SkillSummaryDto[],
      project: SkillStripProjectTarget,
      groupLabel = repoKey,
    ) => {
      if (skills.length === 0) return;
      const isRemoving = project.status === 'installed';
      const missingSkills = isRemoving
        ? []
        : skills.filter(
            (skill) =>
              !skill.installs.some(
                (inst) => inst.targetKind === 'project' && inst.targetId === project.id,
              ),
          );

      if (batchJobs) {
        if (isRemoving) {
          const installedSkills = skills.filter((skill) =>
            skill.installs.some(
              (inst) => inst.targetKind === 'project' && inst.targetId === project.id,
            ),
          );
          if (
            enqueueLibraryUninstallBatch({
              enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
              groupKey: repoKey,
              groupLabel,
              targetKind: 'project',
              targetId: project.id,
              targetLabel: project.name,
              skills: installedSkills,
              t,
            })
          ) {
            return;
          }
        } else if (
          enqueueLibraryInstallBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            groupKey: repoKey,
            title: t('skills.batch.jobTitleEnable', { group: groupLabel, target: project.name }),
            targetKind: 'project',
            targetId: project.id,
            targetClientId: SHARED_TARGET_ID,
            targetLabel: project.name,
            skills: missingSkills,
            t,
            onConflicts: queueBatchConflicts,
          })
        ) {
          return;
        }
      }

      await runLockedGroupTask(repoKey, `project:${project.id}`, () =>
        runInlineGroupProject({
          skills,
          missingSkills,
          projectId: project.id,
          projectName: project.name,
          isRemoving,
          t,
          notifyMutation,
          onConflicts: queueBatchConflicts,
        }),
      );
    },
    [batchJobs, notifyMutation, queueBatchConflicts, runLockedGroupTask, t],
  );

  return { toggleProject, toggleGroupProject };
}

/** Manages bulk tag modal state and mutations for SkillsLibraryView */
export function useLibraryBulkTagController(params: {
  t: TranslateFn;
  tags: readonly SkillTagWithCountDto[];
  visibleSelectedSkills: readonly SkillSummaryDto[];
  visibleSelectedIds: readonly string[];
  commitLibraryRefresh: () => Promise<SkillsListResponse | null>;
}) {
  const { t, tags, visibleSelectedSkills, visibleSelectedIds, commitLibraryRefresh } = params;
  const isMounted = useIsMounted();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [initialTagIds, setInitialTagIds] = useState<string[]>([]);
  const pendingRef = useRef(false);

  const runMutation = async (run: () => Promise<void>, onError?: () => void) => {
    const ok = await runSkillTaskWithToast(t('skills.library.tagSaveFailed'), run, (nextBusy) => {
      pendingRef.current = nextBusy;
      if (isMounted()) setBusy(nextBusy);
    });
    if (!ok) onError?.();
  };

  const openModal = () => {
    if (visibleSelectedSkills.length === 0) return;
    const commonTagIds = visibleSelectedSkills[0].tags
      .map((tag) => tag.id)
      .filter((tagId) =>
        visibleSelectedSkills.every((sk) => sk.tags.some((tg) => tg.id === tagId)),
      );
    setInitialTagIds(commonTagIds);
    setSelectedTagIds(commonTagIds);
    setOpen(true);
  };

  const applyTags = async (nextTagIds: string[]) => {
    if (pendingRef.current || visibleSelectedIds.length === 0) return;
    const tagById = new Map(tags.map((item) => [item.id, item.name]));
    const addedIds = nextTagIds.filter((id) => !initialTagIds.includes(id));
    const removedIds = initialTagIds.filter((id) => !nextTagIds.includes(id));
    if (addedIds.length === 0 && removedIds.length === 0) {
      setSelectedTagIds(nextTagIds);
      return;
    }

    const prevInitial = initialTagIds;
    setSelectedTagIds(nextTagIds);
    await runMutation(
      async () => {
        await batchUpdateSkillTags({
          skillIds: [...visibleSelectedIds],
          addTags: addedIds.map((id) => tagById.get(id) ?? id),
          removeTags: removedIds.map((id) => tagById.get(id) ?? id),
        });
        setInitialTagIds(nextTagIds);
        await commitLibraryRefresh();
        appToast.success(t('skills.library.bulkTagUpdated', { count: visibleSelectedIds.length }));
      },
      () => setSelectedTagIds(prevInitial),
    );
  };

  const createTag = async (name: string): Promise<void> => {
    const trimmed = name.trim();
    if (pendingRef.current || visibleSelectedIds.length === 0 || !trimmed) return;
    await runMutation(async () => {
      await batchUpdateSkillTags({
        skillIds: [...visibleSelectedIds],
        addTags: [trimmed],
        removeTags: [],
      });
      const refreshed = await commitLibraryRefresh();
      const created = refreshed?.tags.find(
        (item) => item.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (created) {
        setInitialTagIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
        setSelectedTagIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
      }
    });
  };

  return { open, setOpen, busy, selectedTagIds, openModal, applyTags, createTag };
}
