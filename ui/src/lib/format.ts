import type { ManagedRuntimeKind, OverrideSource, SleepPolicy, TransportKind } from '@/lib/api';

export const TOOL_TOKEN_WARN_THRESHOLD = 1000;
export const SERVICE_TOKEN_WARN_THRESHOLD = 8000;
export const TOTAL_TOKEN_WARN_THRESHOLD = 30000;

/**
 * 全站统一 Token 估算格式化函数，恒定输出 `k` 缩写
 * - `count <= 0` → `~0k`
 * - `1 <= count < 1000` → 两位小数加 `k`，`< 10` 至少 `~0.01k`
 * - `1000 <= count < 100000` → 一位小数加 `k`
 * - `count >= 100000` → 取整加 `k`
 */
export function formatTokensK(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return '~0k';
  }
  if (count < 1000) {
    const hundredths = Math.max(1, Math.round(count / 10));
    if (hundredths >= 100) {
      return '~1.0k';
    }
    return `~${(hundredths / 100).toFixed(2)}k`;
  }
  if (count < 100000) {
    const tenths = Math.round(count / 100);
    if (tenths >= 1000) {
      return '~100k';
    }
    return `~${(tenths / 10).toFixed(1)}k`;
  }
  return `~${Math.round(count / 1000)}k`;
}

/** 格式化带正负号的 Token 增量估算 */
export function formatTokensDeltaK(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) {
    return '~0k';
  }
  const sign = delta > 0 ? '+' : '-';
  return `${sign}${formatTokensK(Math.abs(delta))}`;
}

/** 格式化工具描述精简节省的 Token 估算 */
export function formatTokensSavedK(saved: number): string {
  if (!Number.isFinite(saved) || saved === 0) {
    return '无变化';
  }
  if (saved > 0) {
    return `省 ${formatTokensK(saved)}`;
  }
  return `增 ${formatTokensK(Math.abs(saved))}`;
}

/** 生成悬停提示用的精确估算说明 */
export function formatTokensTooltip(count: number, prefix = '估算约'): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  return `${prefix} ${formatTokensK(safe)}（${safe.toLocaleString('en-US')}），实际消耗因模型分词器略有差异`;
}

export const TOTAL_MEMORY_WARN_BYTES = 256 * 1024 * 1024;
export const TOTAL_MEMORY_HIGH_BYTES = 512 * 1024 * 1024;
export const PROCESS_MEMORY_WARN_BYTES = 128 * 1024 * 1024;
export const PROCESS_MEMORY_HIGH_BYTES = 256 * 1024 * 1024;

export type MemoryUsageLevel = 'unknown' | 'normal' | 'warn' | 'high';
export type MemoryUsageScope = 'total' | 'process';

/** 按总内存或单进程阈值计算内存色阶档位 */
export function resolveMemoryUsageLevel(
  bytes?: number | null,
  scope: MemoryUsageScope = 'total',
): MemoryUsageLevel {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return 'unknown';
  const warnAt = scope === 'total' ? TOTAL_MEMORY_WARN_BYTES : PROCESS_MEMORY_WARN_BYTES;
  const highAt = scope === 'total' ? TOTAL_MEMORY_HIGH_BYTES : PROCESS_MEMORY_HIGH_BYTES;
  if (bytes >= highAt) return 'high';
  if (bytes >= warnAt) return 'warn';
  return 'normal';
}

/** 格式化内存占用字节数 */
export function formatMemoryBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return '< 1 MB';
  return `${Math.round(mb)} MB`;
}

/** 格式化休眠策略与空闲超时短文案 */
export function formatSleepPolicyLabel(policy?: SleepPolicy | null, idleSleepSec?: number): string {
  switch (policy) {
    case 'always_on':
      return '常驻运行';
    case 'manual':
      return '手动启停';
    default: {
      const sec = idleSleepSec ?? 600;
      if (sec <= 0) return '按需 · 不自动休眠';
      if (sec >= 60) {
        return `按需 · ${Math.round(sec / 60)}m`;
      }
      return `按需 · ${sec}s`;
    }
  }
}

/** 格式化托管运行方式中文标签 */
export function formatManagedRuntimeLabel(runtime?: ManagedRuntimeKind | null): string {
  switch (runtime) {
    case 'binary':
      return '本地程序';
    case 'python':
      return 'Python 托管';
    case 'node':
      return 'Node 托管';
    case 'docker':
      return 'Docker 托管';
    default:
      return '托管进程';
  }
}

