import { Check, PencilSimple, Plus, Tag, Trash } from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SkillSearchInput } from '@/components/skills/SkillSearchInput';
import type { SkillTagItem } from '@/components/skills/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import { getSkillTagPillClass, resolveSkillTagTone } from '@/lib/skill-tag-palette';
import { cn } from '@/lib/utils';

export interface SkillTagPickerModalProps {
  /** Whether the modal dialog is open. */
  open: boolean;
  /** Open state transition callback (Escape, backdrop click, close button). */
  onOpenChange: (open: boolean) => void;
  /** Skill title rendered in the dialog header. */
  skillName: string;
  /** Full tag catalog stored in the local database. */
  tags: readonly SkillTagItem[];
  /** Currently selected tag IDs assigned to this skill. */
  selectedTagIds: readonly string[];
  /** Called whenever the selected tag ID set changes. */
  onSelectionChange: (nextTagIds: string[]) => void;
  /** Called to create a new local tag and immediately apply it. */
  onCreateTag?: (
    name: string,
  ) => Promise<SkillTagItem | string> | Promise<void> | SkillTagItem | string | void;
  /** Optional tag rename callback. */
  onRenameTag?: (tagId: string, nextName: string) => Promise<void> | void;
  /** Optional tag deletion callback guarded by `ConfirmDialog`. */
  onDeleteTag?: (tagId: string) => Promise<void> | void;
  /** Disables tag toggling/creation while a parent tag mutation is in flight. */
  busy?: boolean;
  /** Extra classes on `DialogContent`. */
  className?: string;
}

export interface TagInlineRenameRowProps {
  value: string;
  busy: boolean;
  inputAttr: Record<string, string>;
  confirmAttr?: Record<string, string>;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string;
}

/** Runs a tag mutation with busy locking and localized failure toast feedback. */
export function runTagTaskWithToast(
  setBusy: (v: boolean) => void,
  errorTitle: string,
  fn: () => Promise<void>,
): Promise<boolean> {
  return runSkillTaskWithToast(errorTitle, fn, setBusy);
}

/** Inline tag-name edit row shared between LibraryTagBar popover and SkillTagPickerModal. */
export function TagInlineRenameRow({
  value,
  busy,
  inputAttr,
  confirmAttr,
  onChange,
  onCommit,
  onCancel,
  className,
}: TagInlineRenameRowProps) {
  return (
    <div className={cn('flex items-center gap-1 rounded-[6px] bg-card px-1.5 py-1', className)}>
      <Input
        value={value}
        disabled={busy}
        {...inputAttr}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposingEvent(e)) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        className="h-7 px-2 text-[0.75rem]"
      />
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={busy}
        {...confirmAttr}
        onClick={onCommit}
        className="size-7 px-0"
      >
        <Check className="size-3.5" />
      </Button>
    </div>
  );
}

