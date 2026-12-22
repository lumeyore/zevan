import type { Dispatch, SetStateAction } from 'react';
import { ApiError } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import { createSkillFile, readSkillFile, saveSkillFile } from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import type { LoadedFileState } from './use-skill-detail-loader';

export interface SkillFileReplacement {
  type: 'replaceFile';
  path: string;
  content: string;
  observedHash: string;
}

interface SkillFileEditorOptions {
  skillId: string | null;
  activeFilePath: string | null;
  activeFile: LoadedFileState | null;
  activeFileChanged: boolean;
  saving: boolean;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setLoadedFile: Dispatch<SetStateAction<LoadedFileState | null>>;
  setActiveFilePath: Dispatch<SetStateAction<string | null>>;
  refreshDetail: () => Promise<void>;
  onConflict: (replacement: SkillFileReplacement) => void;
  externalDirPath?: string | null;
  saveExternalFile?: (dirPath: string, relPath: string, content: string) => Promise<unknown>;
  refreshExternal?: () => Promise<void>;
}

/**
 * Saves editor drafts against the loaded bytes and renews confirmation after conflicts.
 * @param options Loaded file state and mutation callbacks
 * @returns Conditional save and create actions for the library workbench
 */
export function useSkillFileEditor({
  skillId,
  activeFilePath,
  activeFile,
  activeFileChanged,
  saving,
  setSaving,
  setLoadedFile,
  setActiveFilePath,
  refreshDetail,
  onConflict,
  externalDirPath,
  saveExternalFile,
  refreshExternal,
}: SkillFileEditorOptions) {
  const { t } = useI18n();

  /**
   * Reads the latest editable bytes before requesting another replacement confirmation.
   * @param id Library skill identifier
   * @param path Relative file path
   * @param content Draft awaiting confirmation
   * @returns Completion of the renewed confirmation or unavailable-file notice
   */
  const confirmLatestFile = async (id: string, path: string, content: string) => {
    try {
      const file = await readSkillFile(id, path);
      if (file.editHash) {
        onConflict({ type: 'replaceFile', path, content, observedHash: file.editHash });
        return;
      }
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
    }
    appToast.error(t('skills.library.actionFailed'), t('skills.detail.fileUnavailableDesc'));
  };

  /**
   * Writes the submitted draft only while the loaded or confirmed byte digest still matches.
   * @param path Relative file path
   * @param content Submitted draft
   * @param expectedEditHash Digest of the loaded or confirmed bytes
   * @returns Mutation result, or undefined while saving is unavailable
   */
  const saveFile = (path: string, content: string, expectedEditHash: string) => {
    if (!skillId || saving) return;
    return runSkillTaskWithToast(
      t('skills.library.actionFailed'),
      async () => {
        let res: Awaited<ReturnType<typeof saveSkillFile>>;
        try {
          res = await saveSkillFile(skillId, { path, content, expectedEditHash });
        } catch (err) {
          if (!(err instanceof ApiError) || err.status !== 409) throw err;
          await confirmLatestFile(skillId, path, content);
          return;
        }
        const { contentHash, editHash } = res.file;
        setLoadedFile((previous) =>
          previous?.path === path ? { path, content, contentHash, editHash } : previous,
        );
        await refreshDetail();
        appToast.success(
          t('skills.detail.fileSavedToast', { path }),
          res.staleInstallCount > 0
            ? t('skills.detail.fileSavedStaleDesc', { count: res.staleInstallCount })
            : t('skills.toast.reloadHint'),
        );
      },
      setSaving,
    );
  };

  /**
   * Requests confirmation for an observed change or saves against the editor's loaded digest.
   * @param path Relative file path
   * @param content Current editor draft
   * @returns Mutation result, or undefined when the file has no loaded edit digest
   */
  const handleSaveFile = (path: string, content: string) => {
    if (!skillId || path !== activeFilePath || !activeFile?.editHash) return;
    if (activeFileChanged) {
      return runSkillTaskWithToast(
        t('skills.library.actionFailed'),
        () => confirmLatestFile(skillId, path, content),
        setSaving,
      );
    }
    return saveFile(path, content, activeFile.editHash);
  };

  /**
   * Creates a new file and loads the committed bytes as the editor's next baseline.
   * @param path Relative path for the new file
   * @returns Creation result, or false when no library skill is selected
   */
  const handleCreateFile = (path: string) => {
    if (!skillId) return false;
    return runSkillTaskWithToast(t('skills.library.actionFailed'), async () => {
      const initialText = path.endsWith('.md') ? `# ${path}\n\n` : '';
      const { file } = await createSkillFile(skillId, path, initialText);
      setActiveFilePath(path);
      setLoadedFile({
        path,
        content: initialText,
        contentHash: file.contentHash,
        editHash: file.editHash,
      });
      await refreshDetail();
      appToast.success(t('skills.detail.fileCreatedToast', { path }));
    });
  };

  /**
   * Writes an external unmanaged skill file and refreshes cached file state when supported.
   * @param path Relative file path inside the external directory
   * @param content Current editor draft
   * @returns True when the external write succeeded
   */
  const handleSaveExternalFile = async (path: string, content: string): Promise<boolean> => {
    if (!externalDirPath || !saveExternalFile || saving) return false;
    return runSkillTaskWithToast(
      t('common.operationFailed'),
      async () => {
        const saved = await saveExternalFile(externalDirPath, path, content);
        const rawHash =
          saved && typeof saved === 'object' ? Reflect.get(saved, 'contentHash') : undefined;
        const contentHash = typeof rawHash === 'string' ? rawHash : undefined;
        setLoadedFile((prev) => ({
          path,
          content,
          contentHash: contentHash ?? (prev?.path === path ? prev.contentHash : undefined),
          loadError: null,
        }));
        await refreshExternal?.();
        appToast.success(t('skills.detail.fileSavedToast', { path }), t('skills.toast.reloadHint'));
      },
      setSaving,
    );
  };

  return { saveFile, handleSaveFile, handleCreateFile, handleSaveExternalFile };
}
