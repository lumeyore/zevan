import type {
  DockerManagedMode,
  ManagedRuntimeKind,
  ManagedUpstreamConfig,
  SleepPolicy,
  TransportKind,
  UpstreamDef,
} from '@/lib/api';
import { kvToLines, normalizeVisibilityClientList } from '@/lib/format';

export interface UpstreamFormDraft {
  // 显示标题
  title: string;
  // 用途说明
  description: string;
  // 自定义图标标识
  icon: string;
  // 传输协议
  transport: TransportKind;
  // 复用范围
  share: string;
  // 启动超时秒数
  startupTimeoutSec: string;
  // 启用状态
  enabled: boolean;
  // 启动命令
  command: string;
  // 工作目录
  cwd: string;
  // 命令参数文本
  argsText: string;
  // 环境变量文本
  envText: string;
  // 远程服务地址
  url: string;
  // 请求头文本
  headersText: string;
  // 工具白名单文本
  allowCsv: string;
  // 工具黑名单文本
  denyCsv: string;
  // 客户端可见白名单
  agentsOnly: string[];
  // 休眠策略
  sleepPolicy?: SleepPolicy;
  // 空闲自动休眠秒数
  idleSleepSec?: number;
  // 托管运行配置
  managed?: ManagedUpstreamConfig;
}

export interface ParsedServiceCandidate {
  // 原始名称
  rawName: string | null;
  // 规整名称
  suggestedName: string | null;
  // 表单草稿值
  draft: UpstreamFormDraft;
  // 字段级校验错误
  fieldError: string | null;
}

export interface FormatUpstreamJsonOnPasteOptions {
  // 优先覆盖的服务名称
  overrideName?: string | null;
  // 多服务中已选中的键名
  selectedCandidate?: string | null;
}

export interface FormattedUpstreamJsonPasteResult {
  // 写回输入框的文本
  text: string;
  // 是否已格式化
  formatted: boolean;
  // 解析结果
  parsed: ParsedUpstreamJsonResult;
  // 最终解析出的服务名称
  resolvedName: string | null;
}

export type ParsedUpstreamJsonResult =
  | { kind: 'empty' }
  | { kind: 'error'; error: string }
  | {
      kind: 'multi';
      candidates: string[];
      selected: ParsedServiceCandidate | null;
    }
  | {
      kind: 'single';
      item: ParsedServiceCandidate;
    };

export const DEFAULT_UPSTREAM_ICON_ID = 'bridge';

/** 判断是否为普通键值对象 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验上游服务名称格式 */
export function validateUpstreamSlug(raw: string): string | null {
  const value = raw.trim();
  if (!value) {
    return '请填写服务名称';
  }
  if (value.length > 16) {
    return '服务名称长度须在 1 到 16 个字符之间';
  }
  if (value.startsWith('-') || value.endsWith('-')) {
    return '服务名称不能以连字符开头或结尾';
  }
  if (!/^[a-z0-9-]+$/.test(value)) {
    return '服务名称仅支持小写字母、数字和连字符';
  }
  if (value === 'zevan') {
    return '服务名称不能使用保留名称 zevan';
  }
  return null;
}

/** 校验服务图标标识格式，与后端 1..=32 位小写 slug 契约一致 */
export function validateUpstreamIconSlug(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    return '字段 "icon" 必须为字符串';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === DEFAULT_UPSTREAM_ICON_ID || lower === 'protocol-bridge') {
    return null;
  }
  if (trimmed.length > 32) {
    return '字段 "icon" 长度须在 1 到 32 个字符之间';
  }
  if (trimmed.startsWith('-') || trimmed.endsWith('-')) {
    return '字段 "icon" 不能以连字符开头或结尾';
  }
  if (!/^[a-z0-9-]+$/.test(trimmed)) {
    return '字段 "icon" 仅支持小写字母、数字和连字符';
  }
  return null;
}

/** 归一化持久化服务图标标识，默认别名返回 undefined，合法 slug 予以保留 */
export function normalizeUpstreamIconValue(icon?: string | null): string | undefined {
  const clean = (icon || '').trim().toLowerCase();
  if (!clean || clean === DEFAULT_UPSTREAM_ICON_ID || clean === 'protocol-bridge') {
    return undefined;
  }
  if (validateUpstreamIconSlug(clean) !== null) {
    return undefined;
  }
  return clean;
}

/** 将外部键名规整为合法服务名称 */
export function suggestUpstreamSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16)
    .replace(/-+$/g, '');
  return cleaned;
}

