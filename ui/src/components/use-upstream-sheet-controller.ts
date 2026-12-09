import { type ClipboardEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { validateProjectScope } from '@/components/project-scope-popover';
import { normalizeUpstreamIconValue } from '@/components/upstream-icon';
import { JSON_EXAMPLE_TEMPLATES } from '@/components/upstream-json-panel';
import { kvMapToRows } from '@/components/upstream-kv-field';
import { validateIdleSleepMinutes, validateRemoteUrl } from '@/components/upstream-sheet-fields';
import {
  buildSheetDirtySnapshot,
  buildUpstreamDefinition,
  type ConfigMode,
  createDefaultUpstreamFormState,
  EMPTY_SHEET_ERRORS,
  formStateFromDetail,
  formStateFromDraft,
  hasSubstantialFormConfig,
  resolveFormKvMaps,
  resolveJsonBlockingError,
  type UpstreamSheetErrors,
  type UpstreamSheetFormState,
  validateSheetSubmission,
} from '@/components/upstream-sheet-model';
import type { AgentVisibilityMode } from '@/components/upstream-visibility-editor';
import { useRedactedUpstreamPreview } from '@/components/use-redacted-upstream-preview';
import {
  type UpstreamSavedContext,
  useUpstreamSheetActions,
} from '@/components/use-upstream-sheet-actions';
import {
  type DockerManagedMode,
  fetchTokens,
  type ProjectScopeMode,
  type TokensResponse,
  type TransportKind,
  type UpstreamDef,
  type UpstreamDetail,
} from '@/lib/api';
import { normalizeVisibilityClientId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { appToast, readClipboardText } from '@/lib/toast';
import { parseSmartPasteInput } from '@/lib/upstream-command';
import {
  formatUpstreamJsonOnPaste,
  type ParsedServiceCandidate,
  parseSingleUpstreamJson,
  resolveCandidateServiceName,
  serializeUpstreamToJson,
  syncServiceIconInJson,
  syncServiceNameInJson,
  validateUpstreamSlug,
} from '@/lib/upstream-json';

export interface UseUpstreamSheetControllerOptions {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: UpstreamDetail | null;
  defaultProjectId?: string;
  onSaved: (saved?: UpstreamSavedContext) => void;
}

/** Parse valid candidate service from pasted JSON in form mode */
export function resolveFormPastedJsonCandidate(pasted: string): ParsedServiceCandidate | null {
  const trimmed = pasted.trim();
  if (!trimmed.startsWith('{')) return null;
  const parsed = parseSingleUpstreamJson(trimmed, null);
  const resolved =
    parsed.kind === 'multi' && !parsed.selected && parsed.candidates[0]
      ? parseSingleUpstreamJson(trimmed, parsed.candidates[0])
      : parsed;
  const candidate =
    resolved.kind === 'single'
      ? resolved.item
      : resolved.kind === 'multi'
        ? resolved.selected
        : null;
  if (!candidate || candidate.fieldError) return null;
  return candidate;
}

/** Manage form/JSON two-way sync, smart paste, dirty-draft protection, and submit actions for upstream drawer */
export function useUpstreamSheetController({
  open,
  onOpenChange,
  detail,
  defaultProjectId,
  onSaved,
}: UseUpstreamSheetControllerOptions) {
  const { locale } = useI18n();
  const isEdit = Boolean(detail?.revision);
  const resolvedDefaultProjectId = defaultProjectId?.trim() || undefined;

  const [mode, setMode] = useState<ConfigMode>('form');
  const scope = 'global';
  const [name, setName] = useState('');
  const [namePinnedByUser, setNamePinnedByUser] = useState(false);
  const [form, setForm] = useState<UpstreamSheetFormState>(() =>
    createDefaultUpstreamFormState(resolvedDefaultProjectId),
  );
  const [errors, setErrors] = useState<UpstreamSheetErrors>(EMPTY_SHEET_ERRORS);

  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [showSecrets, setShowSecrets] = useState(false);
  const [jsonEdited, setJsonEdited] = useState(false);
  const [aliasExpanded, setAliasExpanded] = useState(false);
  const [aliasAutoFocusSeq, setAliasAutoFocusSeq] = useState(0);
  const [formAdvancedOpen, setFormAdvancedOpen] = useState(false);
  const [managedStartTimeoutTouched, setManagedStartTimeoutTouched] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);

  const [jsonText, setJsonText] = useState('');
  const [selectedMultiKey, setSelectedMultiKey] = useState<string | null>(null);
  const [ignoredKeyNotice, setIgnoredKeyNotice] = useState<string | null>(null);
  const [initialSnapshot, setInitialSnapshot] = useState('');
  const [initialJsonSnapshot, setInitialJsonSnapshot] = useState('');
  const [sessionSeq, setSessionSeq] = useState(0);

  const patchForm = useCallback((patch: Partial<UpstreamSheetFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const patchErrors = useCallback((patch: Partial<UpstreamSheetErrors>) => {
    setErrors((prev) => ({ ...prev, ...patch }));
  }, []);

  const hasRedactedSecrets = useMemo(() => {
    if (!isEdit || !detail) return false;
    return JSON.stringify(detail.definition) !== JSON.stringify(detail.redactedDefinition);
  }, [isEdit, detail]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchTokens()
      .then((res) => {
        if (!cancelled) setRegisteredTokens(res.entryTokens || []);
      })
      .catch(() => {
        if (!cancelled) setRegisteredTokens([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    setIconPickerOpen(false);
    setConfirmDiscardOpen(false);
    if (!open) return;
    setMode('form');
    setNamePinnedByUser(false);
    setShowSecrets(false);
    setJsonEdited(false);
    setSelectedMultiKey(null);
    setIgnoredKeyNotice(null);
    setErrors(EMPTY_SHEET_ERRORS);
    setFormAdvancedOpen(false);
    setManagedStartTimeoutTouched(false);
    setSessionSeq((seq) => seq + 1);

    if (detail) {
      const initForm = formStateFromDetail(detail);
      const initJson = serializeUpstreamToJson(detail.name, detail.definition);
      setName(detail.name);
      setForm(initForm);
      setAliasExpanded(Boolean(detail.definition.title?.trim()));
      setJsonText(initJson);
      setInitialJsonSnapshot(initJson);
      setInitialSnapshot(
        buildSheetDirtySnapshot({ scope: 'global', name: detail.name, form: initForm, detail }),
      );
    } else {
      const initForm = createDefaultUpstreamFormState(resolvedDefaultProjectId);
      setName('');
      setForm(initForm);
      setAliasExpanded(false);
      setJsonText('');
      setInitialJsonSnapshot('');
      setInitialSnapshot(buildSheetDirtySnapshot({ scope: 'global', name: '', form: initForm }));
    }
  }, [open, detail, resolvedDefaultProjectId]);

  const isDockerExternalEnv =
    form.managedRuntime === 'docker' &&
    (form.managedDockerMode === 'attach' || form.managedDockerMode === 'compose');
  const kvMaps = useMemo(() => resolveFormKvMaps(form, detail, locale), [form, detail, locale]);
  const activeKvError =
    form.transport === 'stdio'
      ? kvMaps.env.error
      : kvMaps.headers.error ||
        (form.managedEnabled && !isDockerExternalEnv ? kvMaps.managedEnv.error : null);
  const idleSleepError =
    form.sleepPolicy === 'on_demand' && (form.transport === 'stdio' || form.managedEnabled)
      ? validateIdleSleepMinutes(form.idleSleepMinutes)
      : null;

  const buildDefinition = useCallback(
    (): UpstreamDef =>
      buildUpstreamDefinition(form, {
        env: kvMaps.env.map,
        headers: kvMaps.headers.map,
        managedEnv: kvMaps.managedEnv.map,
      }),
    [form, kvMaps.env.map, kvMaps.headers.map, kvMaps.managedEnv.map],
  );

  const substantialForm = useMemo(() => hasSubstantialFormConfig(form), [form]);

  useEffect(() => {
    if (mode !== 'form') return;
    if (!isEdit && !substantialForm) return;
    if (activeKvError) return;
    setJsonText(serializeUpstreamToJson(name, buildDefinition()));
  }, [mode, isEdit, substantialForm, activeKvError, name, buildDefinition]);

  const currentSnapshot = useMemo(
    () => buildSheetDirtySnapshot({ scope, name, form, detail }),
    [name, form, detail],
  );
  const isDirty = useMemo(() => {
    if (!open || !initialSnapshot) return false;
    if (currentSnapshot !== initialSnapshot) return true;
    if (!isEdit && jsonText.trim() !== '') return true;
    if (isEdit && jsonEdited && jsonText.trim() !== initialJsonSnapshot.trim()) return true;
    return false;
  }, [open, initialSnapshot, currentSnapshot, isEdit, jsonEdited, jsonText, initialJsonSnapshot]);

  const applyParsedCandidate = useCallback(
    (item: ParsedServiceCandidate, options?: { keepCurrentName?: boolean }) => {
      const keepCurrentName =
        options?.keepCurrentName ?? (namePinnedByUser && Boolean(name.trim()));
      if (!isEdit) {
        const extractedName = resolveCandidateServiceName(item);
        if (!keepCurrentName && extractedName) {
          setName(extractedName);
          patchErrors({ name: null });
        }
        setIgnoredKeyNotice(null);
      } else if (
        detail &&
        item.rawName &&
        item.rawName.trim().toLowerCase() !== detail.name.toLowerCase()
      ) {
        setIgnoredKeyNotice(
          translate('upstreamsForm.json.editKeyIgnored', {
            name: detail.name,
            rawName: item.rawName,
          }),
        );
      } else {
        setIgnoredKeyNotice(null);
      }

      setForm((prev) =>
        formStateFromDraft(item.draft, detail, {
          mode: prev.projectScopeMode,
          projects: prev.selectedProjects,
        }),
      );
      if (item.draft.title.trim()) {
        setAliasExpanded(true);
      }
      patchErrors({
        command: null,
        url: null,
        managedCommand: null,
        managedDockerImage: null,
        managedDockerContainer: null,
        managedDockerComposeFiles: null,
        managedReadyUrl: null,
        agent: null,
      });
    },
    [isEdit, detail, namePinnedByUser, name, patchErrors],
  );

  const jsonAnalysis = useMemo(
    () => parseSingleUpstreamJson(jsonText, selectedMultiKey, locale),
    [jsonText, selectedMultiKey, locale],
  );

  const handleFormJsonPaste = useCallback(
    (e: ClipboardEvent<HTMLInputElement>) => {
      const pasted = e.clipboardData.getData('text').trim();
      const candidate = resolveFormPastedJsonCandidate(pasted);
      if (!candidate) return;
      e.preventDefault();
      applyParsedCandidate(candidate);
      setJsonText(pasted);
      appToast.success(translate('upstreamsForm.paste.formJsonFilled'));
    },
    [applyParsedCandidate],
  );

  const handleSmartPaste = async () => {
    const raw = await readClipboardText();
    if (!raw) return;
    const hit = parseSmartPasteInput(raw);
    if (!hit) {
      appToast.error(
        translate('upstreamsForm.paste.unrecognizedTitle'),
        translate('upstreamsForm.paste.unrecognizedDesc'),
      );
      return;
    }

    if (hit.kind === 'json') {
      applyParsedCandidate(hit.candidate);
      const formatted = formatUpstreamJsonOnPaste(hit.rawJson, {
        overrideName: namePinnedByUser && name.trim() ? name.trim() : null,
      });
      setJsonText(formatted.text);
      patchErrors({ jsonEmpty: null });
      appToast.success(hit.summary);
      return;
    }

    if (hit.kind === 'url') {
      const nextHeaders =
        Object.keys(hit.headers).length > 0 ? kvMapToRows(hit.headers) : form.headersRows;
      patchForm({ transport: hit.transport, url: hit.url, headersRows: nextHeaders });
      if (!namePinnedByUser && !name.trim() && hit.suggestedName) setName(hit.suggestedName);
      patchErrors({ url: null, name: null, jsonEmpty: null });
    } else {
      const nextEnv = Object.keys(hit.env).length > 0 ? kvMapToRows(hit.env) : form.envRows;
      patchForm({ transport: 'stdio', command: hit.command, args: hit.args, envRows: nextEnv });
      if (!namePinnedByUser && !name.trim() && hit.suggestedName) setName(hit.suggestedName);
      patchErrors({ command: null, name: null, jsonEmpty: null });
    }
    if (mode === 'json') setMode('form');
    appToast.success(hit.summary);
  };

  const handleSwitchMode = (nextMode: ConfigMode) => {
    if (nextMode === mode) return;
    patchErrors({ jsonEmpty: null });
    if (nextMode === 'json') {
      if (isEdit) {
        if (!activeKvError) setJsonText(serializeUpstreamToJson(name, buildDefinition()));
      } else if (substantialForm && !activeKvError) {
        setJsonText(serializeUpstreamToJson(name, buildDefinition()));
      } else if (!jsonText.trim()) {
        setJsonText('');
      }
      setSelectedMultiKey(null);
      setIgnoredKeyNotice(null);
    } else if (jsonAnalysis.kind === 'multi' && jsonAnalysis.selected) {
      setSelectedMultiKey(null);
    }
    setMode(nextMode);
  };

  const applyParsedJsonResult = (
    res: ReturnType<typeof parseSingleUpstreamJson>,
    keepCurrentName?: boolean,
  ) => {
    if (res.kind === 'single') {
      if (selectedMultiKey !== null) setSelectedMultiKey(null);
      if (!res.item.fieldError) {
        applyParsedCandidate(res.item, keepCurrentName ? { keepCurrentName: true } : undefined);
      }
    } else if (res.kind === 'multi') {
      if (selectedMultiKey && !res.candidates.includes(selectedMultiKey)) {
        setSelectedMultiKey(null);
      } else if (res.selected && !res.selected.fieldError) {
        applyParsedCandidate(res.selected, keepCurrentName ? { keepCurrentName: true } : undefined);
      }
    } else {
      setIgnoredKeyNotice(null);
    }
  };

  const handleJsonInputChange = (nextRaw: string) => {
    setJsonText(nextRaw);
    if (isEdit) setJsonEdited(true);
    patchErrors({ jsonEmpty: null });
    applyParsedJsonResult(parseSingleUpstreamJson(nextRaw, selectedMultiKey));
  };

  const applyFormattedJsonString = (nextRaw: string) => {
    const overrideName =
      isEdit && detail ? detail.name : namePinnedByUser && name.trim() ? name.trim() : null;
    const res = formatUpstreamJsonOnPaste(nextRaw, {
      overrideName,
      selectedCandidate: selectedMultiKey,
    });
    setJsonText(res.text);
    if (isEdit) setJsonEdited(true);
    patchErrors({ jsonEmpty: null });
    applyParsedJsonResult(res.parsed, Boolean(overrideName));
    return res;
  };

  const handleJsonPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\r\n?/g, '\n');
    if (!pasted) return;
    e.preventDefault();
    const target = e.currentTarget;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const nextRaw = `${target.value.slice(0, start)}${pasted}${target.value.slice(end)}`;
    const res = applyFormattedJsonString(nextRaw);
    if (!res.formatted) {
      const caret = start + pasted.length;
      window.requestAnimationFrame(() => {
        if (document.activeElement === target) target.setSelectionRange(caret, caret);
      });
    }
  };

  const handleSelectMultiCandidate = (candidateKey: string) => {
    setSelectedMultiKey(candidateKey);
    if (isEdit) setJsonEdited(true);
    patchErrors({ jsonEmpty: null });
    const res = parseSingleUpstreamJson(jsonText, candidateKey);
    if (res.kind === 'multi' && res.selected && !res.selected.fieldError) {
      applyParsedCandidate(res.selected);
    }
  };

  const isJsonLockedOriginal = isEdit && hasRedactedSecrets && !showSecrets && !jsonEdited;
  const jsonBlockingError = resolveJsonBlockingError(mode, isJsonLockedOriginal, jsonAnalysis);
  const nameValidationError = useMemo(
    () => (isEdit || !name.trim() ? null : validateUpstreamSlug(name, locale)),
    [isEdit, name, locale],
  );

  const effectiveNameError = isEdit ? null : nameValidationError || errors.name;
  const effectiveUrlError =
    form.transport !== 'stdio'
      ? form.url.trim()
        ? validateRemoteUrl(form.url)
        : errors.url
      : null;
  const effectiveJsonError = jsonBlockingError || errors.jsonEmpty;
  const projectScopeError = useMemo(
    () =>
      validateProjectScope(
        { mode: form.projectScopeMode, projects: form.selectedProjects },
        locale,
      ),
    [form.projectScopeMode, form.selectedProjects, locale],
  );

  const resolveSubmissionPayload = (options?: { skipProjectScope?: boolean }) => {
    const validation = validateSheetSubmission({
      mode,
      isEdit,
      detail,
      name,
      form,
      isJsonLockedOriginal,
      jsonAnalysis,
      jsonBlockingError,
      activeKvError,
      idleSleepError,
      skipProjectScope: options?.skipProjectScope,
    });
    if (Object.keys(validation.errorPatch).length > 0) {
      patchErrors(validation.errorPatch);
      if (validation.errorPatch.managedReadyUrl) setFormAdvancedOpen(true);
    }
    if (!validation.ok) return null;
    return { cleanName: validation.cleanName, definition: buildDefinition() };
  };

  const currentDraft = useMemo(() => buildDefinition(), [buildDefinition]);
  const redactPreviewHasError = Boolean(
    activeKvError ||
      (mode === 'json' && jsonEdited && (jsonBlockingError || jsonAnalysis.kind === 'empty')),
  );
  const redactedPreview = useRedactedUpstreamPreview({
    open,
    isEdit,
    detail,
    draft: currentDraft,
    forceDraft: redactPreviewHasError,
    showSecrets,
    hasBlockingError: redactPreviewHasError,
  });

  const actions = useUpstreamSheetActions({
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
  });

  const requestClose = useCallback(() => {
    if (actions.saveBtnState === 'loading' || actions.deleting) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    onOpenChange(false);
  }, [actions.saveBtnState, actions.deleting, isDirty, onOpenChange]);

  const handleChangeTransport = (next: TransportKind) => {
    if (next === form.transport) return;
    patchForm({ transport: next });
    patchErrors({
      command: null,
      url: null,
      managedCommand: null,
      managedDockerImage: null,
      managedDockerContainer: null,
      managedDockerComposeFiles: null,
      managedReadyUrl: null,
    });
    actions.clearPreflight();
  };

  const handleSwitchDockerMode = (nextMode: DockerManagedMode) => {
    const shouldSuggestComposeTimeout =
      !isEdit &&
      nextMode === 'compose' &&
      !managedStartTimeoutTouched &&
      (form.managedStartTimeoutSec.trim() === '' || form.managedStartTimeoutSec.trim() === '30');
    patchForm({
      managedDockerMode: nextMode,
      ...(shouldSuggestComposeTimeout ? { managedStartTimeoutSec: '60' } : {}),
    });
    patchErrors({
      managedDockerImage: null,
      managedDockerContainer: null,
      managedDockerComposeFiles: null,
    });
    actions.clearPreflight();
  };

  const handleManagedStartTimeoutChange = (next: string) => {
    setManagedStartTimeoutTouched(true);
    patchForm({ managedStartTimeoutSec: next });
  };

  const handleProjectScopeModeChange = (nextMode: ProjectScopeMode) => {
    patchForm({ projectScopeMode: nextMode });
    patchErrors({ projectScope: null });
  };

  const handleToggleProjectScopeId = (projectId: string) => {
    const clean = projectId.trim();
    if (!clean) return;
    setForm((prev) => ({
      ...prev,
      selectedProjects: prev.selectedProjects.includes(clean)
        ? prev.selectedProjects.filter((item) => item !== clean)
        : [...prev.selectedProjects, clean],
    }));
    patchErrors({ projectScope: null });
  };

  const handleSwitchAgentMode = (nextMode: AgentVisibilityMode) => {
    patchForm({ agentMode: nextMode });
    patchErrors({ agent: null });
  };

  const handleToggleAgent = (clientId: string) => {
    const clean = normalizeVisibilityClientId(clientId);
    if (!clean) return;
    setForm((prev) => ({
      ...prev,
      selectedAgents: prev.selectedAgents.includes(clean)
        ? prev.selectedAgents.filter((item) => item !== clean)
        : [...prev.selectedAgents, clean],
    }));
    patchErrors({ agent: null });
  };

  const handleSelectIcon = (nextIcon: string | undefined) => {
    patchForm({ icon: nextIcon });
    setIconPickerOpen(false);
    if (mode === 'json' && jsonText.trim()) {
      const synced = syncServiceIconInJson(
        jsonText,
        normalizeUpstreamIconValue(nextIcon),
        selectedMultiKey,
      );
      if (synced !== jsonText) {
        setJsonText(synced);
        if (isEdit) setJsonEdited(true);
      }
    }
  };

  const handleNameChange = (next: string) => {
    setName(next);
    setNamePinnedByUser(next.trim().length > 0);
    patchErrors({ name: null });
    if (mode === 'json' && jsonText.trim()) {
      const synced = syncServiceNameInJson(jsonText, next);
      if (synced !== jsonText) setJsonText(synced);
    }
  };

  const handleFormatStandardJson = () => {
    setSelectedMultiKey(null);
    setJsonText(serializeUpstreamToJson(name, buildDefinition()));
    if (isEdit) setJsonEdited(true);
  };

  const handleInsertExample = (kind: 'stdio' | 'http') => {
    applyFormattedJsonString(JSON_EXAMPLE_TEMPLATES[kind]);
  };

  const handleClearJson = () => {
    setJsonText('');
    setSelectedMultiKey(null);
    setIgnoredKeyNotice(null);
    patchErrors({ jsonEmpty: null });
    if (!isEdit) {
      setForm((prev) => ({
        ...createDefaultUpstreamFormState(resolvedDefaultProjectId),
        projectScopeMode: prev.projectScopeMode,
        selectedProjects: prev.selectedProjects,
      }));
      setAliasExpanded(false);
      if (!namePinnedByUser) setName('');
    }
  };

  const expandAlias = () => {
    setAliasExpanded(true);
    setAliasAutoFocusSeq((s) => s + 1);
  };

  return {
    isEdit,
    mode,
    scope,
    name,
    form,
    errors,
    iconPickerOpen,
    setIconPickerOpen,
    showSecrets,
    toggleSecrets: () => setShowSecrets((v) => !v),
    aliasExpanded,
    aliasAutoFocusSeq,
    expandAlias,
    collapseAlias: () => setAliasExpanded(false),
    formAdvancedOpen,
    toggleFormAdvanced: () => setFormAdvancedOpen((v) => !v),
    confirmDiscardOpen,
    setConfirmDiscardOpen,
    registeredTokens,
    jsonText,
    selectedMultiKey,
    ignoredKeyNotice,
    hasRedactedSecrets,
    kvMaps,
    idleSleepError,
    isDirty,
    jsonAnalysis,
    isJsonLockedOriginal,
    jsonBlockingError,
    effectiveNameError,
    effectiveUrlError,
    effectiveJsonError,
    projectScopeError,
    redactPreviewHasError,
    redactedPreview,
    actions,
    isSubmitDisabledByJson: mode === 'json' && !isJsonLockedOriginal && Boolean(jsonBlockingError),
    isSubmitDisabledByProjectScope: Boolean(projectScopeError),
    resetKey: `${sessionSeq}:${detail?.serviceId ?? 'new'}`,
    patchForm,
    patchErrors,
    requestClose,
    handleFormJsonPaste,
    handleSmartPaste,
    handleSwitchMode,
    handleJsonInputChange,
    applyFormattedJsonString,
    handleJsonPaste,
    handleSelectMultiCandidate,
    handleChangeTransport,
    handleSwitchDockerMode,
    handleManagedStartTimeoutChange,
    handleProjectScopeModeChange,
    handleToggleProjectScopeId,
    handleSwitchAgentMode,
    handleToggleAgent,
    handleSelectIcon,
    handleNameChange,
    handleFormatStandardJson,
    handleInsertExample,
    handleClearJson,
  };
}

export type UpstreamSheetController = ReturnType<typeof useUpstreamSheetController>;
