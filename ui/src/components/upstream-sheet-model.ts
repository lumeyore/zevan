import { normalizeProjectScope, validateProjectScope } from '@/components/project-scope-popover';
import { normalizeUpstreamIconValue } from '@/components/upstream-icon';
import { type KvRow, kvMapToRows, kvRowsToMap, kvTextToRows } from '@/components/upstream-kv-field';
import {
  parseLines,
  resolveIdleSleepSec,
  validateRemoteUrl,
} from '@/components/upstream-sheet-fields';
import {
  type AgentVisibilityMode,
  buildAgentVisibilityRules,
  deriveAgentVisibilityState,
  validateAgentVisibilityState,
} from '@/components/upstream-visibility-editor';
import type {
  DockerManagedMode,
  ManagedRuntimeKind,
  ManagedUpstreamConfig,
  ProjectScope,
  ProjectScopeMode,
  ResolvedLanguage,
  ShareScope,
  SleepPolicy,
  TransportKind,
  UpstreamDef,
  UpstreamDetail,
} from '@/lib/api';
import { formatShareScope } from '@/lib/format';
import { translate } from '@/lib/locale-store';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import {
  type parseSingleUpstreamJson,
  type UpstreamFormDraft,
  validateUpstreamSlug,
} from '@/lib/upstream-json';

export type ConfigMode = 'form' | 'json';

export interface UpstreamSheetFormState {
  title: string;
  description: string;
  icon: string | undefined;
  transport: TransportKind;
  share: string;
  startupTimeoutSec: string;
  enabled: boolean;
  command: string;
  cwd: string;
  args: string[];
  envRows: KvRow[];
  url: string;
  headersRows: KvRow[];
  allowCsv: string;
  denyCsv: string;
  sleepPolicy: SleepPolicy;
  idleSleepMinutes: string;
  managedEnabled: boolean;
  managedRuntime: ManagedRuntimeKind;
  managedCommand: string;
  managedArgs: string[];
  managedCwd: string;
  managedEnvRows: KvRow[];
  managedDockerMode: DockerManagedMode;
  managedDockerImage: string;
  managedDockerContainerName: string;
  managedDockerNetworkMode: string;
  managedDockerPortsText: string;
  managedDockerVolumesText: string;
  managedDockerExtraArgsText: string;
  managedDockerComposeFilesText: string;
  managedDockerComposeProject: string;
  managedDockerComposeEnvFile: string;
  managedDockerComposeServicesText: string;
  managedReadyUrl: string;
  managedStartTimeoutSec: string;
  managedStopGraceSec: string;
  managedAutoRestart: boolean;
  managedMaxRestarts: string;
  projectScopeMode: ProjectScopeMode;
  selectedProjects: string[];
  agentMode: AgentVisibilityMode;
  selectedAgents: string[];
}

export interface UpstreamSheetErrors {
  name: string | null;
  command: string | null;
  url: string | null;
  managedCommand: string | null;
  managedDockerImage: string | null;
  managedDockerContainer: string | null;
  managedDockerComposeFiles: string | null;
  managedReadyUrl: string | null;
  projectScope: string | null;
  agent: string | null;
  jsonEmpty: string | null;
}

export const EMPTY_SHEET_ERRORS: UpstreamSheetErrors = {
  name: null,
  command: null,
  url: null,
  managedCommand: null,
  managedDockerImage: null,
  managedDockerContainer: null,
  managedDockerComposeFiles: null,
  managedReadyUrl: null,
  projectScope: null,
  agent: null,
  jsonEmpty: null,
};