/** 格式化工具自定义来源展示文案 */
export function formatOverrideSourceLabel(source?: OverrideSource): string {
  if (source === 'client') return '客户端自定义';
  if (source === 'default') return '默认自定义';
  return '已自定义';
}

/** 校验带保留名限制的作用域标识 */
function validateScopedIdentifier(
  raw: string,
  label: string,
  invalidCharsMessage: string,
): string | null {
  const value = raw.trim();
  if (!value) {
    return `请输入${label}`;
  }
  if (value.length > 64) {
    return `${label}长度必须在 1 到 64 个字符之间`;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return invalidCharsMessage;
  }
  const lower = value.toLowerCase();
  if (lower === 'global' || lower === '__global__') {
    return `${label} 不能使用保留名称 ${lower}`;
  }
  return null;
}

/** 校验工具别名后缀，匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` */
export function validateToolAliasSuffix(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 64) {
    return '工具别名后缀长度必须在 1 到 64 个字符之间';
  }
  if (!/^[A-Za-z0-9]/.test(value)) {
    return '工具别名后缀必须以英文字母或数字开头';
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    return '工具别名后缀仅允许英文字母、数字、.、_ 和 -';
  }
  return null;
}

export { getUpstreamStatusMeta, type UpstreamStatusMeta } from '@/lib/upstream-health';

export function formatTime(ts?: number | null): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * 将毫秒耗时格式化为自适应时间单位
 * - 非有限值或空值显示为 `—`，负数钳制为 `0 ms`
 * - `< 1000 ms` 显示整数毫秒，四舍五入达 `1000 ms` 进位为 `1.00 s`
 * - `1000 ms <= ms < 60_000 ms` 显示 2 位小数秒，四舍五入达 `60.00 s` 进位为 `1m 0s`
 * - `60_000 ms <= ms < 3_600_000 ms` 显示分秒，达 60 分钟进位至小时
 * - `>= 3_600_000 ms` 显示时分秒
 */
export function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);

  const roundedMs = Math.round(clamped);
  if (roundedMs < 1000) {
    return `${roundedMs} ms`;
  }

  const centiSeconds = Math.round(clamped / 10);
  if (centiSeconds < 6000) {
    return `${(centiSeconds / 100).toFixed(2)} s`;
  }

  const totalSeconds = Math.round(clamped / 1000);
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

/**
 * 返回带千分位的精确毫秒文本
 */
export function formatDurationExactMs(ms?: number | null): string | undefined {
  if (ms == null || !Number.isFinite(ms)) return undefined;
  const clamped = Math.max(0, Math.round(ms));
  return `${clamped.toLocaleString('en-US')} ms`;
}

export function formatShareScope(share?: string | null): string {
  switch (share) {
    case 'auto':
    case '__default__':
      return '自动';
    case 'session':
      return '按会话独占';
    case 'project':
      return '按项目复用';
    case 'global':
      return '全局共享';
    default:
      return '自动';
  }
}

export function kvToLines(map?: Record<string, string>, separator = '='): string {
  if (!map) return '';
  return Object.entries(map)
    .map(([k, v]) => `${k}${separator}${v}`)
    .join('\n');
}

export interface KvParseResult {
  map: Record<string, string>;
  count: number;
  error: string | null;
}

function stripTrailingCommas(input: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j += 1;
      if (input[j] === '}' || input[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function unwrapQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1);
    }
  }
  return s;
}

/**
 * 解析 Headers 或环境变量文本，兼容 JSON、冒号与等号格式
 */
