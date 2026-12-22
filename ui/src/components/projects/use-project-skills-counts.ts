import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchProjectSkillCounts } from '@/lib/skills-api';
import {
  loadProjectSkillsCounts,
  type ProjectSkillCountState,
  type ProjectSummaryWithOptionalSkills,
} from './project-skills-model';

export interface UseProjectSkillsCountsOptions {
  projects: readonly ProjectSummaryWithOptionalSkills[];
  refreshTrigger?: number;
  concurrency?: number;
  enabled?: boolean;
}

/** Load and track per-project skill counts */
export function useProjectSkillsCounts({
  projects,
  refreshTrigger = 0,
  concurrency = 4,
  enabled = true,
}: UseProjectSkillsCountsOptions) {
  const [counts, setCounts] = useState<Map<string, ProjectSkillCountState>>(() => new Map());
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const projectKey = JSON.stringify(projects.map((p) => [p.id, p.root, p.skillCount]));

  useEffect(() => {
    void refreshTrigger;
    void projectKey;
    if (!enabled) return;
    const currentProjects = projectsRef.current;
    const missingIds = currentProjects
      .filter((p) => typeof p.skillCount !== 'number' || !Number.isFinite(p.skillCount))
      .map((p) => p.id);

    // Inline summary counts take precedence in resolveProjectCardSkillCountState.
    if (missingIds.length === 0) return;

    const controller = new AbortController();
    const batch = fetchProjectSkillCounts(controller.signal);
    const stale = () => controller.signal.aborted;
    void loadProjectSkillsCounts(
      missingIds,
      async (id) => {
        const count = (await batch)[id];
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
          throw new Error('Invalid skill count');
        return count;
      },
      { concurrency, isStale: stale },
    ).then((result) => {
      if (!stale()) setCounts(result);
    });
    return () => controller.abort();
  }, [concurrency, enabled, projectKey, refreshTrigger]);

  const setProjectSkillCount = useCallback((projectId: string, count: number) => {
    setCounts((prev) => {
      const next = new Map(prev);
      next.set(projectId, { phase: 'ready', count: Math.max(0, Math.floor(count)) });
      return next;
    });
  }, []);

  return {
    counts,
    setProjectSkillCount,
  };
}
