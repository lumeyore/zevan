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
  ShareScope,
  SleepPolicy,
  TransportKind,
  UpstreamDef,
  UpstreamDetail,
} from '@/lib/api';
import { formatShareScope } from '@/lib/format';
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
  agent: null,
  jsonEmpty: null,
};

/** 解析空格或逗号分隔的 Compose 子服务名称列表并去重 */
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

/** 创建新建服务时的默认表单状态 */
export function createDefaultUpstreamFormState(): UpstreamSheetFormState {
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
    agentMode: 'all',
    selectedAgents: [],
  };
}

/** 从已有上游详情构造编辑态表单状态 */
export function formStateFromDetail(detail: UpstreamDetail): UpstreamSheetFormState {
  const d = detail.definition;
  const rd = detail.redactedDefinition;
  const vis = deriveAgentVisibilityState(d.agents?.only);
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
    agentMode: vis.mode,
    selectedAgents: vis.items,
  };
}

/** 从解析后的 JSON 候选草稿构造表单状态 */
export function formStateFromDraft(
  draft: UpstreamFormDraft,
  detail?: UpstreamDetail | null,
): UpstreamSheetFormState {
  const vis = deriveAgentVisibilityState(draft.agentsOnly);
  const origDef = detail?.definition;
  const origRedacted = detail?.redactedDefinition;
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
    agentMode: vis.mode,
    selectedAgents: vis.items,
  };
}

/** 判断添加态表单是否已填写可序列化为有效 JSON 的实质连接配置 */
export function hasSubstantialFormConfig(form: UpstreamSheetFormState): boolean {
  if (form.transport === 'stdio') {
    return form.command.trim().length > 0;
  }
  return form.url.trim().length > 0;
}

/** 生成用于折叠态「高级设置」右侧展示的极简摘要 */
export function buildAdvancedSummary(form: UpstreamSheetFormState): string {
  const parts: string[] = [];
  const timeoutSec = Number(form.startupTimeoutSec) || 3000;
  const hasToolFilter = Boolean(form.allowCsv.trim() || form.denyCsv.trim());

  if (form.transport === 'stdio') {
    parts.push(`超时 ${timeoutSec}s`);
    parts.push(form.share === '__default__' ? '复用自动' : formatShareScope(form.share));
    if (form.cwd.trim()) parts.push('自定义目录');
    if (hasToolFilter) parts.push('工具过滤');
  } else if (form.managedEnabled) {
    const startSec = Number(form.managedStartTimeoutSec) || 30;
    parts.push(`启动超时 ${startSec}s`);
    parts.push(form.managedAutoRestart ? '自动重启' : '不自动重启');
    if (form.managedReadyUrl.trim()) parts.push('就绪探测');
    else if (hasToolFilter) parts.push('工具过滤');
  } else {
    parts.push(`超时 ${timeoutSec}s`);
    if (hasToolFilter) parts.push('工具过滤');
    if (form.description.trim()) parts.push('含用途说明');
  }

  return parts.slice(0, 3).join(' · ');
}

/** 归一化非空键值行用于脏草稿快照比对 */
function normalizeKvSnapshot(rows: readonly KvRow[]): Array<[string, string]> {
  return rows
    .filter((row) => row.key.trim().length > 0 || row.value.length > 0)
    .map((row) => [row.key.trim(), row.value]);
}

/** 生成用于判断抽屉是否存在未保存修改的规范化快照 */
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
    agentMode: form.agentMode,
    def,
    env: normalizeKvSnapshot(form.envRows),
    headers: normalizeKvSnapshot(form.headersRows),
    managedEnv: normalizeKvSnapshot(form.managedEnvRows),
  });
}

/** 将表单状态与已解析键值表装配为后端 `UpstreamDef` */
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

/** 汇总当前表单各键值行的映射结果与错误 */
export function resolveFormKvMaps(form: UpstreamSheetFormState, detail?: UpstreamDetail | null) {
  const origDef = detail?.definition;
  const origRedacted = detail?.redactedDefinition;
  const env = kvRowsToMap(form.envRows, origDef?.env, origRedacted?.env);
  const headers = kvRowsToMap(form.headersRows, origDef?.headers, origRedacted?.headers);
  const managedEnv = kvRowsToMap(
    form.managedEnvRows,
    origDef?.managed?.env,
    origRedacted?.managed?.env,
  );
  return { env, headers, managedEnv };
}

/** 校验托管模式核心必填项，供预检与提交共用 */
export function validateManagedCoreFields(
  form: UpstreamSheetFormState,
): Partial<UpstreamSheetErrors> | null {
  if (form.managedRuntime !== 'docker') {
    if (!form.managedCommand.trim()) {
      return { managedCommand: '请填写托管启动命令' };
    }
    return null;
  }
  if (form.managedDockerMode === 'attach') {
    if (!form.managedDockerContainerName.trim()) {
      return { managedDockerContainer: '请填写要绑定的容器名称或 ID' };
    }
    return null;
  }
  if (form.managedDockerMode === 'compose') {
    if (parseLines(form.managedDockerComposeFilesText).length === 0) {
      return { managedDockerComposeFiles: '请至少填写一个 Compose 编排文件路径' };
    }
    return null;
  }
  if (!form.managedDockerImage.trim()) {
    return { managedDockerImage: '请填写 Docker 镜像名称' };
  }
  return null;
}

/** 校验表单模式下的全部提交字段并返回错误补丁 */
export function validateFormModeFields(form: UpstreamSheetFormState): {
  hasError: boolean;
  patch: Partial<UpstreamSheetErrors>;
} {
  const patch: Partial<UpstreamSheetErrors> = {};
  let hasError = false;

  if (form.transport === 'stdio' && !form.command.trim()) {
    patch.command = '请填写启动命令';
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
          patch.managedReadyUrl = '就绪探测 URL 须以 http://、https:// 或环境变量模板开头';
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

/** 汇总 JSON 模式下的阻断性行内错误 */
export function resolveJsonBlockingError(
  mode: ConfigMode,
  isJsonLockedOriginal: boolean,
  jsonAnalysis: ReturnType<typeof parseSingleUpstreamJson>,
): string | null {
  if (mode !== 'json' || isJsonLockedOriginal || jsonAnalysis.kind === 'empty') return null;
  if (jsonAnalysis.kind === 'error') return jsonAnalysis.error;
  if (jsonAnalysis.kind === 'multi') {
    if (!jsonAnalysis.selected) {
      return '本抽屉仅配置单个 MCP 服务，请从上方点选 1 个服务导入后再继续';
    }
    return jsonAnalysis.selected.fieldError;
  }
  return jsonAnalysis.item.fieldError;
}

/** 统一校验当前抽屉提交数据并返回错误补丁与规范服务名 */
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
  } = params;
  let hasError = false;
  const errorPatch: Partial<UpstreamSheetErrors> = {};

  if (mode === 'json' && !isJsonLockedOriginal) {
    if (jsonAnalysis.kind === 'empty') {
      errorPatch.jsonEmpty = '请先填写或粘贴 MCP 服务 JSON 配置';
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