/** Parse space- or comma-separated Compose sub-service names and deduplicate */
export function parseComposeServices(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const trimmed = part.trim();
    if (trimmed && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

function managedFieldsFromConfig(
  m?: ManagedUpstreamConfig | null,
  redactedManagedEnv?: Record<string, string>,
) {
  return {
    managedEnabled: Boolean(m?.enabled),
    managedRuntime: m?.runtime ?? ('binary' as ManagedRuntimeKind),
    managedCommand: m?.command || '',
    managedArgs: [...(m?.args || [])],
    managedCwd: m?.cwd || '',
    managedEnvRows: kvMapToRows(m?.env, redactedManagedEnv),
    managedDockerMode: m?.docker?.mode ?? ('managed' as DockerManagedMode),
    managedDockerImage: m?.docker?.image || '',
    managedDockerContainerName: m?.docker?.containerName || '',
    managedDockerNetworkMode: m?.docker?.networkMode || '',
    managedDockerPortsText: (m?.docker?.ports || []).join('\n'),
    managedDockerVolumesText: (m?.docker?.volumes || []).join('\n'),
    managedDockerExtraArgsText: (m?.docker?.extraArgs || []).join('\n'),
    managedDockerComposeFilesText: (m?.docker?.composeFiles || []).join('\n'),
    managedDockerComposeProject: m?.docker?.composeProject || '',
    managedDockerComposeEnvFile: m?.docker?.composeEnvFile || '',
    managedDockerComposeServicesText: (m?.docker?.composeServices || []).join(' '),
    managedReadyUrl: m?.readyUrl || '',
    managedStartTimeoutSec: String(m?.startTimeoutSec ?? 30),
    managedStopGraceSec: String(m?.stopGraceSec ?? 5),
    managedAutoRestart: m?.autoRestart ?? true,
    managedMaxRestarts: String(m?.maxRestarts ?? 3),
  };
}

/** Create default form state for adding a new service */
export function createDefaultUpstreamFormState(defaultProjectId?: string): UpstreamSheetFormState {
  const cleanProjectId = defaultProjectId?.trim();
  return {
    title: '',
    description: '',
    icon: undefined,
    transport: 'stdio',
    share: '__default__',
    startupTimeoutSec: '3000',
    enabled: true,
    command: '',
    cwd: '',
    args: [],
    envRows: [],
    url: '',
    headersRows: [],
    allowCsv: '',
    denyCsv: '',
    sleepPolicy: 'on_demand',
    idleSleepMinutes: '10',
    ...managedFieldsFromConfig(undefined),
    projectScopeMode: cleanProjectId ? 'selected' : 'unassigned',
    selectedProjects: cleanProjectId ? [cleanProjectId] : [],
    agentMode: 'all',
    selectedAgents: [],
  };
}

/** Construct edit-mode form state from existing upstream detail */
export function formStateFromDetail(detail: UpstreamDetail): UpstreamSheetFormState {
  const d = detail.definition;
  const rd = detail.redactedDefinition;
  const vis = deriveAgentVisibilityState(d.agents?.only);
  const ps = resolveUpstreamProjectScope(detail);
  return {
    title: d.title || '',
    description: d.description || '',
    icon: normalizeUpstreamIconValue(d.icon),
    transport: d.transport || 'stdio',
    share: d.share || '__default__',
    startupTimeoutSec: String(d.startupTimeoutSec ?? 3000),
    enabled: d.enabled !== false,
    command: d.command || '',
    cwd: d.cwd || '',
    args: [...(d.args || [])],
    envRows: kvMapToRows(d.env, rd.env),
    url: d.url || '',
    headersRows: kvMapToRows(d.headers, rd.headers),
    allowCsv: (d.tools?.allow || []).join(', '),
    denyCsv: (d.tools?.deny || []).join(', '),
    sleepPolicy: d.sleepPolicy ?? 'on_demand',
    idleSleepMinutes: String(Math.max(1, Math.round((d.idleSleepSec ?? 600) / 60))),
    ...managedFieldsFromConfig(d.managed, rd.managed?.env),
    projectScopeMode: ps.mode,
    selectedProjects: ps.projects,
    agentMode: vis.mode,
    selectedAgents: vis.items,
  };
}

/** Construct form state from a parsed JSON candidate draft while preserving projectScope */
export function formStateFromDraft(
  draft: UpstreamFormDraft,
  detail?: UpstreamDetail | null,
  currentProjectScope?: ProjectScope,
): UpstreamSheetFormState {
  const vis = deriveAgentVisibilityState(draft.agentsOnly);
  const origDef = detail?.definition;
  const origRedacted = detail?.redactedDefinition;
  const ps = currentProjectScope
    ? normalizeProjectScope(currentProjectScope)
    : detail
      ? resolveUpstreamProjectScope(detail)
      : { mode: 'unassigned' as const, projects: [] };
  return {
    title: draft.title,
    description: draft.description,
    icon: normalizeUpstreamIconValue(draft.icon),
    transport: draft.transport,
    share: draft.share,
    startupTimeoutSec: draft.startupTimeoutSec,
    enabled: draft.enabled,
    command: draft.transport === 'stdio' ? draft.command : '',
    cwd: draft.cwd,
    args: parseLines(draft.argsText),
    envRows: kvTextToRows(draft.envText, origDef?.env, origRedacted?.env),
    url: draft.url,
    headersRows: kvTextToRows(draft.headersText, origDef?.headers, origRedacted?.headers),
    allowCsv: draft.allowCsv,
    denyCsv: draft.denyCsv,
    sleepPolicy: draft.sleepPolicy ?? 'on_demand',
    idleSleepMinutes: String(Math.max(1, Math.round((draft.idleSleepSec ?? 600) / 60))),
    ...managedFieldsFromConfig(draft.managed, origRedacted?.managed?.env),
    projectScopeMode: ps.mode,
    selectedProjects: ps.projects,
    agentMode: vis.mode,
    selectedAgents: vis.items,
  };
}

/** Check whether add-mode form has substantive connection config serializable to valid JSON */
export function hasSubstantialFormConfig(form: UpstreamSheetFormState): boolean {
  if (form.transport === 'stdio') {
    return form.command.trim().length > 0;
  }
  return form.url.trim().length > 0;
}

export function buildAdvancedSummary(form: UpstreamSheetFormState): string {
  const parts: string[] = [];
  const timeoutSec = Number(form.startupTimeoutSec) || 3000;
  const hasToolFilter = Boolean(form.allowCsv.trim() || form.denyCsv.trim());

  if (form.transport === 'stdio') {
    parts.push(translate('upstreamsForm.model.summaryTimeout', { sec: timeoutSec }));
    parts.push(
      form.share === '__default__'
        ? translate('upstreamsForm.model.summaryShareAuto')
        : formatShareScope(form.share),
    );
    if (form.cwd.trim()) parts.push(translate('upstreamsForm.model.summaryCustomCwd'));
    if (hasToolFilter) parts.push(translate('upstreamsForm.model.summaryToolFilter'));
  } else if (form.managedEnabled) {
    const startSec = Number(form.managedStartTimeoutSec) || 30;
    parts.push(translate('upstreamsForm.model.summaryStartTimeout', { sec: startSec }));
    parts.push(
      form.managedAutoRestart
        ? translate('upstreamsForm.model.summaryAutoRestart')
        : translate('upstreamsForm.model.summaryNoAutoRestart'),
    );
    if (form.managedReadyUrl.trim()) parts.push(translate('upstreamsForm.model.summaryReadyProbe'));
    else if (hasToolFilter) parts.push(translate('upstreamsForm.model.summaryToolFilter'));
  } else {
    parts.push(translate('upstreamsForm.model.summaryTimeout', { sec: timeoutSec }));
    if (hasToolFilter) parts.push(translate('upstreamsForm.model.summaryToolFilter'));
    if (form.description.trim()) parts.push(translate('upstreamsForm.model.summaryHasDesc'));
  }

  return parts.slice(0, 3).join(' · ');
}

/** Normalize non-empty key-value rows for dirty-draft snapshot comparison */
function normalizeKvSnapshot(rows: readonly KvRow[]): Array<[string, string]> {
  return rows
    .filter((row) => row.key.trim().length > 0 || row.value.length > 0)
    .map((row) => [row.key.trim(), row.value]);
}

/** Generate canonical snapshot to detect unsaved drawer changes */
export function buildSheetDirtySnapshot(params: {
  scope: string;
  name: string;
  form: UpstreamSheetFormState;
  detail?: UpstreamDetail | null;
}): string {
  const { scope, name, form, detail } = params;
  const kv = resolveFormKvMaps(form, detail);
  const def = buildUpstreamDefinition(form, {
    env: kv.env.map,
    headers: kv.headers.map,
    managedEnv: kv.managedEnv.map,
  });
  return JSON.stringify({
    scope,
    name: name.trim(),
    projectScopeMode: form.projectScopeMode,
    selectedProjects: [...form.selectedProjects].sort(),
    agentMode: form.agentMode,
    def,
    env: normalizeKvSnapshot(form.envRows),
    headers: normalizeKvSnapshot(form.headersRows),
    managedEnv: normalizeKvSnapshot(form.managedEnvRows),
  });
}

/** Assemble backend `UpstreamDef` from form state and resolved key-value maps */
export function buildUpstreamDefinition(
  form: UpstreamSheetFormState,
  maps: {
    env: Record<string, string>;
    headers: Record<string, string>;
    managedEnv: Record<string, string>;
  },
): UpstreamDef {
  const parseCsv = (s: string) =>
    s
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

  const agents = buildAgentVisibilityRules({
    mode: form.agentMode,
    items: form.selectedAgents,
  });
  const idleSleepSec = resolveIdleSleepSec(form.idleSleepMinutes);
  const isDockerExternalEnv =
    form.managedRuntime === 'docker' &&
    (form.managedDockerMode === 'attach' || form.managedDockerMode === 'compose');

  const def: UpstreamDef = {
    transport: form.transport,
    enabled: form.enabled,
    startupTimeoutSec: Number(form.startupTimeoutSec) || 3000,
    tools: {
      allow: parseCsv(form.allowCsv),
      deny: parseCsv(form.denyCsv),
    },
    agents,
    projectScope: normalizeProjectScope({
      mode: form.projectScopeMode,
      projects: form.selectedProjects,
    }),
  };
  if (form.title.trim()) def.title = form.title.trim();
  if (form.description.trim()) def.description = form.description.trim();
  const normalizedIcon = normalizeUpstreamIconValue(form.icon);
  if (normalizedIcon) def.icon = normalizedIcon;
  if (form.transport === 'stdio' && form.share !== '__default__') {
    def.share = form.share as ShareScope;
  }

  if (form.transport === 'stdio') {
    def.command = form.command.trim();
    def.args = [...form.args];
    def.env = maps.env;
    if (form.cwd.trim()) def.cwd = form.cwd.trim();
    def.sleepPolicy = form.sleepPolicy;
    def.idleSleepSec = idleSleepSec;
  } else {
    def.url = form.url.trim();
    def.headers = maps.headers;
    if (form.managedEnabled) {
      const startTimeout = Math.max(1, Math.min(600, Number(form.managedStartTimeoutSec) || 30));
      const stopGrace = Math.max(1, Math.min(120, Number(form.managedStopGraceSec) || 5));
      const maxRestarts = Math.max(0, Math.min(20, Number(form.managedMaxRestarts) || 0));
      const managed: ManagedUpstreamConfig = {
        enabled: true,
        runtime: form.managedRuntime,
        args: form.managedRuntime === 'docker' ? [] : [...form.managedArgs],
        env: isDockerExternalEnv ? {} : maps.managedEnv,
        startTimeoutSec: startTimeout,
        stopGraceSec: stopGrace,
        autoRestart: form.managedAutoRestart,
        maxRestarts,
      };
      if (form.managedRuntime !== 'docker') {
        if (form.managedCommand.trim()) managed.command = form.managedCommand.trim();
        if (form.managedCwd.trim()) managed.cwd = form.managedCwd.trim();
      } else if (form.managedDockerMode === 'compose') {
        const composeFiles = parseLines(form.managedDockerComposeFilesText);
        const composeServices = parseComposeServices(form.managedDockerComposeServicesText);
        managed.docker = {
          mode: 'compose',
          composeFiles,
          ...(form.managedDockerComposeProject.trim()
            ? { composeProject: form.managedDockerComposeProject.trim() }
            : {}),
          ...(form.managedDockerComposeEnvFile.trim()
            ? { composeEnvFile: form.managedDockerComposeEnvFile.trim() }
            : {}),
          ...(composeServices.length > 0 ? { composeServices } : {}),
        };
      } else {
        managed.docker = {
          mode: form.managedDockerMode,
          image:
            form.managedDockerMode === 'managed'
              ? form.managedDockerImage.trim() || undefined
              : undefined,
          containerName: form.managedDockerContainerName.trim() || undefined,
          ...(form.managedDockerMode === 'managed' && form.managedDockerNetworkMode.trim()
            ? { networkMode: form.managedDockerNetworkMode.trim() }
            : {}),
          ports:
            form.managedDockerMode === 'managed' ? parseLines(form.managedDockerPortsText) : [],
          volumes:
            form.managedDockerMode === 'managed' ? parseLines(form.managedDockerVolumesText) : [],
          extraArgs:
            form.managedDockerMode === 'managed' ? parseLines(form.managedDockerExtraArgsText) : [],
        };
      }
      if (form.managedReadyUrl.trim()) {
        managed.readyUrl = form.managedReadyUrl.trim();
      }
      def.managed = managed;
      def.sleepPolicy = form.sleepPolicy;
      def.idleSleepSec = idleSleepSec;
    }
  }
  return def;
}

/** Aggregate resolved key-value maps and validation errors across all form KV rows */
export function resolveFormKvMaps(
  form: UpstreamSheetFormState,
  detail?: UpstreamDetail | null,
  locale?: ResolvedLanguage,
) {
  const origDef = detail?.definition;
  const origRedacted = detail?.redactedDefinition;
  const env = kvRowsToMap(form.envRows, origDef?.env, origRedacted?.env, locale);
  const headers = kvRowsToMap(form.headersRows, origDef?.headers, origRedacted?.headers, locale);
  const managedEnv = kvRowsToMap(
    form.managedEnvRows,
    origDef?.managed?.env,
    origRedacted?.managed?.env,
    locale,
  );
  return { env, headers, managedEnv };
}

export function validateManagedCoreFields(
  form: UpstreamSheetFormState,
): Partial<UpstreamSheetErrors> | null {
  if (form.managedRuntime !== 'docker') {
    if (!form.managedCommand.trim()) {
      return { managedCommand: translate('upstreamsForm.model.errManagedCommand') };
    }
    return null;
  }
  if (form.managedDockerMode === 'attach') {
    if (!form.managedDockerContainerName.trim()) {
      return { managedDockerContainer: translate('upstreamsForm.model.errDockerContainer') };
    }
    return null;
  }
  if (form.managedDockerMode === 'compose') {
    if (parseLines(form.managedDockerComposeFilesText).length === 0) {
      return { managedDockerComposeFiles: translate('upstreamsForm.model.errComposeFiles') };
    }
    return null;
  }
  if (!form.managedDockerImage.trim()) {
    return { managedDockerImage: translate('upstreamsForm.model.errDockerImage') };
  }
  return null;
}

export function validateFormModeFields(form: UpstreamSheetFormState): {
  hasError: boolean;
  patch: Partial<UpstreamSheetErrors>;
} {
  const patch: Partial<UpstreamSheetErrors> = {};
  let hasError = false;

  if (form.transport === 'stdio' && !form.command.trim()) {
    patch.command = translate('upstreamsForm.model.errCommand');
    hasError = true;
  }
  if (form.transport !== 'stdio') {
    const uErr = validateRemoteUrl(form.url);
    if (uErr) {
      patch.url = uErr;
      hasError = true;
    }
    if (form.managedEnabled) {
      const managedErr = validateManagedCoreFields(form);
      if (managedErr) {
        Object.assign(patch, managedErr);
        hasError = true;
      }
      if (form.managedReadyUrl.trim()) {
        const rErr = validateRemoteUrl(form.managedReadyUrl);
        if (rErr) {
          patch.managedReadyUrl = translate('upstreamsForm.model.errReadyUrl');
          hasError = true;
        }
      }
    }
  }
  const agentErr = validateAgentVisibilityState({
    mode: form.agentMode,
    items: form.selectedAgents,
  });
  if (agentErr) {
    patch.agent = agentErr;
    hasError = true;
  }
  return { hasError, patch };
}

export function resolveJsonBlockingError(
  mode: ConfigMode,
  isJsonLockedOriginal: boolean,
  jsonAnalysis: ReturnType<typeof parseSingleUpstreamJson>,
): string | null {
  if (mode !== 'json' || isJsonLockedOriginal || jsonAnalysis.kind === 'empty') return null;
  if (jsonAnalysis.kind === 'error') return jsonAnalysis.error;
  if (jsonAnalysis.kind === 'multi') {
    if (!jsonAnalysis.selected) {
      return translate('upstreamsForm.model.errSelectOneMulti');
    }
    return jsonAnalysis.selected.fieldError;
  }
  return jsonAnalysis.item.fieldError;
}

/** Validate drawer submission data and return field error patch and normalized service name */
export function validateSheetSubmission(params: {
  mode: ConfigMode;
  isEdit: boolean;
  detail: UpstreamDetail | null;
  name: string;
  form: UpstreamSheetFormState;
  isJsonLockedOriginal: boolean;
  jsonAnalysis: ReturnType<typeof parseSingleUpstreamJson>;
  jsonBlockingError: string | null;
  activeKvError: string | null;
  idleSleepError: string | null;
  skipProjectScope?: boolean;
}): { ok: boolean; cleanName: string; errorPatch: Partial<UpstreamSheetErrors> } {
  const {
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
    skipProjectScope = false,
  } = params;
  let hasError = false;
  const errorPatch: Partial<UpstreamSheetErrors> = {};

  if (mode === 'json' && !isJsonLockedOriginal) {
    if (jsonAnalysis.kind === 'empty') {
      errorPatch.jsonEmpty = translate('upstreamsForm.model.errJsonEmpty');
      hasError = true;
    } else if (jsonBlockingError) {
      hasError = true;
    }
  }

  const cleanName = isEdit && detail ? detail.name : name.trim();
  const slugErr = isEdit ? null : validateUpstreamSlug(cleanName);
  if (slugErr) {
    errorPatch.name = slugErr;
    hasError = true;
  }

  if (!skipProjectScope) {
    const projectScopeErr = validateProjectScope({
      mode: form.projectScopeMode,
      projects: form.selectedProjects,
    });
    if (projectScopeErr) {
      errorPatch.projectScope = projectScopeErr;
      hasError = true;
    }
  }

  if (mode === 'form') {
    const formRes = validateFormModeFields(form);
    if (formRes.hasError) {
      Object.assign(errorPatch, formRes.patch);
      hasError = true;
    }
  }

  const ok = !activeKvError && !(mode === 'form' && idleSleepError) && !hasError;
  return { ok, cleanName, errorPatch };
}
