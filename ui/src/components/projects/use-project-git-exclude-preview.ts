import { useEffect, useRef, useState } from 'react';
import {
  createLatestRequestGuard,
  type ProjectGitExcludeReportDto,
  previewProjectGitExclude,
} from '@/lib/skills-v030-api';
import {
  mapGitExcludeReportToPresentation,
  type ProjectGitExcludePresentation,
  resolvePreInstallGitExcludeState,
} from './project-skills-model';

export interface UseProjectGitExcludePreviewOptions {
  open: boolean;
  projectId: string;
  dirName: string | null;
  gitExcludeSetting: boolean | null;
  inferredIsGitRepo: boolean | null;
}

/** Queries backend `/skills/git-exclude/preview` before project install confirmation with stale-response cancellation */
export function useProjectGitExcludePreview({
  open,
  projectId,
  dirName,
  gitExcludeSetting,
  inferredIsGitRepo,
}: UseProjectGitExcludePreviewOptions): {
  presentation: ProjectGitExcludePresentation;
  isGitRepo: boolean | null;
} {
  const [report, setReport] = useState<ProjectGitExcludeReportDto | null>(null);
  const guardRef = useRef(createLatestRequestGuard());

  useEffect(() => {
    const guard = guardRef.current;
    if (!open || !dirName) {
      guard.cancel();
      if (!open) setReport(null);
      return;
    }

    void guard
      .run((signal) =>
        previewProjectGitExclude({ projectId, targetClientId: 'shared', dirName }, signal),
      )
      .then((res) => {
        if (!res.stale) setReport(res.data);
      })
      .catch(() => {
        // Retain fallback state when preview endpoint is unavailable in isolated legacy tests
      });

    return () => guard.cancel();
  }, [open, projectId, dirName]);

  if (report) {
    return {
      presentation: mapGitExcludeReportToPresentation(report),
      isGitRepo:
        report.state === 'not_git_repo'
          ? false
          : report.state === 'applied' || report.state === 'tracked_by_git'
            ? true
            : inferredIsGitRepo,
    };
  }

  return {
    presentation: resolvePreInstallGitExcludeState({
      gitExcludeSetting,
      isGitRepo: inferredIsGitRepo,
    }),
    isGitRepo: inferredIsGitRepo,
  };
}