/** 判断对象是否直接具备单服务特征字段 */
function looksLikeBareServiceObject(obj: Record<string, unknown>): boolean {
  const serviceKeys = [
    'command',
    'url',
    'serverUrl',
    'httpUrl',
    'transport',
    'type',
    'args',
    'env',
    'headers',
    'cwd',
  ];
  return serviceKeys.some((k) => k in obj);
}

/** 解析键值字符串字典 */
function parseStringMap(
  raw: unknown,
  fieldLabel: string,
): { map?: Record<string, string>; error?: string } {
  if (raw === undefined || raw === null) {
    return { map: {} };
  }
  if (!isPlainObject(raw)) {
    return { error: `字段 "${fieldLabel}" 必须为 JSON 对象` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v);
    } else {
      return { error: `字段 "${fieldLabel}.${key}" 的值必须为字符串` };
    }
  }
  return { map: out };
}

/** 解析字符串数组字段 */
function parseStringArray(raw: unknown, fieldLabel: string): { list?: string[]; error?: string } {
  if (raw === undefined || raw === null) {
    return { list: [] };
  }
  if (!Array.isArray(raw)) {
    return { error: `字段 "${fieldLabel}" 必须为字符串数组` };
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      out.push(String(item));
    } else {
      return { error: `字段 "${fieldLabel}[${i}]" 必须为字符串` };
    }
  }
  return { list: out };
}

/** 剥离 JSON 注释与尾逗号 */
function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let noComments = '';
  let inString = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      noComments += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        noComments += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') {
          noComments += '\n';
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    noComments += ch;
    i += 1;
  }

  let out = '';
  inString = false;
  for (let idx = 0; idx < noComments.length; idx += 1) {
    const ch = noComments[idx];
    if (inString) {
      out += ch;
      if (ch === '\\' && idx + 1 < noComments.length) {
        out += noComments[idx + 1];
        idx += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let look = idx + 1;
      while (look < noComments.length && /\s/.test(noComments[look])) {
        look += 1;
      }
      if (noComments[look] === '}' || noComments[look] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/** 提取候选项对应的推荐服务名称 */
export function resolveCandidateServiceName(item: ParsedServiceCandidate): string | null {
  const suggested = item.suggestedName?.trim();
  if (suggested) return suggested;
  const raw = item.rawName?.trim();
  return raw || null;
}

type WrapperKind = 'mcpServers' | 'context_servers' | 'servers' | 'mcp.servers' | 'mcp';

/** 识别外层客户端包裹节点 */
function detectWrapperTable(
  parsed: Record<string, unknown>,
): { kind: WrapperKind; table: unknown } | null {
  if ('mcpServers' in parsed) {
    return { kind: 'mcpServers', table: parsed.mcpServers };
  }
  if ('context_servers' in parsed && !looksLikeBareServiceObject(parsed)) {
    return { kind: 'context_servers', table: parsed.context_servers };
  }
  if ('servers' in parsed && !looksLikeBareServiceObject(parsed)) {
    return { kind: 'servers', table: parsed.servers };
  }
  if ('mcp' in parsed && isPlainObject(parsed.mcp) && !looksLikeBareServiceObject(parsed)) {
    if ('servers' in parsed.mcp && !looksLikeBareServiceObject(parsed.mcp)) {
      return { kind: 'mcp.servers', table: parsed.mcp.servers };
    }
    return { kind: 'mcp', table: parsed.mcp };
  }
  return null;
}

/** 按原键序替换对象中的单个键名 */
function replaceObjectKey(
  obj: Record<string, unknown>,
  oldKey: string,
  newKey: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k === oldKey ? newKey : k] = v;
  }
  return out;
}

/** 校验可选字符串字段并返回去首尾空白的非空值 */
function parseOptionalTrimmedString(
  val: unknown,
  field: string,
): { value?: string; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'string') {
    return { error: `字段 "${field}" 必须为字符串` };
  }
  const trimmed = val.trim();
  return trimmed ? { value: trimmed } : {};
}

/** 校验可选布尔字段 */
function parseOptionalBoolean(val: unknown, field: string): { value?: boolean; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'boolean') {
    return { error: `字段 "${field}" 必须为布尔值` };
  }
  return { value: val };
}

/** 校验可选有限数值字段并按最小下限取整 */
function parseOptionalInt(
  val: unknown,
  field: string,
  min: 0 | 1,
): { value?: number; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'number' || !Number.isFinite(val) || (min === 1 ? val <= 0 : val < 0)) {
    return {
      error: min === 1 ? `字段 "${field}" 必须为大于 0 的数字` : `字段 "${field}" 必须为非负数字`,
    };
  }
  return { value: Math.max(min, Math.round(val)) };
}