/** Search, create, and multi-select modal for local-DB skill tags. */
export function SkillTagPickerModal({
  open,
  onOpenChange,
  skillName,
  tags,
  selectedTagIds,
  onSelectionChange,
  onCreateTag,
  onRenameTag,
  onDeleteTag,
  busy = false,
  className,
}: SkillTagPickerModalProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [editingTagId, setEditingTagId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SkillTagItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setEditingTagId(null);
      setEditingName('');
      setDeleteTarget(null);
    }
  }, [open]);

  const trimmedQuery = query.trim();
  const selectedSet = useMemo(() => new Set(selectedTagIds), [selectedTagIds]);

  const filteredTags = useMemo(() => {
    if (!trimmedQuery) return tags;
    const needle = trimmedQuery.toLowerCase();
    return tags.filter((tag) => tag.name.toLowerCase().includes(needle));
  }, [tags, trimmedQuery]);

  const exactMatchExists = useMemo(() => {
    if (!trimmedQuery) return true;
    const needle = trimmedQuery.toLowerCase();
    return tags.some((tag) => tag.name.trim().toLowerCase() === needle);
  }, [tags, trimmedQuery]);

  const canCreate = Boolean(onCreateTag) && trimmedQuery.length > 0 && !exactMatchExists;

  const toggleTag = (tagId: string) => {
    if (busy || creating || renamingBusy || deletingBusy) return;
    if (selectedSet.has(tagId)) {
      onSelectionChange(selectedTagIds.filter((id) => id !== tagId));
    } else {
      onSelectionChange([...selectedTagIds, tagId]);
    }
  };

  const handleCreate = async () => {
    if (!canCreate || busy || creating) return;
    const targetName = trimmedQuery;
    setCreating(true);
    try {
      const created = await onCreateTag?.(targetName);
      const createdId =
        typeof created === 'string'
          ? created
          : created && typeof created === 'object'
            ? created.id
            : null;
      if (createdId && !selectedSet.has(createdId)) {
        onSelectionChange([...selectedTagIds, createdId]);
      }
      setQuery('');
    } finally {
      setCreating(false);
    }
  };

  const handleCommitRename = async () => {
    if (!editingTagId || !onRenameTag || renamingBusy) return;
    const nextName = editingName.trim();
    if (!nextName) {
      setEditingTagId(null);
      return;
    }
    await runTagTaskWithToast(setRenamingBusy, t('skills.library.tagRenameFailed'), async () => {
      await onRenameTag(editingTagId, nextName);
      setEditingTagId(null);
      setEditingName('');
    });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !onDeleteTag || deletingBusy) return;
    const targetId = deleteTarget.id;
    await runTagTaskWithToast(setDeletingBusy, t('skills.library.tagDeleteFailed'), async () => {
      await onDeleteTag(targetId);
      setDeleteTarget(null);
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent data-skill-tag-picker-modal="true" className={cn('max-w-md', className)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Tag className="size-4 shrink-0 text-ink-2" />
              <span className="truncate">{t('skills.tags.modalTitle', { name: skillName })}</span>
            </DialogTitle>
            <DialogDescription className="text-[0.71875rem] text-ink-3">
              {t('skills.tags.localDbNote')}
            </DialogDescription>
          </DialogHeader>

          <SkillSearchInput
            value={query}
            onValueChange={setQuery}
            data-tag-picker-search="true"
            placeholder={t('skills.tags.searchPlaceholder')}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (e.key === 'Enter' && canCreate) {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />

          {canCreate ? (
            <button
              type="button"
              disabled={creating || busy}
              data-tag-picker-create="true"
              onClick={() => void handleCreate()}
              className="flex w-full items-center gap-2 rounded-[7px] border border-dashed border-border-strong bg-card-subtle px-2.5 py-2 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover cursor-pointer disabled:opacity-55"
            >
              <Plus className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span className="truncate">
                {t('skills.tags.createAction', { name: trimmedQuery })}
              </span>
            </button>
          ) : null}

          <div className="max-h-60 space-y-0.5 overflow-y-auto rounded-[8px] border border-border bg-card-subtle p-1">
            {filteredTags.length === 0 ? (
              <div className="px-3 py-6 text-center text-[0.75rem] text-ink-3">
                {t('skills.tags.empty')}
              </div>
            ) : (
              filteredTags.map((tag) => {
                const checked = selectedSet.has(tag.id);
                const isEditing = editingTagId === tag.id;
                const checkboxId = `skill-tag-${tag.id}`;

                if (isEditing) {
                  return (
                    <TagInlineRenameRow
                      key={tag.id}
                      value={editingName}
                      busy={renamingBusy}
                      inputAttr={{ 'data-tag-picker-rename-input': tag.id }}
                      onChange={setEditingName}
                      onCommit={() => void handleCommitRename()}
                      onCancel={() => {
                        setEditingTagId(null);
                        setEditingName('');
                      }}
                      className="gap-1.5 px-2"
                    />
                  );
                }

                const activeTone = resolveSkillTagTone(tag.name);

                return (
                  <div
                    key={tag.id}
                    data-tag-picker-item={tag.id}
                    className="group flex items-center gap-2 rounded-[6px] px-2 py-1.5 transition-colors hover:bg-surface-hover"
                  >
                    <Checkbox
                      id={checkboxId}
                      checked={checked}
                      disabled={busy}
                      onCheckedChange={() => toggleTag(tag.id)}
                    />
                    <label
                      htmlFor={checkboxId}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 text-[13px] text-foreground select-none"
                    >
                      <span data-tag-tone={activeTone} className={getSkillTagPillClass(tag.name)}>
                        <span>{tag.name}</span>
                      </span>
                      {typeof tag.skillCount === 'number' ? (
                        <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-3">
                          {tag.skillCount}
                        </span>
                      ) : null}
                    </label>

                    {onRenameTag || onDeleteTag ? (
                      <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                        {onRenameTag ? (
                          <button
                            type="button"
                            aria-label={t('skills.tags.renameAria', { name: tag.name })}
                            onClick={() => {
                              setEditingTagId(tag.id);
                              setEditingName(tag.name);
                            }}
                            className="inline-flex size-6 items-center justify-center rounded-[5px] text-ink-3 hover:bg-card hover:text-foreground cursor-pointer"
                          >
                            <PencilSimple className="size-3" />
                          </button>
                        ) : null}
                        {onDeleteTag ? (
                          <button
                            type="button"
                            aria-label={t('skills.tags.deleteAria', { name: tag.name })}
                            onClick={() => setDeleteTarget(tag)}
                            className="inline-flex size-6 items-center justify-center rounded-[5px] text-ink-3 hover:bg-destructive/10 hover:text-destructive cursor-pointer"
                          >
                            <Trash className="size-3" />
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <DialogFooter className="flex-wrap">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t('skills.tags.apply')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteTarget(null);
        }}
        title={t('skills.tags.deleteTitle', { name: deleteTarget?.name ?? '' })}
        description={t('skills.tags.deleteDesc')}
        confirmText={t('skills.tags.deleteConfirm')}
        busy={deletingBusy}
        destructive
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