export function parseKvInput(raw: string): KvParseResult {
  const trimmedAll = raw.trim();
  if (!trimmedAll) {
    return { map: {}, count: 0, error: null };
  }

  if (trimmedAll.startsWith('{')) {
    try {
      const parsed = JSON.parse(stripTrailingCommas(trimmedAll));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { map: {}, count: 0, error: '需为 JSON 对象' };
      }
      const map: Record<string, string> = {};
      for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
        const key = rawKey.trim();
        if (!key) continue;
        if (
          typeof rawVal === 'string' ||
          typeof rawVal === 'number' ||
          typeof rawVal === 'boolean'
        ) {
          map[key] = String(rawVal).trim();
        } else {
          return { map: {}, count: 0, error: `字段 ${key} 的值需为字符串` };
        }
      }
      return { map, count: Object.keys(map).length, error: null };
    } catch {
      return { map: {}, count: 0, error: 'JSON 格式错误，请检查引号或括号' };
    }
  }

  const map: Record<string, string> = {};
  const rows = raw.split(/\r?\n/);
  for (let i = 0; i < rows.length; i += 1) {
    const trimmed = rows[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    const colonIdx = trimmed.indexOf(':');
    const eqIdx = trimmed.indexOf('=');

    let sepIdx = -1;
    if (colonIdx > 0 && eqIdx > 0) {
      sepIdx = Math.min(colonIdx, eqIdx);
    } else if (colonIdx > 0) {
      sepIdx = colonIdx;
    } else if (eqIdx > 0) {
      sepIdx = eqIdx;
    }

    if (sepIdx <= 0) {
      return {
        map: {},
        count: 0,
        error: `第 ${i + 1} 行格式无效，支持 JSON、Key: Value 或 Key=Value`,
      };
    }

    const rawKey = trimmed.slice(0, sepIdx).trim();
    let rawVal = trimmed.slice(sepIdx + 1).trim();
    const key = unwrapQuotes(rawKey).trim();
    if (!key || /\s/.test(key)) {
      return {
        map: {},
        count: 0,
        error: `第 ${i + 1} 行键名无效`,
      };
    }

    // 兼容粘贴不带外层花括号的单行 JSON 属性，例如 `"X-API-Key": "xxx",`
    if (
      rawVal.endsWith(',') &&
      ((rawVal.startsWith('"') && rawVal.slice(0, -1).trim().endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.slice(0, -1).trim().endsWith("'")))
    ) {
      rawVal = rawVal.slice(0, -1).trim();
    }
    const val = unwrapQuotes(rawVal).trim();
    map[key] = val;
  }

  return { map, count: Object.keys(map).length, error: null };
}

export interface FormattedConnectionError {
  summary: string;
  detail: string;
}

function stripRustTypeNoise(text: string): string {
  let out = text;
  // 剥离多层泛型路径，例如 rmcp::transport::worker::WorkerTransport<...>
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(/[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*)+<[^<>]*>/g, '');
    if (next === out) break;
    out = next;
  }
  out = out
    .replace(/[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*){2,}/g, '')
    .replace(/^(?:Streamable HTTP|SSE|stdio)\s*MCP\s*握手失败[:：]\s*/i, '')
    .replace(/Send\s+message\s+error\s*/gi, '')
    .replace(/Transport\s*(?:\[[^\]]*\]\s*)?(?:send\s+|worker\s+)?error[:：]?\s*/gi, '')
    .replace(/Client\s+error[:：]?\s*/gi, '')
    .replace(/Worker\s+error[:：]?\s*/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s*[:：]\s*[:：]\s*/g, ': ')
    .replace(/^\s*[:：,-]+\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out;
}

/**
 * 清洗后端原始连接错误为标题与折行详情
 */
export function formatConnectionError(raw?: string | null): FormattedConnectionError {
  const source = (raw || '').trim();
  if (!source) {
    return { summary: '连接失败', detail: '' };
  }

  const lower = source.toLowerCase();
  let summary = '';

  if (/\b401\b/.test(source) || lower.includes('unauthorized') || lower.includes('auth required')) {
    summary = 'HTTP 401 Unauthorized';
  } else if (/\b403\b/.test(source) || lower.includes('forbidden')) {
    summary = 'HTTP 403 Forbidden';
  } else if (/\b404\b/.test(source) || lower.includes('not found')) {
    summary = 'HTTP 404 Not Found';
  } else {
    const httpStatus = source.match(/\b([45]\d{2})\b/);
    if (httpStatus) {
      summary = `HTTP ${httpStatus[1]}`;
    } else if (
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      source.includes('超时')
    ) {
      summary = '连接超时';
    } else if (lower.includes('connection refused') || source.includes('积极拒绝')) {
      summary = '目标服务拒绝连接';
    } else if (lower.includes('error sending request for url')) {
      summary = '无法连接目标服务';
    } else if (
      lower.includes('dns') ||
      lower.includes('failed to lookup') ||
      lower.includes('resolve')
    ) {
      summary = '域名解析失败';
    } else if (source.includes('请求头')) {
      summary = 'HTTP Headers 无效';
    } else if (lower.includes('invalid url') || source.includes('URL 非法')) {
      summary = 'URL 格式无效';
    }
  }

  const cleaned = stripRustTypeNoise(source);
  if (!summary) {
    const firstLine = cleaned.split(/\r?\n/)[0] || source;
    summary = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
  }

  const detail = cleaned && cleaned.toLowerCase() !== summary.toLowerCase() ? cleaned : '';
  return { summary, detail };
}