/** 校验可选枚举字符串字段 */
function parseOptionalEnum<T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
  hint: string,
): { value?: T; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'string') {
    return { error: `字段 "${field}" 必须为字符串，支持 ${hint}` };
  }
  const clean = val.trim().toLowerCase() as T;
  if (allowed.includes(clean)) {
    return { value: clean };
  }
  return { error: `字段 "${field}" 取值无效 "${val}"，支持 ${hint}` };
}

/** 解析单个服务配置对象为表单草稿 */
function parseServiceEntryObject(
  rawName: string | null,
  obj: Record<string, unknown>,
): ParsedServiceCandidate {
  const suggested = rawName ? suggestUpstreamSlug(rawName) || null : null;
  const fail = (fieldError: string): ParsedServiceCandidate => ({
    rawName,
    suggestedName: suggested,
    draft: createEmptyDraft(),
    fieldError,
  });

  const nestedTransport = isPlainObject(obj.transport) ? obj.transport : null;
  const rawType =
    typeof nestedTransport?.type === 'string'
      ? nestedTransport.type.trim().toLowerCase()
      : typeof obj.transport === 'string'
        ? obj.transport.trim().toLowerCase()
        : typeof obj.type === 'string'
          ? obj.type.trim().toLowerCase()
          : '';

  const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : '';
  const rawUrlVal = obj.url ?? obj.serverUrl ?? obj.httpUrl ?? nestedTransport?.url;
  const rawUrl = typeof rawUrlVal === 'string' ? rawUrlVal.trim() : '';

  let transport: TransportKind = 'stdio';
  if (rawType) {
    if (rawType === 'stdio') {
      transport = 'stdio';
    } else if (
      rawType === 'http' ||
      rawType === 'remote' ||
      rawType === 'streamable-http' ||
      rawType === 'streamable_http' ||
      rawType === 'streamablehttp'
    ) {
      transport = 'http';
    } else if (rawType === 'sse') {
      transport = 'sse';
    } else {
      return fail(`不支持的传输类型 "${rawType}"，仅支持 stdio、http 或 sse`);
    }
  } else if (rawCommand && !rawUrl) {
    transport = 'stdio';
  } else if (rawUrl && !rawCommand) {
    transport = rawUrl.replace(/\/+$/, '').toLowerCase().endsWith('/sse') ? 'sse' : 'http';
  } else if (rawCommand && rawUrl) {
    return fail('配置不能同时包含 command 与 url，请明确单一传输方式');
  } else {
    return fail('缺少必填字段：STDIO 服务需填写 command，HTTP/SSE 服务需填写 url');
  }

  if (obj.command !== undefined && typeof obj.command !== 'string') {
    return fail('字段 "command" 必须为字符串');
  }
  if (rawUrlVal !== undefined && typeof rawUrlVal !== 'string') {
    return fail('字段 "url" 必须为字符串');
  }

  const argsParsed = parseStringArray(obj.args, 'args');
  if (argsParsed.error) return fail(argsParsed.error);

  const envParsed = parseStringMap(obj.env, 'env');
  if (envParsed.error) return fail(envParsed.error);

  const headersSource =
    obj.headers ?? obj.httpHeaders ?? obj.http_headers ?? nestedTransport?.headers;
  const headersParsed = parseStringMap(headersSource, 'headers');
  if (headersParsed.error) return fail(headersParsed.error);

  if (obj.cwd !== undefined && typeof obj.cwd !== 'string') {
    return fail('字段 "cwd" 必须为字符串');
  }

  let share = '__default__';
  if (typeof obj.share === 'string' && obj.share.trim()) {
    const s = obj.share.trim().toLowerCase();
    if (s === 'session' || s === 'project' || s === 'global') {
      share = s;
    } else if (s !== 'auto' && s !== '__default__') {
      return fail(`字段 "share" 取值无效 "${obj.share}"，支持 session、project 或 global`);
    }
  }

  let startupTimeoutSec = '3000';
  if (obj.startupTimeoutSec !== undefined && obj.startupTimeoutSec !== null) {
    const sec = Number(obj.startupTimeoutSec);
    if (!Number.isFinite(sec) || sec <= 0) {
      return fail('超时时间必须为大于 0 的数字');
    }
    startupTimeoutSec = String(Math.max(1, Math.round(sec)));
  } else if (obj.timeout !== undefined && obj.timeout !== null) {
    const ms = Number(obj.timeout);
    if (!Number.isFinite(ms) || ms <= 0) {
      return fail('超时时间必须为大于 0 的数字');
    }
    startupTimeoutSec = String(Math.max(1, Math.round(ms / 1000)));
  }

  const enabled = !(obj.disabled === true || obj.enabled === false || obj.enable === false);

  let allowCsv = '';
  let denyCsv = '';
  if (obj.tools !== undefined) {
    if (!isPlainObject(obj.tools)) {
      return fail('字段 "tools" 必须为包含 allow / deny 的对象');
    }
    const allowParsed = parseStringArray(obj.tools.allow, 'tools.allow');
    if (allowParsed.error) return fail(allowParsed.error);
    const denyParsed = parseStringArray(obj.tools.deny, 'tools.deny');
    if (denyParsed.error) return fail(denyParsed.error);
    allowCsv = (allowParsed.list || []).join(', ');
    denyCsv = (denyParsed.list || []).join(', ');
  }

  let agentsOnly: string[] = [];
  if (obj.agents !== undefined && obj.agents !== null) {
    if (!isPlainObject(obj.agents)) {
      return fail('字段 "agents" 必须为包含 only 数组的对象');
    }
    const onlyParsed = parseStringArray(obj.agents.only, 'agents.only');
    if (onlyParsed.error) return fail(onlyParsed.error);
    agentsOnly = normalizeVisibilityClientList(onlyParsed.list);
  }

  const iconErr = validateUpstreamIconSlug(obj.icon);
  if (iconErr) return fail(iconErr);

  const explicitTitle = typeof obj.title === 'string' ? obj.title.trim() : '';
  const cleanRawName = rawName ? rawName.trim() : '';
  const fallbackTitle =
    !explicitTitle && cleanRawName && cleanRawName !== (suggested || '') ? cleanRawName : '';

  const sleepPolicyParsed = parseOptionalEnum<SleepPolicy>(
    obj.sleepPolicy,
    'sleepPolicy',
    ['on_demand', 'always_on', 'manual'],
    'on_demand、always_on 或 manual',
  );
  if (sleepPolicyParsed.error) return fail(sleepPolicyParsed.error);
  const sleepPolicy = sleepPolicyParsed.value;

  const idleSleepParsed = parseOptionalInt(obj.idleSleepSec, 'idleSleepSec', 0);
  if (idleSleepParsed.error) return fail(idleSleepParsed.error);
  const idleSleepSec = idleSleepParsed.value;

  let managed: ManagedUpstreamConfig | undefined;
  if (obj.managed !== undefined && obj.managed !== null) {
    if (!isPlainObject(obj.managed)) {
      return fail('字段 "managed" 必须为 JSON 对象');
    }
    const m = obj.managed;
    if (m.enabled !== undefined && typeof m.enabled !== 'boolean') {
      return fail('字段 "managed.enabled" 必须为布尔值');
    }
    const runtimeParsed = parseOptionalEnum<ManagedRuntimeKind>(
      m.runtime,
      'managed.runtime',
      ['binary', 'python', 'node', 'docker'],
      'binary、python、node 或 docker',
    );
    if (runtimeParsed.error) return fail(runtimeParsed.error);
    const runtime: ManagedRuntimeKind = runtimeParsed.value ?? 'binary';

    const mCommand = parseOptionalTrimmedString(m.command, 'managed.command');
    if (mCommand.error) return fail(mCommand.error);
    const mCwd = parseOptionalTrimmedString(m.cwd, 'managed.cwd');
    if (mCwd.error) return fail(mCwd.error);
    const mReadyUrl = parseOptionalTrimmedString(m.readyUrl, 'managed.readyUrl');
    if (mReadyUrl.error) return fail(mReadyUrl.error);

    const mArgsParsed = parseStringArray(m.args, 'managed.args');
    if (mArgsParsed.error) return fail(mArgsParsed.error);
    const mEnvParsed = parseStringMap(m.env, 'managed.env');
    if (mEnvParsed.error) return fail(mEnvParsed.error);

    const startTimeoutParsed = parseOptionalInt(m.startTimeoutSec, 'managed.startTimeoutSec', 1);
    if (startTimeoutParsed.error) return fail(startTimeoutParsed.error);
    const stopGraceParsed = parseOptionalInt(m.stopGraceSec, 'managed.stopGraceSec', 1);
    if (stopGraceParsed.error) return fail(stopGraceParsed.error);
    const autoRestartParsed = parseOptionalBoolean(m.autoRestart, 'managed.autoRestart');
    if (autoRestartParsed.error) return fail(autoRestartParsed.error);
    const maxRestartsParsed = parseOptionalInt(m.maxRestarts, 'managed.maxRestarts', 0);
    if (maxRestartsParsed.error) return fail(maxRestartsParsed.error);

    let docker: ManagedUpstreamConfig['docker'];
    if (m.docker !== undefined && m.docker !== null) {
      if (!isPlainObject(m.docker)) {
        return fail('字段 "managed.docker" 必须为 JSON 对象');
      }
      const dm = m.docker;
      const dModeParsed = parseOptionalEnum<DockerManagedMode>(
        dm.mode,
        'managed.docker.mode',
        ['managed', 'attach', 'compose'],
        'managed、attach 或 compose',
      );
      if (dModeParsed.error) return fail(dModeParsed.error);
      const dContainer = parseOptionalTrimmedString(
        dm.containerName,
        'managed.docker.containerName',
      );
      if (dContainer.error) return fail(dContainer.error);
      const dImage = parseOptionalTrimmedString(dm.image, 'managed.docker.image');
      if (dImage.error) return fail(dImage.error);
      const dNetwork = parseOptionalTrimmedString(dm.networkMode, 'managed.docker.networkMode');
      if (dNetwork.error) return fail(dNetwork.error);
      const dPortsParsed = parseStringArray(dm.ports, 'managed.docker.ports');
      if (dPortsParsed.error) return fail(dPortsParsed.error);
      const dVolumesParsed = parseStringArray(dm.volumes, 'managed.docker.volumes');
      if (dVolumesParsed.error) return fail(dVolumesParsed.error);
      const dExtraArgsParsed = parseStringArray(dm.extraArgs, 'managed.docker.extraArgs');
      if (dExtraArgsParsed.error) return fail(dExtraArgsParsed.error);
      const dComposeFiles = parseStringArray(dm.composeFiles, 'managed.docker.composeFiles');
      if (dComposeFiles.error) return fail(dComposeFiles.error);
      const dComposeProject = parseOptionalTrimmedString(
        dm.composeProject,
        'managed.docker.composeProject',
      );
      if (dComposeProject.error) return fail(dComposeProject.error);
      const dComposeEnvFile = parseOptionalTrimmedString(
        dm.composeEnvFile,
        'managed.docker.composeEnvFile',
      );
      if (dComposeEnvFile.error) return fail(dComposeEnvFile.error);
      const dComposeServices = parseStringArray(
        dm.composeServices,
        'managed.docker.composeServices',
      );
      if (dComposeServices.error) return fail(dComposeServices.error);

      docker = {
        mode: dModeParsed.value ?? 'managed',
        ...(dContainer.value ? { containerName: dContainer.value } : {}),
        ...(dImage.value ? { image: dImage.value } : {}),
        ...(dNetwork.value ? { networkMode: dNetwork.value } : {}),
        ...(dPortsParsed.list?.length ? { ports: dPortsParsed.list } : {}),
        ...(dVolumesParsed.list?.length ? { volumes: dVolumesParsed.list } : {}),
        ...(dExtraArgsParsed.list?.length ? { extraArgs: dExtraArgsParsed.list } : {}),
        ...(dComposeFiles.list?.length ? { composeFiles: dComposeFiles.list } : {}),
        ...(dComposeProject.value ? { composeProject: dComposeProject.value } : {}),
        ...(dComposeEnvFile.value ? { composeEnvFile: dComposeEnvFile.value } : {}),
        ...(dComposeServices.list?.length ? { composeServices: dComposeServices.list } : {}),
      };
    }

    managed = {
      enabled: Boolean(m.enabled),
      runtime,
      ...(mCommand.value ? { command: mCommand.value } : {}),
      args: mArgsParsed.list || [],
      ...(mCwd.value ? { cwd: mCwd.value } : {}),
      env: mEnvParsed.map || {},
      ...(docker ? { docker } : {}),
      ...(mReadyUrl.value ? { readyUrl: mReadyUrl.value } : {}),
      ...(startTimeoutParsed.value !== undefined
        ? { startTimeoutSec: startTimeoutParsed.value }
        : {}),
      ...(stopGraceParsed.value !== undefined ? { stopGraceSec: stopGraceParsed.value } : {}),
      ...(autoRestartParsed.value !== undefined ? { autoRestart: autoRestartParsed.value } : {}),
      ...(maxRestartsParsed.value !== undefined ? { maxRestarts: maxRestartsParsed.value } : {}),
    };
  }

  const draft: UpstreamFormDraft = {
    title: explicitTitle || fallbackTitle,
    description: typeof obj.description === 'string' ? obj.description.trim() : '',
    icon: normalizeUpstreamIconValue(typeof obj.icon === 'string' ? obj.icon : undefined) ?? '',
    transport,
    share,
    startupTimeoutSec,
    enabled,
    command: transport === 'stdio' ? rawCommand : 'npx',
    cwd: typeof obj.cwd === 'string' ? obj.cwd.trim() : '',
    argsText: (argsParsed.list || []).join('\n'),
    envText: kvToLines(envParsed.map, '='),
    url: transport !== 'stdio' ? rawUrl : '',
    headersText: kvToLines(headersParsed.map, ': '),
    allowCsv,
    denyCsv,
    agentsOnly,
    ...(sleepPolicy ? { sleepPolicy } : {}),
    ...(idleSleepSec !== undefined ? { idleSleepSec } : {}),
    ...(managed ? { managed } : {}),
  };

  let fieldError: string | null = null;
  if (transport === 'stdio' && !rawCommand) {
    fieldError = 'STDIO 服务必须提供非空 "command" 字段';
  } else if (transport !== 'stdio') {
    if (!rawUrl) {
      fieldError = `${transport.toUpperCase()} 服务必须提供非空 "url" 字段`;
    } else if (
      !rawUrl.startsWith('http://') &&
      !rawUrl.startsWith('https://') &&
      !rawUrl.startsWith('${')
    ) {
      fieldError = '服务 "url" 必须以 http:// 或 https:// 开头';
    }
  }

  return {
    rawName,
    suggestedName: suggested,
    draft,
    fieldError,
  };
}

