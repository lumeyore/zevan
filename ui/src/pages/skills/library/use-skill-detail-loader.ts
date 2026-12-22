import { useCallback, useEffect, useRef, useState } from 'react';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import {
  fetchSkillDetail,
  listSkillClients,
  listSkills,
  listSkillTags,
  listUnmanagedSkillFiles,
  readSkillFile,
  readUnmanagedSkillFile,
  type SkillClientDto,
  type SkillDetailResponse,
  type SkillFileNodeDto,
  type SkillSummaryDto,
  type SkillTagWithCountDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { resolveNextSkillFilePath } from './skill-helpers';

export interface LoadedFileState {
  path: string;
  content: string;
  contentHash?: string;
  editHash?: string | null;
  isBinary?: boolean;
  isTooLarge?: boolean;
  loadError?: string | null;
}

export interface UseSkillDetailLoaderOptions {
  isExternal: boolean;
  librarySkillId: string | null;
  externalDirPath: string | null;
  externalDirName?: string | null;
  refreshTrigger: number;
  preserveActiveFile: boolean;
}

function normalizeSkillRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** Coordinates non-destructive detail, target, external tree, and active file content loading. */
export function useSkillDetailLoader({
  isExternal,
  librarySkillId,
  externalDirPath,
  externalDirName,
  refreshTrigger,
  preserveActiveFile,
}: UseSkillDetailLoaderOptions) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const [detail, setDetail] = useState<SkillDetailResponse | null>(null);
  const [targets, setTargets] = useState<SkillClientDto[]>([]);
  const [allTags, setAllTags] = useState<SkillTagWithCountDto[]>([]);
  const [externalFiles, setExternalFiles] = useState<SkillFileNodeDto[]>([]);
  const [externalTotalSizeBytes, setExternalTotalSizeBytes] = useState<number | null>(null);
  const [matchedLibrarySkill, setMatchedLibrarySkill] = useState<SkillSummaryDto | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [loadedFile, setLoadedFile] = useState<LoadedFileState | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const loadedFileRef = useRef(loadedFile);
  loadedFileRef.current = loadedFile;

  const isMounted = useIsMounted();
  const detailSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const lastRefreshRef = useRef(refreshTrigger);

  const applyLoadFailure = useCallback(
    (seq: number, err: unknown) => {
      if (!isMounted() || seq !== detailSeqRef.current) return false;
      const msg = getErrorMessage(err);
      setLoadError(msg);
      setLoaded(true);
      appToast.error(tRef.current('skills.detail.loadFailed'), msg);
      return true;
    },
    [isMounted],
  );

  const loadLibraryDetail = useCallback(async (): Promise<SkillDetailResponse | null> => {
    if (!librarySkillId) return null;
    const seq = ++detailSeqRef.current;
    try {
      const [detailRes, clientsRes, tagsRes] = await Promise.all([
        fetchSkillDetail(librarySkillId),
        listSkillClients(),
        listSkillTags(),
      ]);
      if (!isMounted() || seq !== detailSeqRef.current) return null;
      setDetail(detailRes);
      setTargets(clientsRes.targets);
      setAllTags(tagsRes.tags);
      setLoadError(null);
      setLoaded(true);
      return detailRes;
    } catch (err) {
      applyLoadFailure(seq, err);
      return null;
    }
  }, [applyLoadFailure, isMounted, librarySkillId]);

  const loadExternalFiles = useCallback(async () => {
    if (!externalDirPath) return;
    const seq = ++detailSeqRef.current;
    const normalizedDirName = externalDirName?.trim().toLowerCase() ?? '';
    const fetchMatchedLibrary =
      normalizedDirName && typeof listSkills === 'function'
        ? listSkills().catch(() => null)
        : Promise.resolve(null);
    try {
      const [res, libraryRes] = await Promise.all([
        listUnmanagedSkillFiles(externalDirPath),
        fetchMatchedLibrary,
      ]);
      if (!isMounted() || seq !== detailSeqRef.current) return;
      const matched =
        libraryRes?.skills?.find((s) => s.dirName.trim().toLowerCase() === normalizedDirName) ??
        null;
      setMatchedLibrarySkill(matched);
      setExternalFiles(res.files);
      setExternalTotalSizeBytes(typeof res.totalSizeBytes === 'number' ? res.totalSizeBytes : null);
      setLoadError(null);
      setLoaded(true);
    } catch (err) {
      applyLoadFailure(seq, err);
    }
  }, [applyLoadFailure, externalDirName, externalDirPath, isMounted]);

  const reloadCurrent = useCallback(async () => {
    if (isExternal) {
      await loadExternalFiles();
    } else {
      await loadLibraryDetail();
    }
  }, [isExternal, loadExternalFiles, loadLibraryDetail]);

  useEffect(() => {
    setLoaded(false);
    setLoadError(null);
    setLoadedFile(null);
    setActiveFilePath(null);
    setExternalTotalSizeBytes(null);
    setMatchedLibrarySkill(null);
    void reloadCurrent();
  }, [reloadCurrent]);

  useEffect(() => {
    if (lastRefreshRef.current === refreshTrigger) return;
    lastRefreshRef.current = refreshTrigger;
    void reloadCurrent();
  }, [reloadCurrent, refreshTrigger]);

  const loadActiveFileContent = useCallback(
    async (filePath: string) => {
      const seq = ++fileSeqRef.current;
      setLoadingFile(true);
      try {
        const libraryFile = librarySkillId ? await readSkillFile(librarySkillId, filePath) : null;
        const res =
          libraryFile ??
          (isExternal && externalDirPath
            ? await readUnmanagedSkillFile(externalDirPath, filePath)
            : null);
        if (!isMounted() || seq !== fileSeqRef.current || !res) return;
        setLoadedFile({
          path: filePath,
          content: res.isBinary || res.isTooLarge ? '' : (res.text ?? ''),
          contentHash: res.contentHash,
          editHash: libraryFile?.editHash,
          isBinary: res.isBinary,
          isTooLarge: res.isTooLarge,
          loadError: null,
        });
      } catch (err) {
        if (!isMounted() || seq !== fileSeqRef.current) return;
        const msg = getErrorMessage(err);
        setLoadedFile({ path: filePath, content: '', loadError: msg });
        appToast.error(tRef.current('skills.detail.loadFailed'), msg);
      } finally {
        if (isMounted() && seq === fileSeqRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [externalDirPath, isExternal, isMounted, librarySkillId],
  );

  const files = isExternal ? externalFiles : detail?.files;
  useEffect(() => {
    if (!files || preserveActiveFile) return;
    setActiveFilePath((previous) => resolveNextSkillFilePath(files, previous));
  }, [files, preserveActiveFile]);

  const activeNode = files?.find((file) => normalizeSkillRelPath(file.relPath) === activeFilePath);
  const activeFileHash = activeNode?.contentHash ?? null;
  const activeLoaded = loadedFile?.path === activeFilePath ? loadedFile : null;
  const activeFileChanged =
    activeLoaded?.contentHash !== undefined && activeLoaded.contentHash !== activeFileHash;
  useEffect(() => {
    if (preserveActiveFile) {
      fileSeqRef.current += 1;
      setLoadingFile(false);
      return;
    }
    if (!activeFilePath) {
      fileSeqRef.current += 1;
      setLoadedFile(null);
      setLoadingFile(false);
      return;
    }
    if (!activeNode) return;
    const previous = loadedFileRef.current;
    if (
      previous?.path === activeFilePath &&
      !previous.loadError &&
      previous.contentHash !== undefined &&
      previous.contentHash === activeNode.contentHash
    ) {
      return;
    }
    void loadActiveFileContent(activeFilePath);
  }, [activeFilePath, activeNode, loadActiveFileContent, preserveActiveFile]);

  return {
    detail,
    targets,
    allTags,
    externalFiles,
    externalTotalSizeBytes,
    matchedLibrarySkill,
    loaded,
    loadError,
    activeFilePath,
    setActiveFilePath,
    loadedFile,
    setLoadedFile,
    loadingFile,
    activeFileChanged,
    loadLibraryDetail,
    reloadCurrent,
    loadActiveFileContent,
  };
}