/** 格式化上游连接端点文本 */
export function formatUpstreamEndpoint(source: {
  transport: TransportKind;
  command?: string | null;
  args?: string[];
  url?: string | null;
}): string {
  if (source.transport === 'stdio') {
    return `${source.command || ''} ${(source.args || []).join(' ')}`.trim();
  }
  return source.url || '';
}

/**
 * 按一键重检返回统计生成 Toast 提示文案与类型
 */
export function formatRecheckOfflineFeedback(result: {
  checked: number;
  recovered: number;
  stillFailed: number;
}): { tone: 'success' | 'neutral'; title: string; description?: string } {
  if (result.checked <= 0) {
    return {
      tone: 'neutral',
      title: '当前没有离线的 HTTP/SSE 服务',
    };
  }
  if (result.recovered > 0) {
    return {
      tone: 'success',
      title: `已重检 ${result.checked} 个离线服务，${result.recovered} 个已恢复`,
      description: result.stillFailed > 0 ? `${result.stillFailed} 个暂未连通` : undefined,
    };
  }
  return {
    tone: 'neutral',
    title: `已重检 ${result.checked} 个离线服务，暂未连通`,
  };
}

/** 校验项目 ID，限 1–64 位字母数字 - _，禁用保留名 global 与 __global__ */
export function validateProjectId(raw: string): string | null {
  return validateScopedIdentifier(
    raw,
    '项目 ID',
    '项目 ID 仅支持英文字母（不限大小写）、数字、- 和 _，不可包含中文或特殊字符',
  );
}

export type ClientIconId =
  | 'claude-code'
  | 'codex'
  | 'zcode'
  | 'dsh'
  | 'antigravity'
  | 'cursor'
  | 'workbuddy'
  | 'opencode'
  | 'gemini-cli'
  | 'qoder'
  | 'pi'
  | 'zed'
  | 'cline'
  | 'windsurf'
  | 'vscode'
  | 'kimi'
  | 'trae'
  | 'codebuddy'
  | 'kiro-cli';

export interface ClientPresetMeta {
  // 预设标识
  id: ClientIconId;
  // 显示名称
  name: string;
  // 匹配别名列表
  aliases: readonly string[];
}

/** 预设客户端图标与别名清单 */
export const PRESET_CLIENT_OPTIONS: readonly ClientPresetMeta[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    aliases: ['claude-code', 'claude code', 'claude', 'cc'],
  },
  {
    id: 'codex',
    name: 'Codex',
    aliases: ['codex', 'codex-mcp-client', 'openai-codex'],
  },
  {
    id: 'zcode',
    name: 'ZCode',
    aliases: ['zcode', 'z-code'],
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    aliases: ['dsh', 'deepseek-harness', 'deepseek harness', 'dsh-desktop'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    aliases: ['antigravity', 'antigravity-app', 'antigravity-agent', 'antigravity-cli', 'agy'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    aliases: ['cursor', 'cursor-agent', 'cursor-local', 'cursor cli'],
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    aliases: [
      'workbuddy',
      'workbuddy-ai',
      'work-buddy',
      'workbuddy ai',
      'workbuddyai',
      'workbuddy-intl',
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    aliases: ['opencode', 'open-code'],
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    aliases: ['gemini-cli', 'gemini cli', 'gemini'],
  },
  {
    id: 'qoder',
    name: 'Qoder',
    aliases: ['qoder', 'qoder-cli', 'qodercli', 'qoder-cn'],
  },
  {
    id: 'vscode',
    name: 'VS Code',
    aliases: ['vscode', 'vs code', 'visual studio code'],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    aliases: ['windsurf'],
  },
  {
    id: 'zed',
    name: 'Zed',
    aliases: ['zed'],
  },
  {
    id: 'cline',
    name: 'Cline',
    aliases: ['cline', 'cline-cli'],
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    aliases: ['kimi', 'kimi-code', 'kimi-cli', 'kimi code'],
  },
  {
    id: 'pi',
    name: 'Pi',
    aliases: ['pi', 'pi-mcp-adapter', 'pi-desktop'],
  },
  {
    id: 'trae',
    name: 'Trae',
    aliases: ['trae', 'trae-ide', 'trae ide', 'trae-cn', 'trae cn'],
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    aliases: [
      'codebuddy',
      'code-buddy',
      'code buddy',
      'codebuddy-ai',
      'codebuddy-cli',
      'codebuddy cli',
    ],
  },
  {
    id: 'kiro-cli',
    name: 'Kiro CLI',
    aliases: ['kiro-cli', 'kiro cli', 'kiro', 'kiro-ide', 'kiro ide'],
  },
] as const;

/** 折叠客户端别名为连字符小写键 */
function collapseClientAliasKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .join('-');
}

const CLIENT_PRESET_LOOKUP = new Map<string, ClientPresetMeta>();
for (const item of PRESET_CLIENT_OPTIONS) {
  CLIENT_PRESET_LOOKUP.set(item.id.toLowerCase(), item);
  CLIENT_PRESET_LOOKUP.set(collapseClientAliasKey(item.id), item);
  CLIENT_PRESET_LOOKUP.set(item.name.toLowerCase(), item);
  CLIENT_PRESET_LOOKUP.set(collapseClientAliasKey(item.name), item);
  for (const alias of item.aliases) {
    CLIENT_PRESET_LOOKUP.set(alias.toLowerCase(), item);
    CLIENT_PRESET_LOOKUP.set(collapseClientAliasKey(alias), item);
  }
}

/** 按标识或别名查找预设客户端元数据 */
export function findPresetClient(id: string | null | undefined): ClientPresetMeta | null {
  if (!id) return null;
  const trimmed = id.trim().toLowerCase();
  if (!trimmed) return null;
  return (
    CLIENT_PRESET_LOOKUP.get(trimmed) ??
    CLIENT_PRESET_LOOKUP.get(collapseClientAliasKey(trimmed)) ??
    null
  );
}

/** 归一化客户端可见性规则标识 */
export function normalizeVisibilityClientId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const preset = findPresetClient(trimmed);
  if (preset) return preset.id;
  return trimmed.toLowerCase();
}

