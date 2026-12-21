import {
  CaretRight,
  FileCode,
  FileText,
  FolderOpen,
  FolderSimple,
  Plus,
  Trash,
} from '@phosphor-icons/react';
import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SlidingSegmentThumb } from '@/components/motion/tab-motion';
import {
  buildSkillFileTree,
  clampTreeWidth,
  collectFlatEntries,
  formatSkillBytes,
  getAncestorDirs,
  isBinaryContent,
  isMarkdownPath,
  normalizeNewFilePath,
  normalizeSkillPath,
  resolveSkillTreeTotalBytes,
  type SkillTreeNode,
  syncTreeWidthStorage,
  TREE_WIDTH,
} from '@/components/skills/skill-file-tree';
import { SkillMarkdownPreview } from '@/components/skills/skill-markdown-preview';
import type { SkillFileEntry } from '@/components/skills/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';

export { buildSkillFileTree };

export interface SkillFileWorkbenchProps {
  /** Flat or nested entries belonging to the skill directory. */
  files: readonly SkillFileEntry[];
  /** Total directory size in bytes supplied by backend file listing endpoints. */
  totalSizeBytes?: number;
  /** Currently active file path relative to the skill root. */
  activeFilePath: string | null;
  /** File content for the active path when not embedded on `files` entries. */
  activeFileContent?: string;
  /** Explicit binary flag for the loaded active file when supplied by backend. */
  activeFileIsBinary?: boolean;
  /** Explicit oversized (> 1 MiB) flag for the loaded active file. */
  activeFileIsTooLarge?: boolean;
  /** Read-only error message when loading the active file failed. */
  activeFileLoadError?: string | null;
  /** Retries loading the active file after a read error. */
  onRetryLoadFile?: () => void;
  /** Hides write controls (`+ New file`, edit toggle, save, revert, dirty indicator). */
  readOnly?: boolean;
  /** Enables `+ New file` creation control when `readOnly` is false. Defaults to `true`. */
  allowCreateFile?: boolean;
  /** External loading state while reading file content. */
  loadingContent?: boolean;
  /** External saving state while writing edits to disk. */
  saving?: boolean;
  /** Invoked when selecting a file from the directory tree. */
  onSelectFile: (path: string) => void;
  /** Invoked when saving edits for the active file. */
  onSaveFile?: (path: string, content: string) => Promise<boolean> | Promise<void> | void;
  /** Invoked when creating a new file in the skill directory. */
  onCreateFile?: (path: string) => Promise<boolean> | Promise<void> | boolean | void;
  /** Invoked when deleting the active non-root file. */
  onDeleteActiveFile?: () => void;
  /** Invoked to open the skill directory externally when a file is oversized. */
  onOpenDirectory?: () => void;
  /** Invoked whenever unsaved dirty state changes. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Extra container classes. */
  className?: string;
}

const WORKBENCH_GUARD_BOX_CLS =
  'flex flex-col items-center justify-center rounded-[8px] border px-4 py-6 text-center';
const TREE_NODE_BASE_CLS =
  'flex w-full items-center gap-1.5 rounded-[6px] pr-2 py-1 text-left text-[0.75rem] transition-colors cursor-pointer';
const WORKBENCH_MODE_TABS = [
  ['preview', 'skills.files.modePreview'],
  ['edit', 'skills.files.modeEdit'],
] as const;

