import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createLatestRequestGuard,
  type RecognizeGitSourceResponse,
  recognizeGitSkillSource,
} from '@/lib/skills-v030-api';
import {
  GIT_SOURCE_EXAMPLES,
  type ParsedGitInputResult,
  type ParsedGitSourceKind,
  parseSkillGitInput,
} from './skill-add-helpers';

function mapBackendKind(kind: string | null | undefined): ParsedGitSourceKind {
  if (kind === 'owner_repo') return 'owner_repo';
  if (kind === 'github_repo') return 'github_repo';
  if (kind === 'github_subdir') return 'github_subpath';
  if (kind === 'github_skill_md') return 'github_skill_md';
  return 'git_url';
}

/** Convert backend `RecognizeGitSourceResponse` into `ParsedGitInputResult` */
export function mapRecognizeResponseToParsedGit(
  res: RecognizeGitSourceResponse,
  rawSource: string,
): ParsedGitInputResult {
  if (!res.valid) {
    const reason =
      res.errorCode === 'empty_source'
        ? 'empty'
        : res.errorCode === 'whitespace_in_url'
          ? 'whitespace'
          : 'unsupported';
    return res.errorCode
      ? { valid: false, reason, errorCode: res.errorCode }
      : { valid: false, reason };
  }
  const repoDisplay =
    res.owner && res.repo
      ? `${res.owner}/${res.repo}`
      : (res.repoUrl ?? res.canonicalRef ?? rawSource.trim());
  return {
    valid: true,
    kind: mapBackendKind(res.kind),
    normalizedSource: res.canonicalRef || rawSource.trim(),
    repoDisplay,
    owner: res.owner ?? undefined,
    repo: res.repo ?? undefined,
    branch: res.branchHint ?? undefined,
    subpath: res.subpathHint ?? undefined,
  };
}

export interface UseGitSourceRecognizeOptions {
  open: boolean;
  active: boolean;
  gitSource: string;
  hasInspection: boolean;
  autoInspectDelayMs: number;
  onInspectSource: (normalizedSource: string) => Promise<void> | void;
}

/** Coordinates backend `/skills/inspect/git/recognize` with stale-response cancellation and debounced auto-preview */
export function useGitSourceRecognize({
  open,
  active,
  gitSource,
  hasInspection,
  autoInspectDelayMs,
  onInspectSource,
}: UseGitSourceRecognizeOptions) {
  const localParsed = useMemo(() => parseSkillGitInput(gitSource), [gitSource]);
  const [backendResult, setBackendResult] = useState<{
    raw: string;
    parsed: ParsedGitInputResult;
    examples: readonly string[];
  } | null>(null);

  const guardRef = useRef(createLatestRequestGuard());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onInspectRef = useRef(onInspectSource);
  onInspectRef.current = onInspectSource;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    clearTimer();
    guardRef.current.cancel();
  }, [clearTimer]);

  const recognizeNow = useCallback(async (raw: string): Promise<ParsedGitInputResult | null> => {
    const trimmed = raw.trim();
    if (!trimmed) return { valid: false, reason: 'empty' };
    try {
      const res = await guardRef.current.run((signal) =>
        recognizeGitSkillSource({ source: trimmed }, signal),
      );
      if (res.stale) return null;
      const parsed = mapRecognizeResponseToParsedGit(res.data, trimmed);
      setBackendResult({
        raw: trimmed,
        parsed,
        examples: res.data.examples.length > 0 ? res.data.examples : GIT_SOURCE_EXAMPLES,
      });
      return parsed;
    } catch {
      return parseSkillGitInput(trimmed);
    }
  }, []);

  useEffect(() => {
    clearTimer();
    const trimmed = gitSource.trim();
    if (!open || !active || hasInspection || !trimmed) {
      if (!trimmed) setBackendResult(null);
      guardRef.current.cancel();
      return;
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void recognizeNow(trimmed).then((parsed) => {
        if (parsed?.valid) {
          void onInspectRef.current(parsed.normalizedSource);
        }
      });
    }, autoInspectDelayMs);

    return () => {
      clearTimer();
      guardRef.current.cancel();
    };
  }, [open, active, hasInspection, gitSource, autoInspectDelayMs, clearTimer, recognizeNow]);

  const trimmed = gitSource.trim();
  const matchedBackend = backendResult && backendResult.raw === trimmed ? backendResult : null;
  const parsedGit = matchedBackend ? matchedBackend.parsed : localParsed;
  const gitExamples = matchedBackend ? matchedBackend.examples : GIT_SOURCE_EXAMPLES;

  const inspectManual = useCallback(async () => {
    clearTimer();
    const recognized = await recognizeNow(gitSource);
    if (recognized?.valid) {
      await onInspectRef.current(recognized.normalizedSource);
    }
  }, [clearTimer, gitSource, recognizeNow]);

  return {
    parsedGit,
    gitExamples,
    cancel,
    inspectManual,
  };
}