/** 归一化并去重客户端可见性列表 */
export function normalizeVisibilityClientList(items?: string[]): string[] {
  const out: string[] = [];
  for (const raw of items || []) {
    const clean = normalizeVisibilityClientId(raw);
    if (clean && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

/** 格式化客户端可见性标识展示名 */
export function formatVisibilityClientLabel(id: string): string {
  const preset = findPresetClient(id);
  return preset ? preset.name : id;
}

/** 按后端一致优先级提取令牌规范客户端标识 */
export function resolveTokenVisibilityId(token: {
  name: string;
  agent?: string | null;
  clientKind?: string | null;
}): string | null {
  for (const candidate of [token.clientKind, token.agent]) {
    const clean = (candidate || '').trim();
    if (clean && clean.toLowerCase() !== 'default' && clean.toLowerCase() !== 'unknown') {
      return normalizeVisibilityClientId(clean);
    }
  }
  const cleanName = token.name.trim();
  if (cleanName && cleanName.toLowerCase() !== 'default' && cleanName.toLowerCase() !== 'unknown') {
    return normalizeVisibilityClientId(cleanName);
  }
  return null;
}

/** 解析客户端对应的预设图标标识 */
export function resolveClientIconId(
  clientKind?: string | null,
  name?: string | null,
): ClientIconId | null {
  const byKind = findPresetClient(clientKind);
  if (byKind) return byKind.id;
  const byName = findPresetClient(name);
  if (byName) return byName.id;
  return null;
}

export interface ClientMcpSnippet {
  // 卡片无括号标题
  title: string;
  // 配置语言标识
  language: 'json' | 'toml' | 'yaml';
  // 配置文本内容
  code: string;
  // 配置文件路径提示
  configPathHint?: string;
}

type SnippetClientKey = ClientIconId;

/** 解析令牌绑定的标准客户端键名 */
function resolveSnippetClientKey(
  clientKind?: string | null,
  clientName?: string | null,
): SnippetClientKey | null {
  for (const raw of [clientKind, clientName]) {
    const clean = (raw || '').trim().toLowerCase();
    if (!clean || clean === 'default') continue;
    const preset = findPresetClient(clean);
    if (preset) return preset.id;
  }
  return null;
}

/** 按目标客户端生成单份真实格式配置片段 */
export function buildClientMcpSnippet(
  mcpUrl: string,
  token: string,
  clientKind?: string | null,
  clientName?: string | null,
  serverName = 'zevan',
): ClientMcpSnippet {
  const bearer = `Bearer ${token}`;
  const json = (payload: unknown) => JSON.stringify(payload, null, 2);
  const key = resolveSnippetClientKey(clientKind, clientName);

  switch (key) {
    case 'claude-code':
      return {
        title: 'Claude Code MCP 配置',
        language: 'json',
        configPathHint: '~/.claude.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'codex': {
      const tomlKey = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
      return {
        title: 'Codex MCP 配置',
        language: 'toml',
        configPathHint: '~/.codex/config.toml',
        code: `[mcp_servers.${tomlKey}]\nurl = ${JSON.stringify(mcpUrl)}\nhttp_headers = { "Authorization" = ${JSON.stringify(bearer)} }`,
      };
    }

    case 'zcode':
      return {
        title: 'ZCode MCP 配置',
        language: 'json',
        configPathHint: '~/.zcode/cli/config.json',
        code: json({
          mcp: {
            servers: {
              [serverName]: {
                type: 'http',
                url: mcpUrl,
                headers: { Authorization: bearer },
              },
            },
          },
        }),
      };

    case 'dsh':
      return {
        title: 'DeepSeek Harness MCP 配置',
        language: 'yaml',
        configPathHint: '$DSH_HOME/profiles/*/cordis.patch.yml',
        code: [
          '- insert:',
          `    - id: ${serverName}-mcp`,
          '      name: "@deepseek-ai/dsh-mcp-client"',
          '      config:',
          `        serverName: ${serverName}`,
          '        transport: streamable-http',
          `        url: ${JSON.stringify(mcpUrl)}`,
          '        headers:',
          `          Authorization: ${JSON.stringify(bearer)}`,
        ].join('\n'),
      };

    case 'antigravity':
      return {
        title: 'Antigravity MCP 配置',
        language: 'json',
        configPathHint: '~/.gemini/config/mcp_config.json',
        code: json({
          mcpServers: {
            [serverName]: {
              serverUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'cursor':
      return {
        title: 'Cursor MCP 配置',
        language: 'json',
        configPathHint: '~/.cursor/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'trae':
      return {
        title: 'Trae MCP 配置',
        language: 'json',
        configPathHint: '<userData>/User/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'workbuddy':
      return {
        title: 'WorkBuddy MCP 配置',
        language: 'json',
        configPathHint: '~/.workbuddy/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'opencode':
      return {
        title: 'OpenCode MCP 配置',
        language: 'json',
        configPathHint: '~/.config/opencode/opencode.json',
        code: json({
          mcp: {
            [serverName]: {
              type: 'remote',
              url: mcpUrl,
              headers: { Authorization: bearer },
              enabled: true,
            },
          },
        }),
      };

    case 'gemini-cli':
      return {
        title: 'Gemini CLI MCP 配置',
        language: 'json',
        configPathHint: '~/.gemini/settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              httpUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'qoder':
      return {
        title: 'Qoder MCP 配置',
        language: 'json',
        configPathHint: '~/.qoder/settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'vscode':
      return {
        title: 'VS Code MCP 配置',
        language: 'json',
        configPathHint: '.vscode/mcp.json',
        code: json({
          servers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'windsurf':
      return {
        title: 'Windsurf MCP 配置',
        language: 'json',
        configPathHint: '~/.codeium/windsurf/mcp_config.json',
        code: json({
          mcpServers: {
            [serverName]: {
              serverUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'zed':
      return {
        title: 'Zed MCP 配置',
        language: 'json',
        configPathHint: 'settings.json',
        code: json({
          context_servers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'cline':
      return {
        title: 'Cline MCP 配置',
        language: 'json',
        configPathHint: 'settings/cline_mcp_settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              transport: {
                type: 'streamableHttp',
                url: mcpUrl,
                headers: { Authorization: bearer },
              },
            },
          },
        }),
      };

    case 'kimi':
      return {
        title: 'Kimi Code MCP 配置',
        language: 'json',
        configPathHint: '~/.kimi-code/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              transport: 'http',
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'pi':
      return {
        title: 'Pi MCP 配置',
        language: 'json',
        configPathHint: '~/.pi/agent/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'codebuddy':
      return {
        title: 'CodeBuddy MCP 配置',
        language: 'json',
        configPathHint: '~/.codebuddy/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'kiro-cli':
      return {
        title: 'Kiro CLI MCP 配置',
        language: 'json',
        configPathHint: '~/.kiro/settings/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    default:
      return {
        title: 'MCP 配置',
        language: 'json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };
  }
}

/** 从未知异常对象安全提取可读错误消息 */
export function getErrorMessage(err: unknown, fallback = '操作失败'): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err.trim();
  }
  return fallback;
}