/** Two-pane file tree, Markdown preview, and dirty-tracked source editor workbench. */
export function SkillFileWorkbench({
  files,
  totalSizeBytes,
  activeFilePath,
  activeFileContent,
  activeFileIsBinary,
  activeFileIsTooLarge,
  activeFileLoadError,
  readOnly = false,
  allowCreateFile = true,
  loadingContent = false,
  saving = false,
  onSelectFile,
  onSaveFile,
  onCreateFile,
  onDeleteActiveFile,
  onOpenDirectory,
  onRetryLoadFile,
  onDirtyChange,
  className,
}: SkillFileWorkbenchProps) {
  const { t } = useI18n();
  const tree = useMemo(() => buildSkillFileTree(files), [files]);
  const formattedTotalSize = useMemo(() => {
    const resolvedBytes = resolveSkillTreeTotalBytes(files, totalSizeBytes);
    return resolvedBytes !== null ? formatSkillBytes(resolvedBytes) : null;
  }, [files, totalSizeBytes]);
  const { existingFilePathsLower, contentMap, entryByPath } = useMemo(() => {
    const pathsLower = new Set<string>();
    const contents = new Map<string, string>();
    const entries = new Map<string, SkillFileEntry>();
    for (const entry of collectFlatEntries(files)) {
      if (entry.isDir) continue;
      const norm = normalizeSkillPath(entry.path);
      pathsLower.add(norm.toLowerCase());
      entries.set(norm, entry);
      if (typeof entry.content === 'string') contents.set(norm, entry.content);
    }
    return { existingFilePathsLower: pathsLower, contentMap: contents, entryByPath: entries };
  }, [files]);

  const normalizedActivePath = activeFilePath ? normalizeSkillPath(activeFilePath) : null;
  const activeEntry = normalizedActivePath ? (entryByPath.get(normalizedActivePath) ?? null) : null;

  const initialContent = useMemo(() => {
    if (typeof activeFileContent === 'string') return activeFileContent;
    if (normalizedActivePath) return contentMap.get(normalizedActivePath) ?? '';
    return '';
  }, [activeFileContent, normalizedActivePath, contentMap]);

  const [editor, setEditor] = useState({
    path: normalizedActivePath,
    saved: initialContent,
    draft: null as string | null,
  });
  const sameFile = editor.path === normalizedActivePath;
  const draftContent = (sameFile ? editor.draft : null) ?? initialContent;
  if (!sameFile || editor.saved !== initialContent) {
    setEditor({
      path: normalizedActivePath,
      saved: initialContent,
      draft: sameFile && editor.draft !== initialContent ? editor.draft : null,
    });
  }
  const setDraftContent = (draft: string | null) => {
    setEditor((previous) => ({ ...previous, draft }));
  };
  const [paneMode, setPaneMode] = useState<'preview' | 'edit'>(
    isMarkdownPath(normalizedActivePath) || readOnly ? 'preview' : 'edit',
  );
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => {
    const initial = new Set(tree.filter((node) => node.isDir).map((node) => node.path));
    for (const ancestor of getAncestorDirs(normalizedActivePath)) initial.add(ancestor);
    return initial;
  });

  const [pendingAction, setPendingAction] = useState<{
    type: 'switch' | 'create';
    path: string;
  } | null>(null);
  const [creatingNewFile, setCreatingNewFile] = useState(false);
  const [newFileInput, setNewFileInput] = useState('');
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [localSaving, setLocalSaving] = useState(false);
  const [treeWidth, setTreeWidth] = useState<number>(() => syncTreeWidthStorage());
  const [resizingTree, setResizingTree] = useState(false);
  const treeWidthRef = useRef(treeWidth);
  treeWidthRef.current = treeWidth;
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  useEffect(() => {
    setPaneMode(isMarkdownPath(normalizedActivePath) || readOnly ? 'preview' : 'edit');
  }, [normalizedActivePath, readOnly]);

  useEffect(() => {
    const ancestors = getAncestorDirs(normalizedActivePath);
    if (ancestors.length === 0) return;
    setExpandedDirs((prev) => {
      if (ancestors.every((dir) => prev.has(dir))) return prev;
      const next = new Set(prev);
      for (const dir of ancestors) next.add(dir);
      return next;
    });
  }, [normalizedActivePath]);

  const effectiveSaving = saving || localSaving;
  const activeHasLoadError = Boolean(normalizedActivePath && activeFileLoadError);
  const activeIsMarkdown = isMarkdownPath(normalizedActivePath);
  const activeIsRootSkillMd = normalizedActivePath?.toLowerCase() === 'skill.md';
  const activeIsTooLarge = activeFileIsTooLarge ?? Boolean(activeEntry?.isTooLarge);
  const activeIsBinary =
    (activeFileIsBinary ?? Boolean(activeEntry?.isBinary)) || isBinaryContent(draftContent);
  const activeReadOnlyGuard = activeHasLoadError || activeIsTooLarge || activeIsBinary;
  const effectivePaneMode = readOnly ? 'preview' : activeIsMarkdown ? paneMode : 'edit';
  const canEdit = !readOnly && !activeReadOnlyGuard && Boolean(normalizedActivePath);
  const isDirty = canEdit && draftContent !== initialContent;
  const showModeTabs = activeIsMarkdown && !activeReadOnlyGuard && !readOnly;
  const showWriteActions =
    canEdit && Boolean(onSaveFile) && (effectivePaneMode === 'edit' || isDirty);
  const showEditorTextarea = canEdit && !loadingContent && effectivePaneMode === 'edit';

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const requestSelectFile = (nextPath: string) => {
    if (nextPath === normalizedActivePath) return;
    if (isDirty) {
      setPendingAction({ type: 'switch', path: nextPath });
      return;
    }
    onSelectFile(nextPath);
  };

  const closeNewFileForm = () => {
    setCreatingNewFile(false);
    setNewFileError(null);
  };

  const executeCreateFile = async (normalizedPath: string) => {
    if (readOnly || !allowCreateFile || !onCreateFile || creatingBusy) return;
    setCreatingBusy(true);
    try {
      const created = await onCreateFile(normalizedPath);
      if (created === false) return;
      closeNewFileForm();
      setNewFileInput('');
    } catch (err) {
      setNewFileError(getErrorMessage(err));
    } finally {
      setCreatingBusy(false);
    }
  };

  const handleConfirmDiscard = () => {
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    setDraftContent(null);
    if (action.type === 'switch') onSelectFile(action.path);
    else void executeCreateFile(action.path);
  };

  const handleSave = async () => {
    const savePath = activeFilePath ?? normalizedActivePath;
    if (!canEdit || !savePath || !onSaveFile || !isDirty || effectiveSaving) return;
    setLocalSaving(true);
    try {
      await onSaveFile(savePath, draftContent);
    } finally {
      setLocalSaving(false);
    }
  };

  const handleRevert = () => {
    if (readOnly || !isDirty) return;
    setDraftContent(null);
  };

  const handleCreateSubmit = async () => {
    if (readOnly || !allowCreateFile || !onCreateFile || creatingBusy) return;
    const normalized = normalizeNewFilePath(newFileInput);
    if (!normalized) {
      setNewFileError(t('skills.files.newFileInvalid'));
      return;
    }
    if (existingFilePathsLower.has(normalized.toLowerCase())) {
      setNewFileError(t('skills.files.newFileExists', { path: normalized }));
      return;
    }
    if (isDirty) {
      setPendingAction({ type: 'create', path: normalized });
      return;
    }
    await executeCreateFile(normalized);
  };

  const renderTreeNodes = (nodes: SkillTreeNode[], depth: number): React.ReactNode => {
    return nodes.map((node) => {
      const paddingLeft = 10 + Math.min(depth, 8) * 14;
      if (node.isDir) {
        const expanded = expandedDirs.has(node.path);
        const DirIcon = expanded ? FolderOpen : FolderSimple;
        return (
          <div key={node.path}>
            <button
              type="button"
              data-file-tree-dir={node.path}
              aria-expanded={expanded}
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft }}
              className={`${TREE_NODE_BASE_CLS} font-medium text-ink-2 hover:bg-surface-hover hover:text-foreground`}
            >
              <CaretRight
                className={cn(
                  'size-3 shrink-0 text-ink-3 transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
                  expanded && 'rotate-90',
                )}
              />
              <DirIcon
                className={cn('size-3.5 shrink-0', expanded ? 'text-ink-2' : 'text-ink-3')}
              />
              <span className="truncate">{node.name}</span>
            </button>
            {expanded && node.children.length > 0 && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const active = node.path === normalizedActivePath;
      const FileIcon = isMarkdownPath(node.path) ? FileText : FileCode;
      const fileEntry = entryByPath.get(node.path);
      const fileTitle =
        typeof fileEntry?.sizeBytes === 'number' &&
        Number.isFinite(fileEntry.sizeBytes) &&
        fileEntry.sizeBytes >= 0
          ? `${node.path} · ${formatSkillBytes(fileEntry.sizeBytes)}`
          : node.path;
      return (
        <button
          key={node.path}
          type="button"
          data-file-tree-file={node.path}
          title={fileTitle}
          aria-current={active ? 'page' : undefined}
          onClick={() => requestSelectFile(node.path)}
          style={{ paddingLeft: paddingLeft + 14 }}
          className={cn(
            TREE_NODE_BASE_CLS,
            active
              ? 'bg-surface-hover font-medium text-foreground'
              : 'text-ink-2 hover:bg-surface-hover/70 hover:text-foreground',
          )}
        >
          <FileIcon className="size-3.5 shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1 truncate font-mono text-[0.71875rem]">{node.name}</span>
        </button>
      );
    });
  };

  const applyTreeWidth = (nextWidth: number, persist: boolean) => {
    const clamped = clampTreeWidth(nextWidth);
    treeWidthRef.current = clamped;
    setTreeWidth(clamped);
    if (persist) syncTreeWidthStorage(clamped);
  };

  const handleTreeResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    const [startX, startW] = [e.clientX, treeWidthRef.current];
    const { userSelect, cursor } = document.body.style;
    Object.assign(document.body.style, { userSelect: 'none', cursor: 'col-resize' });
    setResizingTree(true);
    const onMove = (ev: PointerEvent) => applyTreeWidth(startW + (ev.clientX - startX), false);
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove as EventListener);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      Object.assign(document.body.style, { userSelect, cursor });
      dragCleanupRef.current = null;
    };
    const finish = () => {
      cleanup();
      setResizingTree(false);
      syncTreeWidthStorage(treeWidthRef.current);
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove as EventListener);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const handleTreeResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const w = treeWidthRef.current;
    const targets: Record<string, number> = {
      ArrowLeft: w - 16,
      ArrowRight: w + 16,
      Home: TREE_WIDTH.min,
      End: TREE_WIDTH.max,
    };
    const next = targets[e.key];
    if (next === undefined) return;
    e.preventDefault();
    applyTreeWidth(next, true);
  };

  return (
    <div
      data-skill-file-workbench="true"
      style={{ '--workbench-tree-width': `${treeWidth}px` } as React.CSSProperties}
      className={cn('flex min-h-[22rem] flex-col overflow-hidden bg-card md:flex-row', className)}
    >
      {/* Left pane: recursive file directory tree */}
      <aside
        data-workbench-tree-pane="true"
        data-tree-width={treeWidth}
        className="flex max-h-52 min-h-0 shrink-0 flex-col overflow-hidden border-b border-border bg-card-subtle/60 md:w-[var(--workbench-tree-width)] md:max-h-none md:border-r md:border-b-0"
      >
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border pl-5 pr-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[0.71875rem] font-semibold uppercase tracking-wider text-ink-3">
              {t('skills.files.treeTitle')}
            </span>
            {formattedTotalSize ? (
              <>
                <span aria-hidden="true" className="shrink-0 text-[0.6875rem] text-ink-3/60">
                  ·
                </span>
                <span
                  data-workbench-total-size="true"
                  title={formattedTotalSize}
                  className="shrink-0 font-mono text-[0.6875rem] tabular-nums text-ink-3"
                >
                  {formattedTotalSize}
                </span>
              </>
            ) : null}
          </div>
          {!readOnly && allowCreateFile && onCreateFile ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-workbench-new-file="true"
              onClick={() => {
                setCreatingNewFile((prev) => !prev);
                setNewFileError(null);
              }}
              className="h-6 shrink-0 whitespace-nowrap px-2 text-[0.6875rem]"
            >
              <Plus className="size-3" />
              <span>{t('skills.files.newFile')}</span>
            </Button>
          ) : null}
        </div>

        {!readOnly && allowCreateFile && creatingNewFile ? (
          <div className="shrink-0 space-y-1.5 border-b border-border bg-card p-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={newFileInput}
                error={Boolean(newFileError)}
                data-workbench-new-file-input="true"
                placeholder={t('skills.files.newFilePlaceholder')}
                onChange={(e) => {
                  setNewFileInput(e.target.value);
                  if (newFileError) setNewFileError(null);
                }}
                onKeyDown={(e) => {
                  if (isImeComposingEvent(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreateSubmit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeNewFileForm();
                  }
                }}
                className="h-7 px-2 font-mono text-[0.71875rem]"
              />
              <Button
                type="button"
                size="xs"
                disabled={creatingBusy}
                onClick={() => void handleCreateSubmit()}
                className="h-7 shrink-0"
              >
                {t('skills.files.newFileCreate')}
              </Button>
            </div>
            {newFileError ? (
              <p className="text-[0.6875rem] text-destructive">{newFileError}</p>
            ) : null}
          </div>
        ) : null}

        <div
          data-workbench-tree-scroll="true"
          className="min-h-0 flex-1 space-y-0.5 overflow-x-auto overflow-y-auto px-2.5 py-1.5"
        >
          {tree.length > 0 ? (
            renderTreeNodes(tree, 0)
          ) : (
            <div className="px-2 py-4 text-center text-[0.75rem] text-ink-3">
              {t('skills.files.empty')}
            </div>
          )}
        </div>
      </aside>

      {/* Desktop 4px invisible resize handle brightening to a 1px hairline on hover or drag */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('skills.files.resizeTreeAria' as MessageKey)}
        aria-valuemin={TREE_WIDTH.min}
        aria-valuemax={TREE_WIDTH.max}
        aria-valuenow={treeWidth}
        data-workbench-tree-resizer="true"
        data-resizing={resizingTree ? 'true' : undefined}
        onPointerDown={handleTreeResizeStart}
        onDoubleClick={() => applyTreeWidth(TREE_WIDTH.def, true)}
        onKeyDown={handleTreeResizeKeyDown}
        className="group/resizer relative z-10 -mx-[2px] hidden w-1 shrink-0 cursor-col-resize touch-none select-none items-stretch justify-center focus-visible:outline-none md:flex"
      >
        <span
          aria-hidden="true"
          className={cn(
            'h-full w-px transition-colors',
            resizingTree
              ? 'bg-foreground/55'
              : 'bg-transparent group-hover/resizer:bg-foreground/35 group-focus-visible/resizer:bg-foreground/50',
          )}
        />
      </div>

      {/* Right pane: Markdown preview / editable source workspace */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">
        <div
          data-workbench-right-header="true"
          className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-1"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[0.75rem] font-medium text-foreground">
              {normalizedActivePath ?? t('skills.files.empty')}
            </span>
            {isDirty ? (
              <span
                data-workbench-unsaved="true"
                className="inline-flex h-5 shrink-0 items-center rounded-[5px] border border-amber-500/40 bg-amber-500/10 px-1.5 text-[0.65625rem] font-medium text-amber-700 dark:text-amber-300"
              >
                {t('skills.files.unsavedBadge')}
              </span>
            ) : null}
          </div>

          <div data-workbench-header-actions="true" className="flex shrink-0 items-center gap-2">
            {!readOnly && onDeleteActiveFile ? (
              <Button
                type="button"
                variant="destructive"
                size="xs"
                data-detail-delete-file="true"
                onClick={onDeleteActiveFile}
              >
                <Trash className="size-3" />
                <span>{t('skills.detail.deleteFileBtn')}</span>
              </Button>
            ) : null}

            {showWriteActions ? (
              <div
                data-workbench-write-actions="true"
                className="zv-workbench-actions flex items-center gap-1.5"
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-workbench-revert="true"
                  disabled={!isDirty || effectiveSaving || activeReadOnlyGuard}
                  onClick={handleRevert}
                >
                  {t('skills.files.revert')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  data-workbench-save="true"
                  disabled={!isDirty || effectiveSaving || activeReadOnlyGuard}
                  onClick={() => void handleSave()}
                >
                  {effectiveSaving ? t('skills.files.saving') : t('common.save')}
                </Button>
                {showModeTabs ? (
                  <span
                    aria-hidden="true"
                    data-workbench-actions-divider="true"
                    className="mx-0.5 h-[14px] w-px shrink-0 bg-border"
                  />
                ) : null}
              </div>
            ) : null}

            {showModeTabs ? (
              <div
                role="tablist"
                data-workbench-mode-tabs="true"
                aria-label={normalizedActivePath ?? undefined}
                className="inline-flex shrink-0 items-center rounded-[7px] border border-border bg-card-subtle p-0.5"
              >
                {WORKBENCH_MODE_TABS.map(([mode, labelKey]) => {
                  const active = effectivePaneMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-workbench-mode={mode}
                      onClick={() => setPaneMode(mode)}
                      className={cn(
                        'relative rounded-[5px] px-2 py-0.5 text-[0.6875rem] font-medium transition-colors duration-150 motion-reduce:transition-none cursor-pointer',
                        active ? 'text-foreground' : 'text-ink-3 hover:text-foreground',
                      )}
                    >
                      {active ? <SlidingSegmentThumb layoutId="zv-seg-skill-file-mode" /> : null}
                      <span className="relative z-10">{t(labelKey)}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        <div
          data-workbench-content-scroll="true"
          className={cn(
            'min-h-0 flex-1',
            showEditorTextarea ? 'flex flex-col overflow-hidden' : 'overflow-y-auto px-5 py-4',
          )}
        >
          {!normalizedActivePath ? (
            <div className="flex h-full items-center justify-center text-[0.78125rem] text-ink-3">
              {t('skills.files.empty')}
            </div>
          ) : loadingContent ? (
            <div className="space-y-2">
              {['h-4 w-1/3', 'h-3.5 w-2/3', 'h-3.5 w-1/2'].map((cls) => (
                <div key={cls} className={`animate-pulse rounded-[5px] bg-secondary ${cls}`} />
              ))}
            </div>
          ) : activeHasLoadError ? (
            <div
              data-workbench-load-error="true"
              className={`${WORKBENCH_GUARD_BOX_CLS} gap-2 border-destructive/30 bg-destructive/5`}
            >
              <span className="text-[0.8125rem] font-medium text-foreground">
                {t('skills.files.loadFailedTitle')}
              </span>
              <span className="max-w-md break-words text-[0.75rem] text-ink-3">
                {activeFileLoadError}
              </span>
              {onRetryLoadFile ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-workbench-retry="true"
                  onClick={onRetryLoadFile}
                >
                  {t('common.retry')}
                </Button>
              ) : null}
            </div>
          ) : activeIsTooLarge || activeIsBinary ? (
            <div
              data-workbench-too-large={activeIsTooLarge ? 'true' : undefined}
              data-workbench-binary={!activeIsTooLarge && activeIsBinary ? 'true' : undefined}
              className={`${WORKBENCH_GUARD_BOX_CLS} gap-2.5 border-border bg-card-subtle text-[0.78125rem] text-ink-3`}
            >
              <span>
                {t(activeIsTooLarge ? 'skills.files.tooLargeHint' : 'skills.files.binaryHint')}
              </span>
              {activeIsTooLarge && onOpenDirectory ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-workbench-too-large-open-dir="true"
                  onClick={onOpenDirectory}
                >
                  <FolderOpen className="size-3.5" />
                  <span>{t('skills.common.openDir')}</span>
                </Button>
              ) : null}
            </div>
          ) : activeIsMarkdown && (readOnly || effectivePaneMode === 'preview') ? (
            <SkillMarkdownPreview
              content={draftContent}
              collapseFrontmatter={activeIsRootSkillMd}
              frontmatterInitiallyExpanded={activeIsRootSkillMd}
              frontmatterToggleLabel={
                activeIsRootSkillMd
                  ? (count, expanded) =>
                      t(
                        expanded
                          ? 'skills.detail.metadataToggleHide'
                          : 'skills.detail.metadataToggleShow',
                        { count },
                      )
                  : undefined
              }
              emptyBodyHint={activeIsRootSkillMd ? t('skills.detail.overviewEmptyBody') : undefined}
            />
          ) : readOnly ? (
            <pre
              data-workbench-readonly-source="true"
              className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[0.75rem] leading-relaxed text-foreground"
            >
              {draftContent}
            </pre>
          ) : (
            <textarea
              data-workbench-editor="true"
              aria-label={normalizedActivePath}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              onKeyDown={(e) => {
                if (
                  !isImeComposingEvent(e) &&
                  (e.ctrlKey || e.metaKey) &&
                  !e.altKey &&
                  !e.shiftKey &&
                  e.key.toLowerCase() === 's'
                ) {
                  e.preventDefault();
                  void handleSave();
                }
              }}
              spellCheck={false}
              className="h-full min-h-0 w-full flex-1 resize-none overflow-y-auto border-0 rounded-none bg-transparent px-5 py-4 font-mono text-[0.75rem] leading-relaxed text-foreground outline-none focus-visible:outline-none"
            />
          )}
        </div>
      </section>

      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingAction(null);
        }}
        title={t('skills.files.discardTitle')}
        description={t('skills.files.discardDesc', { path: normalizedActivePath ?? '' })}
        confirmText={t('skills.files.discardConfirm')}
        cancelText={t('skills.files.discardCancel')}
        destructive
        onConfirm={handleConfirmDiscard}
      />
    </div>
  );
}