/** 创建空白表单草稿 */
function createEmptyDraft(): UpstreamFormDraft {
  return {
    title: '',
    description: '',
    icon: '',
    transport: 'stdio',
    share: '__default__',
    startupTimeoutSec: '3000',
    enabled: true,
    command: '',
    cwd: '',
    argsText: '',
    envText: '',
    url: '',
    headersText: '',
    allowCsv: '',
    denyCsv: '',
    agentsOnly: [],
  };
}

/** 解析单服务 JSON 并识别多服务 */
export function parseSingleUpstreamJson(
  raw: string,
  selectedCandidate?: string | null,
): ParsedUpstreamJsonResult {
  const cleaned = stripJsonCommentsAndTrailingCommas(raw).trim();
  if (!cleaned) {
    return { kind: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '格式不合法';
    return { kind: 'error', error: `JSON 语法错误：${msg}` };
  }

  if (!isPlainObject(parsed)) {
    return { kind: 'error', error: '根节点必须为 JSON 对象' };
  }

  // 解析客户端常见外层包裹结构
  const wrapper = detectWrapperTable(parsed);
  const wrapperLabel = wrapper?.kind ?? 'mcpServers';
  const wrapperTable = wrapper?.table;

  if (wrapperTable !== undefined) {
    if (!isPlainObject(wrapperTable)) {
      return { kind: 'error', error: `"${wrapperLabel}" 字段必须为 JSON 对象` };
    }
    const keys = Object.keys(wrapperTable).filter((k) => k.trim().length > 0);
    if (keys.length === 0) {
      return { kind: 'error', error: `"${wrapperLabel}" 中未包含任何服务配置` };
    }
    if (keys.length > 1) {
      const hitKey =
        selectedCandidate && keys.includes(selectedCandidate) ? selectedCandidate : null;
      let selected: ParsedServiceCandidate | null = null;
      if (hitKey) {
        const entryVal = wrapperTable[hitKey];
        selected = isPlainObject(entryVal)
          ? parseServiceEntryObject(hitKey, entryVal)
          : {
              rawName: hitKey,
              suggestedName: suggestUpstreamSlug(hitKey) || null,
              draft: createEmptyDraft(),
              fieldError: `服务 "${hitKey}" 的配置值必须为 JSON 对象`,
            };
      }
      return { kind: 'multi', candidates: keys, selected };
    }
    const singleKey = keys[0];
    const singleVal = wrapperTable[singleKey];
    if (!isPlainObject(singleVal)) {
      return { kind: 'error', error: `服务 "${singleKey}" 的配置值必须为 JSON 对象` };
    }
    return { kind: 'single', item: parseServiceEntryObject(singleKey, singleVal) };
  }

  // 解析顶层裸服务对象
  if (looksLikeBareServiceObject(parsed)) {
    const bareName =
      typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null;
    return { kind: 'single', item: parseServiceEntryObject(bareName, parsed) };
  }

  // 解析带服务名的单层对象
  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  if (topKeys.length === 0) {
    return {
      kind: 'error',
      error: 'JSON 对象为空，请填写 command（STDIO）或 url（HTTP/SSE）',
    };
  }
  const allValuesAreObjects = topKeys.every((k) => isPlainObject(parsed[k]));
  if (!allValuesAreObjects) {
    return {
      kind: 'error',
      error: '缺少必填字段：STDIO 服务需提供 command，HTTP/SSE 服务需提供 url',
    };
  }

  if (topKeys.length > 1) {
    const hitKey =
      selectedCandidate && topKeys.includes(selectedCandidate) ? selectedCandidate : null;
    const selected = hitKey
      ? parseServiceEntryObject(hitKey, parsed[hitKey] as Record<string, unknown>)
      : null;
    return { kind: 'multi', candidates: topKeys, selected };
  }

  const onlyKey = topKeys[0];
  return {
    kind: 'single',
    item: parseServiceEntryObject(onlyKey, parsed[onlyKey] as Record<string, unknown>),
  };
}

/** 同步更新 JSON 文本中的单服务名称 */
export function syncServiceNameInJson(rawJson: string, nextName: string): string {
  const cleanName = nextName.trim();
  if (!cleanName) {
    return rawJson;
  }

  const cleaned = stripJsonCommentsAndTrailingCommas(rawJson).trim();
  if (!cleaned) {
    return rawJson;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rawJson;
  }

  if (!isPlainObject(parsed)) {
    return rawJson;
  }

  const wrapper = detectWrapperTable(parsed);
  if (wrapper) {
    if (!isPlainObject(wrapper.table)) {
      return rawJson;
    }
    const keys = Object.keys(wrapper.table).filter((k) => k.trim().length > 0);
    if (keys.length !== 1) {
      return rawJson;
    }
    const singleKey = keys[0];
    if (!isPlainObject(wrapper.table[singleKey]) || singleKey === cleanName) {
      return rawJson;
    }
    const nextTable = replaceObjectKey(wrapper.table, singleKey, cleanName);
    let updated: Record<string, unknown>;
    if (wrapper.kind === 'mcp.servers' && isPlainObject(parsed.mcp)) {
      updated = { ...parsed, mcp: { ...parsed.mcp, servers: nextTable } };
    } else {
      updated = { ...parsed, [wrapper.kind]: nextTable };
    }
    return JSON.stringify(updated, null, 2);
  }

  if (looksLikeBareServiceObject(parsed)) {
    if (typeof parsed.name === 'string' && parsed.name.trim() === cleanName) {
      return rawJson;
    }
    const updated: Record<string, unknown> =
      'name' in parsed ? { ...parsed, name: cleanName } : { name: cleanName, ...parsed };
    return JSON.stringify(updated, null, 2);
  }

  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  if (topKeys.length === 1 && isPlainObject(parsed[topKeys[0]])) {
    const onlyKey = topKeys[0];
    if (onlyKey === cleanName) {
      return rawJson;
    }
    return JSON.stringify(replaceObjectKey(parsed, onlyKey, cleanName), null, 2);
  }

  return rawJson;
}

/** 更新单个服务对象中的图标字段 */
function applyServiceIconField(
  entry: Record<string, unknown>,
  cleanIcon: string | undefined,
): { next: Record<string, unknown>; changed: boolean } {
  if (!cleanIcon) {
    if (!('icon' in entry)) {
      return { next: entry, changed: false };
    }
    const { icon: _removed, ...rest } = entry;
    return { next: rest, changed: true };
  }

  if (typeof entry.icon === 'string' && entry.icon === cleanIcon) {
    return { next: entry, changed: false };
  }

  if ('icon' in entry) {
    return { next: { ...entry, icon: cleanIcon }, changed: true };
  }

  if ('name' in entry) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      out[k] = v;
      if (k === 'name') {
        out.icon = cleanIcon;
      }
    }
    return { next: out, changed: true };
  }

  return { next: { icon: cleanIcon, ...entry }, changed: true };
}

