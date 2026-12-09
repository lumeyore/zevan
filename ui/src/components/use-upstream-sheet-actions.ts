import { useCallback, useEffect, useRef, useState } from 'react';
import type { ButtonState } from '@/components/motion/button/stateful';
import {
  type UpstreamSheetErrors,
  type UpstreamSheetFormState,
  validateManagedCoreFields,
} from '@/components/upstream-sheet-model';
import {
  createUpstream,
  deleteUpstream,
  type ManagedPreflightResult,
  type ProjectScope,
  preflightManagedUpstream,
  type TestConnectionResult,
  testUpstreamConnection,
  type UpstreamDef,
  type UpstreamDetail,
  updateUpstream,
} from '@/lib/api';
import { formatConnectionError, formatDuration, getErrorMessage } from '@/lib/format';
import { formatPlural, translate } from '@/lib/locale-store';
import { appToast } from '@/lib/toast';
import { validateUpstreamSlug } from '@/lib/upstream-json';

export interface UpstreamSavedContext {
  scope: string;
  name: string;
  autoProbing: boolean;
  projectScope?: ProjectScope;
}

export interface UpstreamSheetActionsOptions {
  open: boolean;
  isEdit: boolean;
  detail: UpstreamDetail | null;
  scope: string;
  name: string;
  form: UpstreamSheetFormState;
  activeKvError: string | null;
  idleSleepError: string | null;
  buildDefinition: () => UpstreamDef;
  resolveSubmissionPayload: (options?: {
    skipProjectScope?: boolean;
  }) => { cleanName: string; definition: UpstreamDef } | null;
  patchErrors: (patch: Partial<UpstreamSheetErrors>) => void;
  onOpenChange: (open: boolean) => void;
  onSaved: (saved?: UpstreamSavedContext) => void;
}

