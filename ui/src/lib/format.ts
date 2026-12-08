import type {
  ManagedRuntimeKind,
  OverrideSource,
  ResolvedLanguage,
  SleepPolicy,
  TransportKind,
} from '@/lib/api';
import { formatLocalizedNumber } from '@/lib/locale-core';
import { formatPlural, getActiveLocale, translate, translateForLocale } from '@/lib/locale-store';

export const TOOL_TOKEN_WARN_THRESHOLD = 1000;
export const SERVICE_TOKEN_WARN_THRESHOLD = 8000;
export const TOTAL_TOKEN_WARN_THRESHOLD = 30000;

/**
 * Unified token estimate formatter that always outputs `k` units
 * - `count <= 0` → `~0k`
 * - `1 <= count < 1000` → two decimals with `k` (`< 10` floors to `~0.01k`)
 * - `1000 <= count < 100000` → one decimal with `k`
 * - `count >= 100000` → rounded integer with `k`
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

/** Format signed token delta estimate */
export function formatTokensDeltaK(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) {
    return '~0k';
  }
  const sign = delta > 0 ? '+' : '-';
  return `${sign}${formatTokensK(Math.abs(delta))}`;
}

/** Formats saved token estimate for tool description trimming. */
export function formatTokensSavedK(saved: number, locale?: ResolvedLanguage): string {
  if (!Number.isFinite(saved) || saved === 0) {
    return translateForLocale('format.tokensNoChange', undefined, locale);
  }
  if (saved > 0) {
    return translateForLocale('format.tokensSaved', { amount: formatTokensK(saved) }, locale);
  }
  return translateForLocale(
    'format.tokensIncreased',
    { amount: formatTokensK(Math.abs(saved)) },
    locale,
  );
}

/** Build tooltip copy with compact k abbreviation and localized exact integer count. */
export function formatTokensTooltip(
  count: number,
  prefix?: string,
  locale?: ResolvedLanguage,
): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  const resolvedLocale = locale ?? getActiveLocale();
  const formatted = formatLocalizedNumber(safe, resolvedLocale);
  const resolvedPrefix =
    prefix ?? translateForLocale('format.tokensDefaultPrefix', undefined, resolvedLocale);
  return translateForLocale(
    'format.tokensTooltip',
    { prefix: resolvedPrefix, compact: formatTokensK(safe), exact: formatted },
    resolvedLocale,
  );
}

export const TOTAL_MEMORY_WARN_BYTES = 256 * 1024 * 1024;
export const TOTAL_MEMORY_HIGH_BYTES = 512 * 1024 * 1024;
export const PROCESS_MEMORY_WARN_BYTES = 128 * 1024 * 1024;
export const PROCESS_MEMORY_HIGH_BYTES = 256 * 1024 * 1024;

export type MemoryUsageLevel = 'unknown' | 'normal' | 'warn' | 'high';
export type MemoryUsageScope = 'total' | 'process';

/** Compute memory severity tier against total or per-process thresholds */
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

/** Format memory usage byte count */
export function formatMemoryBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return '< 1 MB';
  return `${Math.round(mb)} MB`;
}

/** Formats sleep policy and idle timeout short label. */
export function formatSleepPolicyLabel(
  policy?: SleepPolicy | null,
  idleSleepSec?: number,
  locale?: ResolvedLanguage,
): string {
  switch (policy) {
    case 'always_on':
      return translateForLocale('format.sleepPolicy.alwaysOn', undefined, locale);
    case 'manual':
      return translateForLocale('format.sleepPolicy.manual', undefined, locale);
    default: {
      const sec = idleSleepSec ?? 600;
      if (sec <= 0)
        return translateForLocale('format.sleepPolicy.onDemandNever', undefined, locale);
      if (sec >= 60) {
        return translateForLocale(
          'format.sleepPolicy.onDemandMinutes',
          { minutes: Math.round(sec / 60) },
          locale,
        );
      }
      return translateForLocale('format.sleepPolicy.onDemandSeconds', { seconds: sec }, locale);
    }
  }
}