/** 同步更新 JSON 文本中的单服务图标 */
export function syncServiceIconInJson(
  rawJson: string,
  nextIcon?: string | null,
  selectedCandidate?: string | null,
): string {
  const cleaned = stripJsonCommentsAndTrailingCommas(rawJson).trim();
  if (!cleaned) {
    return rawJson;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rawJson;
  }

  if (!isPlainObject(parsed)) {
    return rawJson;
  }

  const cleanIcon = normalizeUpstreamIconValue(nextIcon);

  const wrapper = detectWrapperTable(parsed);
  if (wrapper) {
    if (!isPlainObject(wrapper.table)) {
      return rawJson;
    }
    const keys = Object.keys(wrapper.table).filter((k) => k.trim().length > 0);
    const targetKey =
      keys.length === 1
        ? keys[0]
        : selectedCandidate && keys.includes(selectedCandidate)
          ? selectedCandidate
          : null;
    if (!targetKey) {
      return rawJson;
    }
    const entry = wrapper.table[targetKey];
    if (!isPlainObject(entry)) {
      return rawJson;
    }
    const { next: nextEntry, changed } = applyServiceIconField(entry, cleanIcon);
    if (!changed) {
      return rawJson;
    }
    const nextTable: Record<string, unknown> = {
      ...wrapper.table,
      [targetKey]: nextEntry,
    };
    let updated: Record<string, unknown>;
    if (wrapper.kind === 'mcp.servers' && isPlainObject(parsed.mcp)) {
      updated = { ...parsed, mcp: { ...parsed.mcp, servers: nextTable } };
    } else {
      updated = { ...parsed, [wrapper.kind]: nextTable };
    }
    return JSON.stringify(updated, null, 2);
  }

  if (looksLikeBareServiceObject(parsed)) {
    const { next: updated, changed } = applyServiceIconField(parsed, cleanIcon);
    if (!changed) {
      return rawJson;
    }
    return JSON.stringify(updated, null, 2);
  }

  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  const targetKey =
    topKeys.length === 1
      ? topKeys[0]
      : selectedCandidate && topKeys.includes(selectedCandidate)
        ? selectedCandidate
        : null;
  if (targetKey && isPlainObject(parsed[targetKey])) {
    const { next: nextEntry, changed } = applyServiceIconField(
      parsed[targetKey] as Record<string, unknown>,
      cleanIcon,
    );
    if (!changed) {
      return rawJson;
    }
    return JSON.stringify({ ...parsed, [targetKey]: nextEntry }, null, 2);
  }

  return rawJson;
}

