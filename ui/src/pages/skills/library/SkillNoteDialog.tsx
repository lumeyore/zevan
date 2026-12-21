import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';
import { clearPageCache } from '@/lib/page-cache';
import {
  getCachedSkillGroupNotes,
  hasCachedSkillGroupNotes,
  listSkills,
  putSkillGroupNote,
  type SkillSummaryDto,
  subscribeSkillGroupNotes,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const NOTE_MAX_LEN = 200;
export const SKILL_NOTE_MAX_LEN = NOTE_MAX_LEN;
const NOTE_COUNT_REVEAL_THRESHOLD = 120;
const NOTE_COUNT_WARN_THRESHOLD = 180;

export interface NoteEditDialogProps {
  /** Whether the note editor dialog is open */
  open: boolean;
  /** Stable identifier used to re-initialize draft state when the target changes */
  targetKey: string | null;
  /** Dialog title text */
  title: string;
  /** Optional subtitle hint explaining local-only / display-only scope */
  description?: string;
  /** Textarea placeholder text */
  placeholder?: string;
  /** Existing saved note value */
  initialValue?: string | null;
  /** Maximum character limit (defaults to 200) */
  maxLength?: number;
  /** Localized label for clearing an existing note */
  clearLabel?: string;
  /** Dialog open state handler */
  onOpenChange: (open: boolean) => void;
  /** Persists the trimmed note (empty string when cleared) and returns whether saving succeeded */
  onSave: (nextNote: string) => Promise<boolean>;
  /** Optional attribute flag for skill-note specific test selectors */
  skillNoteAttrs?: boolean;
}

/** Reusable modal for adding, editing, or clearing a local-only note across Skills and MCP */
export function NoteEditDialog({
  open,
  targetKey,
  title,
  description,
  placeholder,
  initialValue,
  maxLength = NOTE_MAX_LEN,
  clearLabel,
  onOpenChange,
  onSave,
  skillNoteAttrs = false,
}: NoteEditDialogProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const normalizedInitial = initialValue ?? '';

  useEffect(() => {
    if (!open || !targetKey) return;
    setDraft(normalizedInitial);
    setSaving(false);
    if (typeof requestAnimationFrame !== 'function') return;
    const frame = requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange?.(end, end);
    });
    return () => cancelAnimationFrame(frame);
  }, [normalizedInitial, open, targetKey]);

  const commitNote = async (rawValue: string) => {
    if (!open || saving) return;
    setSaving(true);
    try {
      const ok = await onSave(rawValue.trim());
      if (ok) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const showCharCount = draft.length >= NOTE_COUNT_REVEAL_THRESHOLD;
  const hasExistingNote = Boolean(normalizedInitial.trim());

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        data-note-edit-dialog="true"
        data-skill-note-dialog={skillNoteAttrs ? 'true' : undefined}
        className="max-w-md"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>

        <div className="space-y-1.5 pt-1">
          <textarea
            ref={inputRef}
            rows={3}
            maxLength={maxLength}
            value={draft}
            disabled={saving}
            data-note-edit-input="true"
            data-skill-note-input={skillNoteAttrs ? 'true' : undefined}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void commitNote(draft);
              }
            }}
            className="zv-input-base flex resize-none py-2 text-[0.8125rem] leading-relaxed"
          />
          {showCharCount ? (
            <div className="flex justify-end">
              <span
                data-note-edit-char-count="true"
                data-skill-note-char-count={skillNoteAttrs ? 'true' : undefined}
                className={cn(
                  'text-[0.6875rem] tabular-nums',
                  draft.length >= NOTE_COUNT_WARN_THRESHOLD
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-ink-3',
                )}
              >
                {draft.length}/{maxLength}
              </span>
            </div>
          ) : null}
        </div>

        <DialogFooter className="flex items-center justify-between gap-2 pt-3">
          {hasExistingNote ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              data-note-edit-clear="true"
              data-skill-note-clear={skillNoteAttrs ? 'true' : undefined}
              onClick={() => void commitNote('')}
              className="mr-auto px-2 text-ink-3 hover:text-destructive"
            >
              {clearLabel ?? t('skills.library.noteClearBtn')}
            </Button>
          ) : null}

          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              data-note-edit-cancel="true"
              data-skill-note-cancel={skillNoteAttrs ? 'true' : undefined}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              data-note-edit-save="true"
              data-skill-note-save={skillNoteAttrs ? 'true' : undefined}
              onClick={() => void commitNote(draft)}
            >
              {saving ? t('skills.files.saving') : t('common.save')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface SkillNoteDialogProps {
  /** Skill currently being annotated, or null when closed */
  skill: SkillSummaryDto | null;
  /** Dialog open state handler */
  onOpenChange: (open: boolean) => void;
  /** Persists the trimmed note to local SQLite and returns whether saving succeeded */
  onSave: (skill: SkillSummaryDto, nextNote: string) => Promise<boolean>;
}

/** Lightweight modal for adding, editing, or clearing a local-only Skill Library note */
export function SkillNoteDialog({ skill, onOpenChange, onSave }: SkillNoteDialogProps) {
  const { t } = useI18n();
  const isEditingExisting = Boolean(skill?.variantNote);

  return (
    <NoteEditDialog
      open={skill !== null}
      targetKey={skill?.id ?? null}
      title={
        skill
          ? t(
              isEditingExisting
                ? 'skills.library.noteDialogTitleEdit'
                : 'skills.library.noteDialogTitleAdd',
              { name: skill.dirName },
            )
          : ''
      }
      description={t('skills.library.noteLocalOnlyHint')}
      placeholder={t('skills.library.noteDialogPlaceholder')}
      initialValue={skill?.variantNote}
      clearLabel={t('skills.library.noteClearBtn')}
      onOpenChange={onOpenChange}
      onSave={async (nextNote) => {
        if (!skill) return false;
        return onSave(skill, nextNote);
      }}
      skillNoteAttrs
    />
  );
}

export interface SkillGroupNoteTarget {
  groupKey: string;
  label: string;
}

/** Shared hook syncing skill group notes across Library and Local Skills */
export function useSkillGroupNotesController(options?: {
  autoLoadIfEmpty?: boolean;
  active?: boolean;
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const onChangedRef = useRef(options?.onChanged);
  onChangedRef.current = options?.onChanged;
  const groupNotes = useSyncExternalStore(
    subscribeSkillGroupNotes,
    getCachedSkillGroupNotes,
    getCachedSkillGroupNotes,
  );
  const [editingGroup, setEditingGroup] = useState<SkillGroupNoteTarget | null>(null);

  useEffect(() => {
    if (!options?.autoLoadIfEmpty || options.active === false) return;
    if (hasCachedSkillGroupNotes()) return;
    void listSkills().catch(() => {});
  }, [options?.active, options?.autoLoadIfEmpty]);

  const openGroupNoteEditor = useCallback((groupKey: string, label: string) => {
    setEditingGroup({ groupKey, label });
  }, []);

  const saveGroupNote = useCallback(
    async (nextNote: string): Promise<boolean> => {
      if (!editingGroup) return false;
      const trimmed = nextNote.trim();
      try {
        await putSkillGroupNote(editingGroup.groupKey, trimmed || null);
        clearPageCache('skills:');
        onChangedRef.current?.();
        appToast.success(
          trimmed ? t('skills.groupNote.savedToast') : t('skills.groupNote.clearedToast'),
        );
        return true;
      } catch (err: unknown) {
        appToast.error(t('skills.groupNote.saveFailed'), getErrorMessage(err));
        return false;
      }
    },
    [editingGroup, t],
  );

  return {
    groupNotes,
    editingGroup,
    setEditingGroup,
    openGroupNoteEditor,
    saveGroupNote,
  };
}

/** Modal dialog for adding, editing, or clearing a canonical skill group note */
export function SkillGroupNoteDialog({
  controller,
}: {
  controller: ReturnType<typeof useSkillGroupNotesController>;
}) {
  const { t } = useI18n();
  const target = controller.editingGroup;
  const currentNote = target ? controller.groupNotes[target.groupKey] : null;
  const isEditing = Boolean(currentNote?.trim());

  return (
    <NoteEditDialog
      open={target !== null}
      targetKey={target?.groupKey ?? null}
      title={
        target
          ? t(isEditing ? 'skills.groupNote.dialogTitleEdit' : 'skills.groupNote.dialogTitleAdd', {
              name: target.label,
            })
          : ''
      }
      description={t('skills.groupNote.hint')}
      placeholder={t('skills.groupNote.placeholder')}
      initialValue={currentNote}
      clearLabel={t('skills.library.noteClearBtn')}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) controller.setEditingGroup(null);
      }}
      onSave={controller.saveGroupNote}
    />
  );
}