/** Formats managed runtime kind display label. */
export function formatManagedRuntimeLabel(
  runtime?: ManagedRuntimeKind | null,
  locale?: ResolvedLanguage,
): string {
  switch (runtime) {
    case 'binary':
      return translateForLocale('format.runtime.binary', undefined, locale);
    case 'python':
      return translateForLocale('format.runtime.python', undefined, locale);
    case 'node':
      return translateForLocale('format.runtime.node', undefined, locale);
    case 'docker':
      return translateForLocale('format.runtime.docker', undefined, locale);
    default:
      return translateForLocale('format.runtime.default', undefined, locale);
  }
}

/** Formats tool override source display label. */
export function formatOverrideSourceLabel(
  source?: OverrideSource,
  locale?: ResolvedLanguage,
): string {
  if (source === 'client') {
    return translateForLocale('format.overrideSource.client', undefined, locale);
  }
  if (source === 'default') {
    return translateForLocale('format.overrideSource.default', undefined, locale);
  }
  return translateForLocale('format.overrideSource.custom', undefined, locale);
}

/** Validates a scoped identifier against length, character, and reserved-name rules. */
function validateScopedIdentifier(
  raw: string,
  label: string,
  invalidCharsMessage: string,
): string | null {
  const value = raw.trim();
  if (!value) {
    return translate('format.validate.required', { label });
  }
  if (value.length > 64) {
    return translate('format.validate.lengthRange', { label });
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return invalidCharsMessage;
  }
  const lower = value.toLowerCase();
  if (lower === 'global' || lower === '__global__') {
    return translate('format.validate.reservedName', { label, name: lower });
  }
  return null;
}

/** Validates a tool alias suffix matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. */
export function validateToolAliasSuffix(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 64) {
    return translate('format.validate.aliasLength');
  }
  if (!/^[A-Za-z0-9]/.test(value)) {
    return translate('format.validate.aliasStart');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    return translate('format.validate.aliasChars');
  }
  return null;
}

export { getUpstreamStatusMeta, type UpstreamStatusMeta } from '@/lib/upstream-health';

/** Format a Unix timestamp in seconds using the active UI locale. */
export function formatTime(ts?: number | null, locale?: ResolvedLanguage): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString(locale ?? getActiveLocale(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

/**
 * Format millisecond duration with adaptive units
 * - Non-finite or empty values render as `—`; negative values clamp to `0 ms`
 * - `< 1000 ms` renders integer ms; rounding to `1000 ms` promotes to `1.00 s`
 * - `1000 ms <= ms < 60_000 ms` renders 2-decimal seconds; rounding to `60.00 s` promotes to `1m 0s`
 * - `60_000 ms <= ms < 3_600_000 ms` renders minutes and seconds; 60 minutes promotes to hours
 * - `>= 3_600_000 ms` renders hours, minutes, and seconds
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

/** Format an exact millisecond count with locale-appropriate grouping separators. */
export function formatDurationExactMs(
  ms?: number | null,
  locale?: ResolvedLanguage,
): string | undefined {
  if (ms == null || !Number.isFinite(ms)) return undefined;
  const clamped = Math.max(0, Math.round(ms));
  return `${formatLocalizedNumber(clamped, locale ?? getActiveLocale())} ms`;
}

export function formatShareScope(share?: string | null, locale?: ResolvedLanguage): string {
  switch (share) {
    case 'auto':
    case '__default__':
      return translateForLocale('format.shareScope.auto', undefined, locale);
    case 'session':
      return translateForLocale('format.shareScope.session', undefined, locale);
    case 'project':
      return translateForLocale('format.shareScope.project', undefined, locale);
    case 'global':
      return translateForLocale('format.shareScope.global', undefined, locale);
    default:
      return translateForLocale('format.shareScope.auto', undefined, locale);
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
 * Parse headers or env text supporting JSON, colon, and equals formats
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
        return { map: {}, count: 0, error: translate('format.kv.mustBeObject') };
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
          return {
            map: {},
            count: 0,
            error: translate('format.kv.valueMustBeString', { key }),
          };
        }
      }
      return { map, count: Object.keys(map).length, error: null };
    } catch {
      return { map: {}, count: 0, error: translate('format.kv.invalidJson') };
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
        error: translate('format.kv.invalidLineFormat', { line: i + 1 }),
      };
    }

    const rawKey = trimmed.slice(0, sepIdx).trim();
    let rawVal = trimmed.slice(sepIdx + 1).trim();
    const key = unwrapQuotes(rawKey).trim();
    if (!key || /\s/.test(key)) {
      return {
        map: {},
        count: 0,
        error: translate('format.kv.invalidLineKey', { line: i + 1 }),
      };
    }

    // Support pasting bare single-line JSON properties without braces, e.g. `"X-API-Key": "xxx",`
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