/** 解析并格式化粘贴的上游 JSON */
export function formatUpstreamJsonOnPaste(
  raw: string,
  options?: FormatUpstreamJsonOnPasteOptions,
): FormattedUpstreamJsonPasteResult {
  const selectedCandidate = options?.selectedCandidate;
  const initialParsed = parseSingleUpstreamJson(raw, selectedCandidate);
  if (
    initialParsed.kind === 'empty' ||
    initialParsed.kind === 'error' ||
    (initialParsed.kind === 'single' && initialParsed.item.fieldError)
  ) {
    return {
      text: raw,
      formatted: false,
      parsed: initialParsed,
      resolvedName: null,
    };
  }

  const cleaned = stripJsonCommentsAndTrailingCommas(raw).trim();
  let nextText = JSON.stringify(JSON.parse(cleaned), null, 2);
  let nextParsed: ParsedUpstreamJsonResult = initialParsed;
  let resolvedName: string | null = null;

  if (initialParsed.kind === 'single') {
    const override = options?.overrideName?.trim() || '';
    if (override) {
      nextText = syncServiceNameInJson(nextText, override);
      nextParsed = parseSingleUpstreamJson(nextText, selectedCandidate);
      resolvedName = override;
    } else {
      resolvedName = resolveCandidateServiceName(initialParsed.item);
    }
  }

  return {
    text: nextText,
    formatted: true,
    parsed: nextParsed,
    resolvedName,
  };
}