/** Manage managed-runtime preflight, connectivity testing, save, and delete async actions for upstream drawer */
export function useUpstreamSheetActions({
  open,
  isEdit,
  detail,
  scope,
  name,
  form,
  activeKvError,
  idleSleepError,
  buildDefinition,
  resolveSubmissionPayload,
  patchErrors,
  onOpenChange,
  onSaved,
}: UpstreamSheetActionsOptions) {
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightResult, setPreflightResult] = useState<ManagedPreflightResult | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [testBtnState, setTestBtnState] = useState<ButtonState>('idle');
  const [saveBtnState, setSaveBtnState] = useState<ButtonState>('idle');
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const mountedRef = useRef(true);
  const preflightSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const savingRef = useRef(false);
  const testTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAsyncTimers = useCallback(() => {
    if (testTimerRef.current) {
      clearTimeout(testTimerRef.current);
      testTimerRef.current = null;
    }
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const clearPreflight = useCallback(() => {
    preflightSeqRef.current += 1;
    setPreflightLoading(false);
    setPreflightResult(null);
    setPreflightError(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      preflightSeqRef.current += 1;
      testSeqRef.current += 1;
      saveSeqRef.current += 1;
      savingRef.current = false;
      clearAsyncTimers();
    };
  }, [clearAsyncTimers]);

  useEffect(() => {
    void detail;
    clearAsyncTimers();
    preflightSeqRef.current += 1;
    testSeqRef.current += 1;
    saveSeqRef.current += 1;
    savingRef.current = false;
    setConfirmDeleteOpen(false);
    setPreflightLoading(false);
    if (!open) return;
    setTestResult(null);
    setTestBtnState('idle');
    setSaveBtnState('idle');
    setPreflightResult(null);
    setPreflightError(null);
  }, [open, detail, clearAsyncTimers]);

  const resolveProbeScope = () =>
    form.projectScopeMode === 'selected' && form.selectedProjects.length > 0
      ? form.selectedProjects[0]
      : scope;

  const handlePreflightManaged = async () => {
    if (preflightLoading || form.transport === 'stdio' || !form.managedEnabled) return;
    const coreErr = validateManagedCoreFields(form);
    if (coreErr) {
      patchErrors(coreErr);
      return;
    }
    if (activeKvError || idleSleepError) return;

    const effectiveScope = resolveProbeScope();
    const rawName = isEdit && detail ? detail.name : name.trim();
    if (!isEdit && rawName) {
      const slugErr = validateUpstreamSlug(rawName);
      if (slugErr) {
        patchErrors({ name: slugErr });
        return;
      }
    }
    const effectiveName = rawName || 'preview-service';
    const seq = ++preflightSeqRef.current;
    setPreflightLoading(true);
    setPreflightError(null);
    try {
      const res = await preflightManagedUpstream({
        scope: effectiveScope,
        name: effectiveName,
        definition: buildDefinition(),
      });
      if (!mountedRef.current || seq !== preflightSeqRef.current) return;
      setPreflightResult(res);
      if (res.available) {
        appToast.success(translate('upstreamsForm.actions.preflightPassedToast'));
      } else {
        appToast.error(
          translate('upstreamsForm.actions.preflightFailedToast'),
          res.error || translate('upstreamsForm.actions.preflightCheckHint'),
        );
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== preflightSeqRef.current) return;
      const msg = getErrorMessage(err);
      setPreflightError(msg);
      setPreflightResult(null);
      appToast.error(translate('upstreamsForm.actions.preflightReqFailed'), msg);
    } finally {
      if (mountedRef.current && seq === preflightSeqRef.current) {
        setPreflightLoading(false);
      }
    }
  };

  const handleTestConnection = async () => {
    const resolved = resolveSubmissionPayload({ skipProjectScope: true });
    if (!resolved) return;
    const effectiveScope = resolveProbeScope();
    const seq = ++testSeqRef.current;
    if (testTimerRef.current) {
      clearTimeout(testTimerRef.current);
      testTimerRef.current = null;
    }

    setTestBtnState('loading');
    setTestResult(null);
    try {
      const res = await testUpstreamConnection({
        scope: effectiveScope,
        name: resolved.cleanName,
        definition: resolved.definition,
      });
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestResult(res);
      if (res.ok) {
        setTestBtnState('success');
        appToast.success(
          translate('upstreamsForm.actions.handshakePassed', {
            duration: formatDuration(res.durationMs),
          }),
          formatPlural(res.tools.length, {
            one: translate('upstreamsForm.actions.detectedToolsOne', { count: res.tools.length }),
            other: translate('upstreamsForm.actions.detectedToolsOther', {
              count: res.tools.length,
            }),
          }),
        );
      } else {
        setTestBtnState('error');
        appToast.error(
          translate('upstreamsForm.actions.testFailed'),
          formatConnectionError(res.error).summary,
        );
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestBtnState('error');
      appToast.error(translate('upstreamsForm.actions.testReqError'), getErrorMessage(err));
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) {
        testTimerRef.current = setTimeout(() => {
          testTimerRef.current = null;
          if (!mountedRef.current || seq !== testSeqRef.current) return;
          setTestBtnState('idle');
        }, 2000);
      }
    }
  };

  const handleSave = async () => {
    if (savingRef.current || saveBtnState === 'loading' || saveBtnState === 'success') return;
    const resolved = resolveSubmissionPayload();
    if (!resolved) return;
    const effectiveScope = 'global';
    const seq = ++saveSeqRef.current;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    savingRef.current = true;
    setSaveBtnState('loading');
    try {
      const { cleanName, definition } = resolved;
      const res =
        isEdit && detail
          ? await updateUpstream(effectiveScope, cleanName, {
              revision: detail.revision,
              definition,
            })
          : await createUpstream({
              scope: effectiveScope,
              name: cleanName,
              definition,
            });
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      const autoProbing = res.autoProbing;
      setSaveBtnState('success');
      if (autoProbing) {
        appToast.toolMutationSuccess(translate('upstreamsForm.actions.savedProbing'));
      } else {
        appToast.toolMutationSuccess(translate('upstreamsForm.actions.savedToast'));
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        savingRef.current = false;
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        onOpenChange(false);
        onSaved({
          scope: effectiveScope,
          name: cleanName,
          autoProbing,
          projectScope: definition.projectScope,
        });
      }, 260);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      savingRef.current = false;
      setSaveBtnState('error');
      appToast.error(translate('upstreamsForm.actions.saveFailedToast'), getErrorMessage(err));
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSaveBtnState('idle');
      }, 1800);
    }
  };

  const handleDelete = async () => {
    if (!detail || deleting) return;
    setDeleting(true);
    try {
      await deleteUpstream('global', detail.name, detail.revision);
      if (!mountedRef.current) return;
      appToast.toolMutationSuccess(
        translate('upstreamsForm.actions.deletedToast', { name: detail.name }),
      );
      setConfirmDeleteOpen(false);
      onOpenChange(false);
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      appToast.error(translate('upstreamsForm.actions.deleteFailedToast'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  };

  return {
    preflightLoading,
    preflightResult,
    preflightError,
    testBtnState,
    saveBtnState,
    testResult,
    confirmDeleteOpen,
    setConfirmDeleteOpen,
    deleting,
    clearPreflight,
    handlePreflightManaged,
    handleTestConnection,
    handleSave,
    handleDelete,
  };
}
