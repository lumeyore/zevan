import type React from 'react';
import { type RefObject, useCallback, useRef, useState } from 'react';
import { getErrorMessage } from '@/lib/format';
import {
  inspectArchiveSkills,
  inspectLocalSkills,
  isTauriDesktop,
  pickSkillArchive,
  pickSkillDirectory,
  type SkillImportInspectionDto,
} from '@/lib/skills-api';
import type { MessageKey } from '@/locales/types';
import type { DroppedLocalClassification } from './skill-add-helpers';
import { readFileAsBase64 } from './skill-helpers';

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export interface UseLocalSkillImportOptions {
  localDirPath: string;
  setLocalDirPath: (path: string) => void;
  inspecting: boolean;
  openRef: RefObject<boolean>;
  inspectSeqRef: RefObject<number>;
  isMounted: () => boolean;
  setSourceError: (msg: string | null) => void;
  runInspect: (loader: () => Promise<SkillImportInspectionDto>) => Promise<void>;
  t: (key: MessageKey) => string;
}

/** Manages native folder/archive pickers, browser archive uploads, and drag-and-drop inspection. */
export function useLocalSkillImport({
  localDirPath,
  setLocalDirPath,
  inspecting,
  openRef,
  inspectSeqRef,
  isMounted,
  setSourceError,
  runInspect,
  t,
}: UseLocalSkillImportOptions) {
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  const resetPicking = useCallback(() => {
    pickingRef.current = false;
    setPicking(false);
  }, []);

  const handleInspectLocalDir = (dirPath: string) => {
    const trimmed = dirPath.trim();
    if (!trimmed || inspecting) return;
    void runInspect(() => inspectLocalSkills({ path: trimmed }));
  };

  const runNativePicker = async (
    picker: () => Promise<string | null>,
    onPicked: (picked: string) => Promise<void> | void,
  ): Promise<boolean> => {
    if (!isTauriDesktop()) return false;
    if (inspecting || pickingRef.current) return true;
    const seq = inspectSeqRef.current;
    pickingRef.current = true;
    setPicking(true);
    setSourceError(null);
    let picked: string | null = null;
    try {
      picked = await picker();
    } catch (err) {
      if (isMounted() && openRef.current && seq === inspectSeqRef.current) {
        setSourceError(getErrorMessage(err));
      }
      return true;
    } finally {
      if (seq === inspectSeqRef.current) {
        pickingRef.current = false;
        if (isMounted()) setPicking(false);
      }
    }
    const clean = picked?.trim();
    if (clean && isMounted() && openRef.current && seq === inspectSeqRef.current) {
      await onPicked(clean);
    }
    return true;
  };

  const handleChooseFolder = async () => {
    const handled = await runNativePicker(
      () => pickSkillDirectory(localDirPath || undefined),
      async (picked) => {
        setLocalDirPath(picked);
        await runInspect(() => inspectLocalSkills({ path: picked }));
      },
    );
    if (!handled && !inspecting && localDirPath.trim()) {
      handleInspectLocalDir(localDirPath);
    }
  };

  const handleChooseArchive = async () => {
    const handled = await runNativePicker(pickSkillArchive, (picked) =>
      runInspect(() => inspectArchiveSkills({ path: picked })),
    );
    if (!handled && !inspecting) {
      archiveInputRef.current?.click();
    }
  };

  const inspectArchiveBrowserFile = async (file: File) => {
    if (inspecting) return;
    if (file.size > MAX_ARCHIVE_BYTES) {
      setSourceError(t('skills.add.archiveTooLargeError'));
      return;
    }
    await runInspect(async () =>
      inspectArchiveSkills({
        fileName: file.name,
        contentBase64: await readFileAsBase64(file),
      }),
    );
  };

  const handleArchiveFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await inspectArchiveBrowserFile(file);
  };

  const handleDroppedLocalSource = (dropped: DroppedLocalClassification) => {
    setSourceError(null);
    if (dropped.kind === 'archive-file') {
      void inspectArchiveBrowserFile(dropped.file);
      return;
    }
    if (dropped.kind === 'archive-path') {
      void runInspect(() => inspectArchiveSkills({ path: dropped.path }));
      return;
    }
    if (dropped.kind === 'directory-path') {
      setLocalDirPath(dropped.path);
      void runInspect(() => inspectLocalSkills({ path: dropped.path }));
      return;
    }
    setSourceError(
      t(
        dropped.kind === 'folder-browser-unsupported'
          ? 'skills.add.localDropFolderDesktopHint'
          : 'skills.add.localUnsupportedDrop',
      ),
    );
  };

  return {
    picking,
    archiveInputRef,
    resetPicking,
    handleInspectLocalDir,
    handleChooseFolder,
    handleChooseArchive,
    handleArchiveFileSelected,
    handleDroppedLocalSource,
  };
}