/** 序列化上游配置为单服务 JSON */
export function serializeUpstreamToJson(name: string, def: UpstreamDef): string {
  const serverKey = name.trim() || 'example-server';
  const entry: Record<string, unknown> = {};

  if (def.title?.trim()) {
    entry.title = def.title.trim();
  }
  if (def.description?.trim()) {
    entry.description = def.description.trim();
  }
  const normalizedIcon = normalizeUpstreamIconValue(def.icon);
  if (normalizedIcon) {
    entry.icon = normalizedIcon;
  }

  if (def.transport === 'stdio') {
    entry.command = def.command || '';
    entry.args = def.args || [];
    if (def.env && Object.keys(def.env).length > 0) {
      entry.env = def.env;
    }
    if (def.cwd?.trim()) {
      entry.cwd = def.cwd.trim();
    }
    if (def.share) {
      entry.share = def.share;
    }
  } else {
    entry.type = def.transport;
    entry.url = def.url || '';
    if (def.headers && Object.keys(def.headers).length > 0) {
      entry.headers = def.headers;
    }
  }

  if (def.startupTimeoutSec && def.startupTimeoutSec !== 3000) {
    entry.startupTimeoutSec = def.startupTimeoutSec;
  }
  if (def.enabled === false) {
    entry.enabled = false;
  }
  const allow = def.tools?.allow || [];
  const deny = def.tools?.deny || [];
  if (allow.length > 0 || deny.length > 0) {
    entry.tools = {
      ...(allow.length > 0 ? { allow } : {}),
      ...(deny.length > 0 ? { deny } : {}),
    };
  }

  const only = normalizeVisibilityClientList(def.agents?.only);
  if (only.length > 0) {
    entry.agents = { only };
  }
  if (def.sleepPolicy && def.sleepPolicy !== 'on_demand') {
    entry.sleepPolicy = def.sleepPolicy;
  }
  if (def.idleSleepSec !== undefined && def.idleSleepSec !== 600) {
    entry.idleSleepSec = def.idleSleepSec;
  }
  if (def.transport !== 'stdio' && def.managed?.enabled) {
    entry.managed = def.managed;
  }

  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: entry,
      },
    },
    null,
    2,
  );
}
