import { CaretRight } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { CopyButton } from '@/components/motion/copy-button';
import { ProjectRootInput } from '@/components/project-root-input';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { createProject, updateProject } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { getErrorMessage, validateProjectId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { formatLocalizedNumber } from '@/lib/locale-core';
import { formatPlural, getActiveLocale, translate } from '@/lib/locale-store';
import { DEFAULT_ROUTE_COLOR_HEX, nextAvailableRouteColor } from '@/lib/palette';
import { deriveProjectDefaultsFromPath } from '@/lib/project-path';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** Derive default project ID and display name from selected directory unless manually edited */
export function resolveProjectAutoFillOnPick(params: {
  pickedRoot: string;
  currentId: string;
  currentName: string;
  idDirty: boolean;
  nameDirty: boolean;
}): { nextId: string; nextName: string } {
  const { suggestedId, suggestedName } = deriveProjectDefaultsFromPath(params.pickedRoot);
  return {
    nextId: !params.idDirty ? (suggestedId ?? '') : params.currentId,
    nextName: !params.nameDirty ? (suggestedName ?? '') : params.currentName,
  };
}

export interface AddProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingColors: ReadonlyArray<string | null | undefined>;
  onCreated: (createdId: string) => void;
}

/** Create project dialog with root directory first and auto-derived ID and display name */
export function AddProjectDialog({
  open,
  onOpenChange,
  existingColors,
  onCreated,
}: AddProjectDialogProps) {
  const { t } = useI18n();
  const [newRoot, setNewRoot] = useState('');
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newNote, setNewNote] = useState('');
  const [newColor, setNewColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [idDirty, setIdDirty] = useState(false);
  const [nameDirty, setNameDirty] = useState(false);
  const [colorDirty, setColorDirty] = useState(false);
  const [idSubmitError, setIdSubmitError] = useState<string | null>(null);
  const [rootSubmitError, setRootSubmitError] = useState<string | null>(null);
  const [createState, setCreateState] = useState<ButtonState>('idle');

  const mountedRef = useRef(true);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setIdSubmitError(null);
    setRootSubmitError(null);
    if (!colorDirty) {
      setNewColor(nextAvailableRouteColor([...existingColors]));
    }
  }, [open, colorDirty, existingColors]);

  const resetForm = () => {
    setNewRoot('');
    setNewId('');
    setNewName('');
    setNewNote('');
    setIdDirty(false);
    setNameDirty(false);
    setColorDirty(false);
    setIdSubmitError(null);
    setRootSubmitError(null);
    setCreateState('idle');
  };

  const newIdError = newId.trim() ? validateProjectId(newId) : null;
  const effectiveCreateIdError = newIdError || idSubmitError;

  const handleCreate = async () => {
    const id = newId.trim();
    const idValidationErr = validateProjectId(id);
    const rootErr = !newRoot.trim() ? t('projects.form.rootRequired') : null;
    if (idValidationErr || rootErr) {
      setIdSubmitError(idValidationErr);
      setRootSubmitError(rootErr);
      return;
    }
    setCreateState('loading');
    try {
      await createProject({
        id,
        name: newName.trim(),
        root: newRoot.trim(),
        note: newNote.trim() || null,
        color: newColor,
      });
      if (!mountedRef.current) return;
      setCreateState('success');
      appToast.success(t('projects.form.createdToast', { id }));
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        if (!mountedRef.current) return;
        resetForm();
        onOpenChange(false);
        onCreated(id);
      }, 320);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCreateState('error');
      appToast.error(t('projects.form.createFailed'), getErrorMessage(err));
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        if (mountedRef.current) setCreateState('idle');
      }, 1600);
    }
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setCreateState('idle');
      setIdSubmitError(null);
      setRootSubmitError(null);
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="w-[min(92vw,488px)] max-w-[488px] overflow-visible">
        <DialogHeader>
          <DialogTitle>{t('projects.form.addTitle')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="space-y-1.5">
            <Label required>{t('projects.form.rootLabel')}</Label>
            <ProjectRootInput
              value={newRoot}
              error={Boolean(rootSubmitError)}
              onChange={(nextRoot) => {
                setNewRoot(nextRoot);
                setRootSubmitError(null);
              }}
              onPicked={(pickedRoot) => {
                const { nextId, nextName } = resolveProjectAutoFillOnPick({
                  pickedRoot,
                  currentId: newId,
                  currentName: newName,
                  idDirty,
                  nameDirty,
                });
                if (!idDirty && nextId !== newId) {
                  setNewId(nextId);
                  setIdSubmitError(null);
                }
                if (!nameDirty && nextName !== newName) {
                  setNewName(nextName);
                }
              }}
              placeholder="D:/Projects/my-app"
            />
            <FieldError message={rootSubmitError} />
          </div>

          {/* Row 2: Project ID and display name side by side */}
          <div className="space-y-1.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label required>{t('projects.form.idLabel')}</Label>
                <Input
                  value={newId}
                  error={Boolean(effectiveCreateIdError)}
                  onChange={(e) => {
                    const val = e.target.value;
                    setNewId(val);
                    setIdDirty(val.trim().length > 0);
                    setIdSubmitError(null);
                  }}
                  placeholder={t('projects.form.idPlaceholder')}
                  className="font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t('projects.form.nameLabel')}</Label>
                <Input
                  value={newName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setNewName(val);
                    setNameDirty(val.trim().length > 0);
                  }}
                  placeholder={t('projects.form.namePlaceholder', {
                    fallback: newId.trim() || t('projects.form.namePlaceholderFallback'),
                  })}
                />
              </div>
            </div>
            {effectiveCreateIdError ? (
              <FieldError message={effectiveCreateIdError} />
            ) : (
              <p className="text-[0.6875rem] leading-snug text-ink-3">
                {t('projects.form.idHint')}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>{t('projects.form.noteLabel')}</Label>
            <Input
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
              placeholder={t('projects.form.notePlaceholder')}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('projects.form.colorLabel')}</Label>
              <RouteColorPreviewTag
                color={newColor}
                label={t('projects.form.colorPreview', {
                  name: newName.trim() || newId.trim() || t('projects.form.colorPreviewSample'),
                })}
              />
            </div>
            <RouteColorPicker
              value={newColor}
              onChange={(hex) => {
                setNewColor(hex);
                setColorDirty(true);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => handleDialogOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <StatefulButton
            size="sm"
            state={createState}
            loadingText={t('projects.form.adding')}
            successText={t('projects.form.added')}
            errorText={t('common.retry')}
            onClick={() => void handleCreate()}
          >
            {t('projects.form.addTitle')}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface ProjectEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  revision: string;
  initialName: string;
  initialRoot: string;
  initialNote?: string | null;
  initialColor?: string | null;
  disabledTools?: string[];
  onSaved: (finalId: string) => void;
}

/** Unified project edit dialog shared by list context menu and detail page */
export function ProjectEditDialog({
  open,
  onOpenChange,
  projectId,
  revision,
  initialName,
  initialRoot,
  initialNote,
  initialColor,
  disabledTools,
  onSaved,
}: ProjectEditDialogProps) {
  const { t } = useI18n();
  const [draftId, setDraftId] = useState(projectId);
  const [draftName, setDraftName] = useState(initialName);
  const [draftRoot, setDraftRoot] = useState(initialRoot);
  const [draftNote, setDraftNote] = useState(initialNote || '');
  const [draftColor, setDraftColor] = useState<string | null>(initialColor ?? null);
  const [draftColorDirty, setDraftColorDirty] = useState(false);
  const [idSubmitError, setIdSubmitError] = useState<string | null>(null);
  const [rootSubmitError, setRootSubmitError] = useState<string | null>(null);
  const [btnState, setBtnState] = useState<ButtonState>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setDraftId(projectId);
    setDraftName(initialName);
    setDraftRoot(initialRoot);
    setDraftNote(initialNote || '');
    setDraftColor(initialColor ?? null);
    setDraftColorDirty(false);
    setIdSubmitError(null);
    setRootSubmitError(null);
    setBtnState('idle');
  }, [open, projectId, initialName, initialRoot, initialNote, initialColor]);

  const trimmedId = draftId.trim();
  const idError = trimmedId ? validateProjectId(trimmedId) : t('projects.form.idRequired');
  const effectiveIdError = idSubmitError || idError;
  const isIdChanged = Boolean(projectId && trimmedId !== projectId);

  const handleSubmit = async () => {
    const err = validateProjectId(trimmedId);
    const rootErr = !draftRoot.trim() ? t('projects.form.rootRequired') : null;
    if (err || rootErr) {
      setIdSubmitError(err);
      setRootSubmitError(rootErr);
      return;
    }
    setBtnState('loading');
    try {
      const resp = await updateProject(projectId, {
        revision,
        newId: trimmedId,
        name: draftName.trim(),
        root: draftRoot.trim(),
        note: draftNote.trim() || null,
        ...(draftColorDirty ? { color: draftColor } : {}),
        ...(disabledTools !== undefined ? { disabledTools } : {}),
      });
      if (!mountedRef.current) return;
      const finalId = resp.id || trimmedId;
      setBtnState('success');
      appToast.success(
        finalId !== projectId
          ? t('projects.form.idUpdatedToast', { id: finalId })
          : t('projects.form.updatedToast'),
      );
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!mountedRef.current) return;
        setBtnState('idle');
        onOpenChange(false);
        onSaved(finalId);
      }, 240);
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setBtnState('error');
      appToast.error(t('projects.detail.saveFailed'), getErrorMessage(e));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setBtnState('idle');
      }, 1500);
    }
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setBtnState('idle');
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="w-[min(92vw,488px)] max-w-[488px] overflow-visible">
        <DialogHeader>
          <DialogTitle>{t('projects.form.editTitle', { id: projectId })}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="space-y-1.5">
            <Label required>{t('projects.form.rootLabel')}</Label>
            <ProjectRootInput
              value={draftRoot}
              error={Boolean(rootSubmitError)}
              onChange={(nextRoot) => {
                setDraftRoot(nextRoot);
                setRootSubmitError(null);
              }}
              placeholder="D:/Projects/my-app"
            />
            <FieldError message={rootSubmitError} />
          </div>

          <div className="space-y-1.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label required>{t('projects.form.idLabel')}</Label>
                <Input
                  value={draftId}
                  error={Boolean(effectiveIdError)}
                  onChange={(e) => {
                    setDraftId(e.target.value);
                    setIdSubmitError(null);
                  }}
                  placeholder={t('projects.form.idPlaceholder')}
                  className="font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t('projects.form.nameLabel')}</Label>
                <Input
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder={t('projects.form.namePlaceholder', {
                    fallback: trimmedId || projectId,
                  })}
                />
              </div>
            </div>
            {effectiveIdError ? (
              <FieldError message={effectiveIdError} />
            ) : isIdChanged ? (
              <p className="text-[0.6875rem] leading-snug text-amber-700 dark:text-amber-300">
                {t('projects.form.idRenameHint')}
              </p>
            ) : (
              <p className="text-[0.6875rem] leading-snug text-ink-3">
                {t('projects.form.idHint')}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>{t('projects.form.noteLabel')}</Label>
            <Input
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              placeholder={t('projects.form.notePlaceholder')}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('projects.form.colorLabel')}</Label>
              <RouteColorPreviewTag
                color={draftColor || DEFAULT_ROUTE_COLOR_HEX}
                label={t('projects.form.colorPreview', {
                  name:
                    draftName.trim() ||
                    trimmedId ||
                    projectId ||
                    t('projects.form.colorPreviewSample'),
                })}
              />
            </div>
            <RouteColorPicker
              value={draftColor || DEFAULT_ROUTE_COLOR_HEX}
              onChange={(hex) => {
                setDraftColor(hex);
                setDraftColorDirty(true);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => handleDialogOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <StatefulButton
            size="sm"
            state={btnState}
            loadingText={t('projects.form.saving')}
            successText={t('projects.form.saved')}
            errorText={t('common.retry')}
            onClick={() => void handleSubmit()}
          >
            {t('projects.form.saveChanges')}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Summarize merged service descriptions by known upstream titles, falling back to character count */
function formatInstructionsSummary(
  instructions: string,
  knownUpstreams: ReadonlySet<string>,
): string {
  const trimmed = instructions.trim();
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const matchedUpstreams = new Set<string>();

  if (knownUpstreams.size > 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const isSectionStart = i === 0 || lines[i - 1].trim() === '';
      if (!isSectionStart || !lines[i].startsWith('## ')) continue;
      const heading = lines[i].slice(3).trim();
      if (knownUpstreams.has(heading)) {
        matchedUpstreams.add(heading);
      }
    }
  }

  if (matchedUpstreams.size > 0) {
    return formatPlural(matchedUpstreams.size, {
      one: translate('projects.form.instructionsServicesOne'),
      other: translate('projects.form.instructionsServicesOther'),
    });
  }

  const charCount = Array.from(trimmed).length;
  return formatPlural(
    charCount,
    {
      one: translate('projects.form.instructionsCharsOne'),
      other: translate('projects.form.instructionsCharsOther'),
    },
    { count: formatLocalizedNumber(charCount, getActiveLocale()) },
  );
}

/** Collapsible server instructions card in tool preview, collapsed by default with copy button. */
export function ProjectInstructionsCard({
  instructions,
  knownUpstreams,
}: {
  instructions: string;
  knownUpstreams: ReadonlySet<string>;
}) {
  const { t, locale } = useI18n();
  const reduce = useReducedMotion();
  const [isOpen, setIsOpen] = useState(false);
  const summaryLabel = useMemo(() => {
    void locale;
    return formatInstructionsSummary(instructions, knownUpstreams);
  }, [instructions, knownUpstreams, locale]);

  const toggleOpen = () => setIsOpen((prev) => !prev);

  return (
    <div className="overflow-hidden rounded-[10px] border border-border bg-card">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleOpen();
          }
        }}
        className="flex min-h-[3rem] w-full items-center justify-between gap-3 px-[14px] py-2.5 text-left transition-colors hover:bg-card-subtle/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer select-none"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CaretRight
            weight="bold"
            className={cn(
              'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
              isOpen && 'rotate-90 text-foreground',
            )}
          />
          <span className="truncate text-[0.8125rem] font-semibold text-foreground">
            {t('projects.form.instructionsTitle')}
          </span>
          <InfoTooltip
            ariaLabel={t('projects.form.instructionsTipAria')}
            side="top"
            stopPropagation
            content={t('projects.form.instructionsTip')}
          />
          <span className="shrink-0 rounded-[6px] bg-secondary/80 px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-ink-2">
            {summaryLabel}
          </span>
        </div>

        <CopyButton
          value={instructions}
          showLabel
          labels={{ copy: t('common.copy'), copied: t('common.copied') }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onCopy={() => appToast.success(t('projects.form.instructionsCopied'))}
          className="h-6 shrink-0 rounded-[6px] border-border px-2 text-[0.6875rem]"
        />
      </div>

      <AnimatePresence initial={false}>
        {isOpen && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT }}
            className="overflow-hidden border-t border-border bg-card-subtle"
          >
            <pre className="max-h-80 w-full max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words px-[14px] pt-3 pb-4 font-mono text-[0.71875rem] leading-relaxed text-foreground/90 select-text">
              {instructions}
            </pre>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