export {
  type FormatConnectionErrorOptions,
  type FormattedConnectionError,
  formatConnectionError,
} from '@/lib/error-format';

/** Format upstream connection endpoint string */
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

/** Builds localized toast title/description for offline recheck summary. */
export function formatRecheckOfflineFeedback(result: {
  checked: number;
  recovered: number;
  stillFailed: number;
}): { tone: 'success' | 'neutral'; title: string; description?: string } {
  if (result.checked <= 0) {
    return {
      tone: 'neutral',
      title: translate('format.recheck.noneOffline'),
    };
  }
  if (result.recovered > 0) {
    const title = formatPlural(
      result.checked,
      {
        one: translate('format.recheck.recoveredTitleOne', {
          checked: result.checked,
          recovered: result.recovered,
        }),
        other: translate('format.recheck.recoveredTitle', {
          checked: result.checked,
          recovered: result.recovered,
        }),
      },
      { checked: result.checked, recovered: result.recovered },
    );
    return {
      tone: 'success',
      title,
      description:
        result.stillFailed > 0
          ? translate('format.recheck.stillFailedDesc', { count: result.stillFailed })
          : undefined,
    };
  }
  const title = formatPlural(
    result.checked,
    {
      one: translate('format.recheck.noneRecoveredTitleOne', { checked: result.checked }),
      other: translate('format.recheck.noneRecoveredTitle', { checked: result.checked }),
    },
    { checked: result.checked },
  );
  return {
    tone: 'neutral',
    title,
  };
}

/** Validates a project ID (1-64 ASCII letters, digits, -, _; rejects reserved names). */
export function validateProjectId(raw: string): string | null {
  return validateScopedIdentifier(
    raw,
    translate('format.validate.projectIdLabel'),
    translate('format.validate.projectIdChars'),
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
  // Preset identifier
  id: ClientIconId;
  // Display name
  name: string;
  // Matching alias list
  aliases: readonly string[];
}

/** Preset client icon and alias registry */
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

/** Fold client alias into a lowercase hyphenated key */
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

/** Look up preset client metadata by ID or alias */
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

/** Normalize client visibility rule identifier */
export function normalizeVisibilityClientId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const preset = findPresetClient(trimmed);
  if (preset) return preset.id;
  return trimmed.toLowerCase();
}

/** Normalize and deduplicate client visibility list */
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

/** Format display name for a client visibility identifier */
export function formatVisibilityClientLabel(id: string): string {
  const preset = findPresetClient(id);
  return preset ? preset.name : id;
}

/** Extract canonical client identifier for a token matching backend precedence */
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

/** Resolve preset icon identifier for a client */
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

/** Extracts a readable error message from an unknown thrown value. */
export function getErrorMessage(err: unknown, fallback?: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err.trim();
  }
  return fallback ?? translate('common.operationFailed');
}
