import {
  CaretDown,
  CaretRight,
  FileArchive,
  FolderOpen,
  GitBranch,
  MagnifyingGlass,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';
import { isTauriDesktop } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import {
  type BlankSkillValidationResult,
  classifyDroppedLocalSource,
  type DroppedLocalClassification,
  formatGitInputError,
  GIT_SOURCE_EXAMPLES,
  type ParsedGitInputResult,
} from './skill-add-helpers';
import { classifyDroppedDesktopPaths, subscribeDesktopSkillDrop } from './skill-desktop-drop';

const META_INK_CLS = 'text-[0.71875rem] text-ink-3';
const SMALL_BADGE_CLS = 'h-5 rounded-[5px] px-1.5 text-[0.6875rem]';

export interface BlankFormState {
  dirName: string;
  dirNameTouched: boolean;
  displayName: string;
  description: string;
  tags: string;
}

export const INITIAL_BLANK_FORM: BlankFormState = {
  dirName: '',
  dirNameTouched: false,
  displayName: '',
  description: '',
  tags: '',
};

export interface SkillAddGitPaneProps {
  gitSource: string;
  parsedGit: ParsedGitInputResult;
  gitExamples?: readonly string[];
  inspecting: boolean;
  onChangeGitSource: (value: string) => void;
  onInspectGit: () => void;
}

/** Git repository input pane with auto-recognition summary, branch/path chips, and valid examples. */
export function SkillAddGitPane({
  gitSource,
  parsedGit,
  gitExamples = GIT_SOURCE_EXAMPLES,
  inspecting,
  onChangeGitSource,
  onInspectGit,
}: SkillAddGitPaneProps) {
  const { t } = useI18n();
  const hasInput = gitSource.trim().length > 0;

  const recognizedSummary = (() => {
    if (!parsedGit.valid) return null;
    if (parsedGit.kind === 'github_skill_md' && parsedGit.branch) {
      return t('skills.add.gitAutoRecognizedSkillFile', {
        subpath: parsedGit.subpath || '.',
        branch: parsedGit.branch,
      });
    }
    if (parsedGit.kind === 'github_subpath' && parsedGit.branch && parsedGit.subpath) {
      return t('skills.add.gitAutoRecognizedSubpath', {
        subpath: parsedGit.subpath,
        branch: parsedGit.branch,
      });
    }
    if (parsedGit.kind === 'owner_repo') {
      return t('skills.add.gitAutoRecognizedShort', { repo: parsedGit.repoDisplay });
    }
    if (parsedGit.kind === 'github_repo') {
      return t('skills.add.gitAutoRecognizedRepo', { repo: parsedGit.repoDisplay });
    }
    return t('skills.add.gitAutoRecognizedUrl');
  })();

  return (
    <div data-add-git-pane="true" className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="add-git-source">{t('skills.add.gitLabel')}</Label>
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            id="add-git-source"
            value={gitSource}
            disabled={inspecting}
            error={hasInput && !parsedGit.valid}
            data-add-git-input="true"
            placeholder={t('skills.add.gitPlaceholder')}
            onChange={(e) => onChangeGitSource(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                onInspectGit();
              }
            }}
            className="min-w-0 flex-1 font-mono"
          />
          <Button
            type="button"
            size="sm"
            disabled={!parsedGit.valid || inspecting}
            data-add-git-inspect="true"
            onClick={onInspectGit}
            className="shrink-0 whitespace-nowrap"
          >
            <MagnifyingGlass className="size-3.5" />
            <span>
              {inspecting ? t('skills.add.inspectingBtn') : t('skills.add.gitInspectBtn')}
            </span>
          </Button>
        </div>
      </div>

      {parsedGit.valid ? (
        <div
          data-add-git-parsed="true"
          data-add-git-kind={parsedGit.kind}
          className="space-y-1.5 rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[0.75rem] text-foreground">
            <GitBranch className="size-3.5 shrink-0 text-ink-2" />
            <span className="font-medium">{recognizedSummary}</span>
          </div>
          {parsedGit.branch || parsedGit.subpath ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {parsedGit.branch ? (
                <Badge
                  variant="secondary"
                  data-add-git-branch={parsedGit.branch}
                  className={`${SMALL_BADGE_CLS} font-mono`}
                >
                  {t('skills.add.gitBranchChip', { branch: parsedGit.branch })}
                </Badge>
              ) : null}
              {parsedGit.subpath ? (
                <Badge
                  variant="outline"
                  data-add-git-subpath={parsedGit.subpath}
                  className={`${SMALL_BADGE_CLS} font-mono`}
                >
                  {t('skills.add.gitSubpathChip', { subpath: parsedGit.subpath })}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : hasInput ? (
        <div
          role="alert"
          data-add-git-invalid="true"
          className="space-y-2 rounded-[8px] border border-destructive/30 bg-destructive/5 px-3 py-2.5"
        >
          <div className="flex items-center gap-1.5 text-[0.75rem] font-medium text-destructive">
            <WarningCircle className="size-3.5 shrink-0" />
            <span>{formatGitInputError(parsedGit, t)}</span>
          </div>
          <div data-add-git-examples="true" className="space-y-1">
            <div className="text-[0.6875rem] text-ink-3">{t('skills.add.gitExamplesTitle')}</div>
            <div className="flex flex-col gap-1">
              {gitExamples.map((example) => (
                <button
                  key={example}
                  type="button"
                  data-add-git-example={example}
                  onClick={() => onChangeGitSource(example)}
                  className="truncate rounded-[5px] px-1.5 py-0.5 text-left font-mono text-[0.71875rem] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <p className={META_INK_CLS}>{t('skills.add.gitHint')}</p>
      )}
    </div>
  );
}

export interface SkillAddLocalPaneProps {
  localDirPath: string;
  inspecting: boolean;
  picking: boolean;
  archiveInputRef: React.RefObject<HTMLInputElement | null>;
  onChangeLocalDirPath: (value: string) => void;
  onChooseFolder: () => void;
  onChooseArchive: () => void;
  onInspectLocalDir: (dirPath: string) => void;
  onArchiveFileSelected: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onDroppedSource: (result: DroppedLocalClassification) => void;
}

/** Unified local drag-and-drop, native picker, and manual path pane with automatic preview. */
export function SkillAddLocalPane({
  localDirPath,
  inspecting,
  picking,
  archiveInputRef,
  onChangeLocalDirPath,
  onChooseFolder,
  onChooseArchive,
  onInspectLocalDir,
  onArchiveFileSelected,
  onDroppedSource,
}: SkillAddLocalPaneProps) {
  const { t } = useI18n();
  const [dragActive, setDragActive] = useState(false);
  const dropDisabledRef = useRef(inspecting || picking);
  dropDisabledRef.current = inspecting || picking;
  const onDroppedSourceRef = useRef(onDroppedSource);
  onDroppedSourceRef.current = onDroppedSource;
  const desktopDropActiveRef = useRef(false);

  useEffect(() => {
    if (inspecting || picking) {
      setDragActive(false);
    }
  }, [inspecting, picking]);

  useEffect(() => {
    const { active, unsubscribe } = subscribeDesktopSkillDrop((event) => {
      if (dropDisabledRef.current) {
        setDragActive(false);
        return;
      }
      if (event.type === 'enter' || event.type === 'over') {
        setDragActive(true);
        return;
      }
      if (event.type === 'leave') {
        setDragActive(false);
        return;
      }
      setDragActive(false);
      onDroppedSourceRef.current(classifyDroppedDesktopPaths(event.paths));
    });
    desktopDropActiveRef.current = active;
    return () => {
      desktopDropActiveRef.current = false;
      setDragActive(false);
      unsubscribe();
    };
  }, []);

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!inspecting && !picking && !dragActive) {
      setDragActive(true);
    }
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (inspecting || picking || desktopDropActiveRef.current) return;
    onDroppedSource(classifyDroppedLocalSource(event.dataTransfer));
  };

  return (
    <div data-add-local-pane="true" className="space-y-3">
      <div
        data-add-local-dropzone="true"
        data-drag-active={dragActive ? 'true' : 'false'}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="zv-skill-dropzone flex flex-col items-center justify-center gap-2.5 rounded-[10px] border border-dashed border-border-strong bg-card-subtle/60 px-4 py-5 text-center"
      >
        <div className="grid size-9 place-items-center rounded-[8px] border border-border bg-card text-ink-2">
          <UploadSimple className="size-4.5" />
        </div>
        <div className="space-y-0.5">
          <div className="text-[0.8125rem] font-medium text-foreground">
            {dragActive ? t('skills.add.localDropActive') : t('skills.add.localDropTitle')}
          </div>
          <p className={META_INK_CLS}>{t('skills.add.localDropHint')}</p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
          {isTauriDesktop() ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={inspecting || picking}
              data-add-pick-folder="true"
              onClick={onChooseFolder}
            >
              <FolderOpen className="size-3.5" />
              <span>{t('skills.common.chooseFolder')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={inspecting || picking}
            data-add-pick-archive="true"
            onClick={onChooseArchive}
          >
            <FileArchive className="size-3.5" />
            <span>{t('skills.add.chooseArchiveBtn')}</span>
          </Button>
          <input
            ref={archiveInputRef}
            type="file"
            accept=".zip,.skill"
            className="hidden"
            onChange={onArchiveFileSelected}
          />
        </div>
      </div>

      <div className="space-y-1.5 rounded-[8px] border border-border bg-card-subtle/40 p-3">
        <Label htmlFor="add-local-dir-input" className="text-[0.75rem] text-ink-2">
          {t('skills.add.localManualPathToggle')}
        </Label>
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            id="add-local-dir-input"
            value={localDirPath}
            disabled={inspecting}
            data-add-local-path-input="true"
            placeholder={t('skills.add.localDirPlaceholder')}
            onChange={(e) => onChangeLocalDirPath(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                onInspectLocalDir(localDirPath);
              }
            }}
            className="h-8 min-w-0 flex-1 font-mono text-[0.75rem]"
          />
          <Button
            type="button"
            size="xs"
            disabled={!localDirPath.trim() || inspecting || picking}
            data-add-inspect-folder="true"
            onClick={() => onInspectLocalDir(localDirPath)}
            className="shrink-0 whitespace-nowrap"
          >
            <MagnifyingGlass className="size-3.5" />
            <span>
              {inspecting ? t('skills.add.inspectingBtn') : t('skills.add.inspectFolderBtn')}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface SkillAddBlankPaneProps {
  blankForm: BlankFormState;
  blankMoreOpen: boolean;
  validation: BlankSkillValidationResult;
  onChangeBlankForm: (patch: Partial<BlankFormState>) => void;
  onToggleMore: () => void;
}

/** Name-first blank skill creation pane with automatic folder slugging and live duplicate checks. */
export function SkillAddBlankPane({
  blankForm,
  blankMoreOpen,
  validation,
  onChangeBlankForm,
  onToggleMore,
}: SkillAddBlankPaneProps) {
  const { t } = useI18n();
  const hasValidationError = Boolean(validation.errorMessage);

  return (
    <div data-add-blank-pane="true" className="space-y-3">
      <div className="space-y-1">
        <Label required htmlFor="add-blank-display">
          {t('skills.add.blankNameLabel')}
        </Label>
        <Input
          id="add-blank-display"
          value={blankForm.displayName}
          data-add-blank-display="true"
          placeholder={t('skills.add.blankNamePlaceholder')}
          onChange={(e) => onChangeBlankForm({ displayName: e.target.value })}
        />
      </div>

      <div className="space-y-1">
        <Label htmlFor="add-blank-desc">{t('skills.add.blankDescLabel')}</Label>
        <Input
          id="add-blank-desc"
          value={blankForm.description}
          data-add-blank-desc="true"
          placeholder={t('skills.add.blankDescPlaceholder')}
          onChange={(e) => onChangeBlankForm({ description: e.target.value })}
        />
      </div>

      <div
        data-add-blank-location-preview="true"
        className={cn(
          'space-y-1 rounded-[8px] border px-3 py-2 text-[0.71875rem]',
          hasValidationError
            ? 'border-destructive/40 bg-destructive/5 text-destructive'
            : 'border-border bg-card-subtle/60 text-ink-2',
        )}
      >
        <div className="flex items-center gap-1.5">
          <FolderOpen className="size-3.5 shrink-0 text-ink-3" />
          <span className="truncate font-mono">
            {t('skills.add.blankLocationPreview', { path: validation.previewPath })}
          </span>
        </div>
        {validation.errorMessage ? (
          <p
            role="alert"
            data-add-blank-validation-error="true"
            data-add-blank-needs-manual-dir={validation.needsManualDirName ? 'true' : undefined}
            className="text-[0.71875rem]"
          >
            {validation.errorMessage}
          </p>
        ) : (
          <p className={META_INK_CLS}>{t('skills.add.blankDirAutoHint')}</p>
        )}
      </div>

      <div className="pt-0.5">
        <button
          type="button"
          aria-expanded={blankMoreOpen}
          data-add-blank-more-toggle="true"
          onClick={onToggleMore}
          className="inline-flex items-center gap-1 rounded-[5px] py-0.5 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
        >
          {blankMoreOpen ? (
            <CaretDown className="size-3.5 text-ink-3" />
          ) : (
            <CaretRight className="size-3.5 text-ink-3" />
          )}
          <span>{t('skills.add.blankAdvancedToggle')}</span>
        </button>

        {blankMoreOpen ? (
          <div
            data-add-blank-more-panel="true"
            className="mt-2 grid grid-cols-1 gap-2.5 rounded-[8px] border border-border bg-card-subtle/50 p-3 sm:grid-cols-2"
          >
            <div className="space-y-1">
              <Label htmlFor="add-blank-dirname">{t('skills.add.blankDirLabel')}</Label>
              <Input
                id="add-blank-dirname"
                value={blankForm.dirNameTouched ? blankForm.dirName : validation.effectiveDirName}
                error={hasValidationError}
                data-add-blank-dir="true"
                placeholder={t('skills.add.blankDirPlaceholder')}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  onChangeBlankForm({
                    dirName: nextVal,
                    dirNameTouched: nextVal.trim().length > 0,
                  });
                }}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="add-blank-tags">{t('skills.add.blankTagsLabel')}</Label>
              <Input
                id="add-blank-tags"
                value={blankForm.tags}
                onChange={(e) => onChangeBlankForm({ tags: e.target.value })}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
