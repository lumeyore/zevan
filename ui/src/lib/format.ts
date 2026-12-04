import type { TransportKind, UpstreamStatus } from '@/lib/api';

export interface UpstreamStatusMeta {
  label: string;
  variant: 'success' | 'warning' | 'danger' | 'secondary' | 'info';
  /** 紧凑列表状态圆点配色类，与徽章语义一致 */
  dotClass: string;
  tip?: string;
}

/**
 * 按运行状态与传输协议返回状态徽章元数据
 * - 仅活跃运行 `running` 或本轮已验活 `ready` 亮绿灯
 * - `standby` 呈灰点，区分 STDIO 待命与 HTTP/SSE 待检
 * - 失败与断开按协议区分连接异常与进程异常
 */
export function getUpstreamStatusMeta(
  status: UpstreamStatus,
  transport?: TransportKind,
): UpstreamStatusMeta {
  const isRemote = transport === 'http' || transport === 'sse';
  switch (status) {
    case 'running':
      return {
        label: '运行中',
        variant: 'success',
        dotClass: 'bg-status',
        tip: '存在活跃托管实例，可直接响应工具调用',
      };
    case 'ready':
      return {
        label: isRemote ? '在线' : '已就绪',
        variant: 'success',
        dotClass: 'bg-status',
        tip: isRemote
          ? '本轮已验证连通并同步工具目录，客户端可随时调用'
          : '本轮已完成连接验证并同步工具目录，客户端可随时调用',
      };
    case 'standby':
      if (isRemote) {
        return {
          label: '待检测',
          variant: 'secondary',
          dotClass: 'bg-ink-3/60',
          tip: '已缓存历史工具目录，正在或尚未验证本次连通性',
        };
      }
      return {
        label: '按需待命',
        variant: 'secondary',
        dotClass: 'bg-ink-3/60',
        tip: '已缓存工具目录，将在首次调用时按需启动进程',
      };
    case 'failed':
      return {
        label: isRemote ? '连接失败' : '启动失败',
        variant: 'danger',
        dotClass: 'bg-destructive',
        tip: isRemote
          ? '无法连接到目标服务，请确认服务已启动且地址与认证配置正确'
          : '子进程启动或握手失败，请检查命令、参数与环境变量配置',
      };
    case 'exited':
      return {
        label: isRemote ? '连接断开' : '已退出',
        variant: 'danger',
        dotClass: 'bg-destructive',
        tip: isRemote
          ? '上游连接意外断开，重新测试连接或下次调用时将尝试重连'
          : '托管子进程异常退出，下次调用或测试连接时将重新拉起',
      };
    case 'unprobed':
      return {
        label: '未探测',
        variant: 'secondary',
        dotClass: 'bg-ink-3/45',
        tip: '尚未完成首次握手与工具拉取，请点击「测试连接」同步工具清单',
      };
    case 'disabled':
      return {
        label: '已停用',
        variant: 'secondary',
        dotClass: 'bg-ink-3/30',
        tip: '服务已停用，不会对客户端暴露工具',
      };
  }
}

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
 * 判断上游是否为可重检的离线远程服务
 * 命中已启用 `http`/`sse` 且处于失败、断开、待检或未探测
 */
export function isOfflineRemoteUpstream(source: {
  enabled?: boolean;
  transport: TransportKind;
  status: UpstreamStatus;
}): boolean {
  if (source.enabled === false) return false;
  if (source.transport !== 'http' && source.transport !== 'sse') return false;
  return (
    source.status === 'failed' ||
    source.status === 'exited' ||
    source.status === 'standby' ||
    source.status === 'unprobed'
  );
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
  const value = raw.trim();
  if (!value) {
    return '请输入项目 ID';
  }
  if (value.length > 64) {
    return '项目 ID 长度必须在 1 到 64 个字符之间';
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return '项目 ID 仅支持英文字母（不限大小写）、数字、- 和 _，不可包含中文或特殊字符';
  }
  const lower = value.toLowerCase();
  if (lower === 'global') {
    return '项目 ID 不能使用保留名称 global';
  }
  if (lower === '__global__') {
    return '项目 ID 不能使用保留名称 __global__';
  }
  return null;
}

/** 生成客户端接入配置片段，项目入口名用 `zevan-<项目id>` */
export function buildMcpConfigSnippets(
  mcpUrl: string,
  tokenExpr: string,
  codexAuthMode: 'inline' | 'env' = 'inline',
  serverName = 'zevan',
): { mcpJson: string; codexToml: string } {
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenExpr}`,
          },
        },
      },
    },
    null,
    2,
  );
  const tomlKey = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
  const codexToml =
    codexAuthMode === 'env'
      ? `[mcp_servers.${tomlKey}]\nurl = "${mcpUrl}"\nbearer_token_env_var = "ZEVAN_TOKEN"`
      : `[mcp_servers.${tomlKey}]\nurl = "${mcpUrl}"\nhttp_headers = { "Authorization" = "Bearer ${tokenExpr}" }`;
  return { mcpJson, codexToml };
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
