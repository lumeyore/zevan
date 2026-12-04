import {
  CaretDown,
  Check,
  DownloadSimple,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Warning,
  XCircle,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label, Textarea } from '@/components/ui/input';
import { UpstreamIcon } from '@/components/upstream-icon';
import {
  apiRequest,
  type ImportCandidate,
  type ProjectSummary,
  type ScanResult,
  type ShareScope,
  type TestConnectionResult,
  type TransportKind,
  type UpstreamDef,
  type UpstreamSummary,
} from '@/lib/api';
import { formatConnectionError, getErrorMessage, validateProjectId } from '@/lib/format';
import { resolveProjectTagStyle } from '@/lib/palette';
import {
  formatRedactedUpstreamEndpoint,
  isPreservedSecretValue,
  isSecretKey,
  isValidDsnKey,
  looksLikeUriWithScheme,
  REDACTED_MASK,
  redactArgsWith,
  redactBearerAndTokenPrefixesWith,
  redactPositionalValue,
  redactSecretValue,
  tokenizeQuotedWhitespace,
  tryRedactHeaderValue,
} from '@/lib/redact';
import { maskSensitiveLine } from '@/lib/snapshot-diff';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { validateUpstreamSlug } from '@/lib/upstream-json';
import { cn } from '@/lib/utils';

export interface ComparableImportConfigInput {
  // 传输协议类型
  transport: TransportKind;
  // 启动命令
  command?: string | null;
  // 命令行参数列表
  args?: readonly string[];
  // 工作目录
  cwd?: string | null;
  // 远程服务地址
  url?: string | null;
  // 环境变量映射
  env?: Record<string, string>;
  // 请求头映射
  headers?: Record<string, string>;
}

export interface ImportVariantSource {
  // 来源客户端标签
  sourceLabel: string;
  // 来源配置文件完整路径
  sourcePath: string;
  // 来源文件毫秒修改时间
  sourceModifiedAt?: number | null;
}

export interface ImportCandidateVariant {
  // 内容指纹
  fingerprint: string;
  // 该指纹选出的代表候选
  representative: ImportCandidate;
  // 归属该指纹的全部来源清单
  sources: ImportVariantSource[];
  // 该指纹下最近修改时间戳
  latestModifiedAt: number | null;
}

export type ImportCardKind = 'single' | 'merged' | 'conflict';

export interface ImportCardGroup {
  // 分组稳定标识
  id: string;
  // 归并类型
  kind: ImportCardKind;
  // 初始建议作用域
  suggestedScope: string;
  // 初始建议服务名
  suggestedName: string;
  // 归并前原始候选条数
  rawCount: number;
  // 按指纹归并并按修改时间降序排列的候选变体
  variants: ImportCandidateVariant[];
  // 默认预选变体下标
  defaultVariantIndex: number;
  // 初始扫描时命中的已托管服务
  initialManagedUpstream: UpstreamSummary | null;
}

export interface EditableImportCardState {
  // 勾选导入状态
  selected: boolean;
  // 目标作用域草稿
  scope: string;
  // 目标服务名草稿
  name: string;
  // 实例复用范围
  share: ShareScope;
  // 冲突组当前采纳变体下标
  chosenVariantIndex: number;
  // 就地编辑抽屉展开状态
  editOpen: boolean;
  // Diff 面板展开状态
  diffOpen: boolean;
  // 同时命中冲突与已托管时的 Diff 视图模式
  diffTab: 'conflict' | 'managed';
  // 测试连接按钮状态
  testState: ButtonState;
  // 最近一次测试结果
  testOutcome?: { ok: boolean; msg: string };
}

/** 判断自由文本是否以空格分隔的 DSN 键值段开头 */
function looksLikeLeadingDsn(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || !trimmed.includes('=')) {
    return false;
  }
  const firstToken = trimmed.split(/\s+/, 1)[0] ?? '';
  const eqIdx = firstToken.indexOf('=');
  if (eqIdx <= 0) return false;
  return isValidDsnKey(firstToken.slice(0, eqIdx));
}

/** 对空白分隔的命令行文本按引号感知拆词并脱敏凭据 */
function redactWhitespaceCommandText(raw: string, mask: string, preserveTemplate: boolean): string {
  const { tokens, trailingWs } = tokenizeQuotedWhitespace(raw);
  if (tokens.length === 0) return raw;
  const safeTokens = redactArgsWith(
    tokens.map(([, tok]) => tok),
    mask,
    preserveTemplate,
  );
  let out = '';
  for (let i = 0; i < tokens.length; i += 1) {
    out += tokens[i][0] + safeTokens[i];
  }
  return out + trailingWs;
}

/** 遮蔽自由文本中的 URI 凭据、请求头与命令行凭据参数 */
export function redactImportText(raw: string, normalizeAllSecretsToMask = false): string {
  if (!raw) return '';
  let masked: string;
  if (looksLikeUriWithScheme(raw) || (raw.includes(';') && raw.includes('='))) {
    masked = redactPositionalValue(raw, REDACTED_MASK, true);
  } else {
    const headerMasked = tryRedactHeaderValue(raw, REDACTED_MASK, true);
    if (headerMasked !== null) {
      masked = headerMasked;
    } else if (looksLikeLeadingDsn(raw)) {
      masked = redactPositionalValue(raw, REDACTED_MASK, true);
    } else if (/\s/.test(raw)) {
      masked = redactWhitespaceCommandText(raw, REDACTED_MASK, true);
    } else {
      masked = redactPositionalValue(raw, REDACTED_MASK, true);
    }
  }

  masked = redactBearerAndTokenPrefixesWith(masked, REDACTED_MASK, true);
  masked = maskSensitiveLine(masked);
  if (normalizeAllSecretsToMask) {
    masked = masked.replace(/[^\s"',}\]:=@?&#]*••••+[^\s"',}\]:=@?&#]*/g, REDACTED_MASK);
  }
  return masked;
}

/** 格式化脱敏后的导入候选项端点摘要 */
export function formatRedactedImportEndpoint(
  cfg: Pick<ComparableImportConfigInput, 'transport' | 'command' | 'args' | 'url'>,
): string {
  return formatRedactedUpstreamEndpoint(cfg);
}

export interface AlignedConfigFieldRow {
  // 配置字段键名
  key: string;
  // 各并排版本对应脱敏值，缺失为 null
  values: Array<string | null>;
  // 是否存在跨版本差异
  differs: boolean;
}

/** 提取单份配置的脱敏结构化字段映射 */
function extractComparableConfigMap(
  cfg: ComparableImportConfigInput,
  options?: { normalizeAllSecretsToMask?: boolean },
): {
  baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>>;
  envFields: Map<string, string>;
  headerFields: Map<string, string>;
} {
  const normalizeAll = Boolean(options?.normalizeAllSecretsToMask);
  const baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>> = {
    transport: cfg.transport,
  };

  if (cfg.transport === 'stdio') {
    const cmd = (cfg.command || '').trim();
    if (cmd) {
      baseFields.command = redactImportText(cmd, normalizeAll);
    }
    const args = cfg.args || [];
    if (args.length > 0) {
      const safeArgs = redactArgsWith(args, REDACTED_MASK, true).map((item) =>
        normalizeAll
          ? item.replace(/[^\s"',}\]:=@?&#]*••••+[^\s"',}\]:=@?&#]*/g, REDACTED_MASK)
          : item,
      );
      baseFields.args = safeArgs.join(' ');
    }
    const cwd = (cfg.cwd || '').trim();
    if (cwd) {
      baseFields.cwd = redactImportText(cwd, normalizeAll);
    }
  } else {
    const url = (cfg.url || '').trim();
    if (url) {
      baseFields.url = redactImportText(url, normalizeAll);
    }
  }

  const maskMode = normalizeAll ? 'full' : 'partial';
  const envFields = new Map<string, string>();
  const envEntries = Object.entries(cfg.env || {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, val] of envEntries) {
    if (isSecretKey(key) && !isPreservedSecretValue(val)) {
      envFields.set(key, redactSecretValue(val, { mode: maskMode, preserveTemplate: true }));
    } else {
      envFields.set(key, redactImportText(val, normalizeAll));
    }
  }

  const headerFields = new Map<string, string>();
  const headerEntries = Object.entries(cfg.headers || {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, val] of headerEntries) {
    if (isSecretKey(key) && !isPreservedSecretValue(val)) {
      headerFields.set(key, redactSecretValue(val, { mode: maskMode, preserveTemplate: true }));
    } else {
      headerFields.set(key, redactImportText(val, normalizeAll));
    }
  }

  return { baseFields, envFields, headerFields };
}

/** 构建多份配置严格对齐的脱敏键值对比行 */
export function buildSideBySideConfigComparison(
  configs: readonly ComparableImportConfigInput[],
  options?: { normalizeAllSecretsToMask?: boolean },
): AlignedConfigFieldRow[] {
  const maps = configs.map((cfg) => extractComparableConfigMap(cfg, options));
  const rows: AlignedConfigFieldRow[] = [];

  const pushRow = (key: string, values: Array<string | null>) => {
    const distinct = new Set(values.map((v) => (v === null ? '__ABSENT__' : v)));
    rows.push({
      key,
      values,
      differs: distinct.size > 1,
    });
  };

  const orderedBaseKeys: Array<'transport' | 'command' | 'args' | 'cwd' | 'url'> = [
    'transport',
    'command',
    'args',
    'cwd',
    'url',
  ];
  for (const key of orderedBaseKeys) {
    const values = maps.map((m) => m.baseFields[key] ?? null);
    if (key === 'transport' || values.some((v) => v !== null)) {
      pushRow(key, values);
    }
  }

  const envKeySet = new Set<string>();
  for (const m of maps) {
    for (const k of m.envFields.keys()) {
      envKeySet.add(k);
    }
  }
  for (const envKey of Array.from(envKeySet).sort((a, b) => a.localeCompare(b))) {
    pushRow(
      `env.${envKey}`,
      maps.map((m) => m.envFields.get(envKey) ?? null),
    );
  }

  const headerKeySet = new Set<string>();
  for (const m of maps) {
    for (const k of m.headerFields.keys()) {
      headerKeySet.add(k);
    }
  }
  for (const headerKey of Array.from(headerKeySet).sort((a, b) => a.localeCompare(b))) {
    pushRow(
      `headers.${headerKey}`,
      maps.map((m) => m.headerFields.get(headerKey) ?? null),
    );
  }

  return rows;
}

/** 归一化导入作用域用于大小写无关匹配 */
export function normalizeImportScopeKey(
  rawScope: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  const trimmed = rawScope.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'global') return 'global';
  if (projects) {
    const matched = projects.find((p) => p.id.toLowerCase() === lower);
    if (matched) return matched.id.toLowerCase();
  }
  return lower;
}

/** 解析提交给后端接口的目标作用域值 */
function resolveTargetScopeValue(
  rawScope: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  const trimmed = rawScope.trim();
  if (trimmed.toLowerCase() === 'global') return 'global';
  if (projects) {
    const matched = projects.find((p) => p.id.toLowerCase() === trimmed.toLowerCase());
    if (matched) return matched.id;
  }
  return trimmed;
}

/** 生成作用域与服务名的去重主键 */
export function buildImportIdentityKey(
  scope: string,
  name: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  return `${normalizeImportScopeKey(scope, projects)}::${name.trim().toLowerCase()}`;
}

/** 提取来源标签中的客户端名称 */
export function extractImportClientName(sourceLabelOrKind: string): string {
  const trimmed = sourceLabelOrKind.trim();
  if (!trimmed) return '未知来源';
  const idx = trimmed.indexOf('(');
  const head = idx > 0 ? trimmed.slice(0, idx).trim() : trimmed;
  return head || trimmed;
}

/** 将绝对路径中的用户主目录缩写为波浪号短路径 */
export function shortenImportPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const winHome = /^[A-Za-z]:\/Users\/[^/]+(\/.*)$/i.exec(normalized);
  if (winHome) return `~${winHome[1]}`;
  const nixHome = /^\/(?:home|Users)\/[^/]+(\/.*)$/.exec(normalized);
  if (nixHome) return `~${nixHome[1]}`;
  return normalized;
}

/** 格式化来源配置文件的相对修改时间 */
export function formatImportSourceMtime(tsMs?: number | null, nowMs = Date.now()): string | null {
  if (tsMs == null || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return new Date(tsMs).toLocaleDateString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
  });
}

/** 查找与指定作用域和服务名匹配的现有托管服务 */
export function findManagedUpstream(
  scope: string,
  name: string,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): UpstreamSummary | null {
  const scopeKey = normalizeImportScopeKey(scope, projects);
  const nameKey = name.trim().toLowerCase();
  if (!scopeKey || !nameKey) return null;
  return (
    existingUpstreams.find(
      (u) =>
        normalizeImportScopeKey(u.scope, projects) === scopeKey &&
        u.name.trim().toLowerCase() === nameKey,
    ) ?? null
  );
}

/** 按作用域、名称与内容指纹聚合扫描候选并预选最近修改变体 */
export function buildImportCardGroups(
  candidates: readonly ImportCandidate[],
  existingUpstreams: readonly UpstreamSummary[] = [],
  projects?: ReadonlyArray<{ id: string }>,
): ImportCardGroup[] {
  const groupOrder: string[] = [];
  const rawBuckets = new Map<
    string,
    {
      suggestedScope: string;
      suggestedName: string;
      items: ImportCandidate[];
    }
  >();

  for (const cand of candidates) {
    const key = buildImportIdentityKey(cand.suggestedScope, cand.suggestedName, projects);
    let bucket = rawBuckets.get(key);
    if (!bucket) {
      bucket = {
        suggestedScope: resolveTargetScopeValue(cand.suggestedScope, projects),
        suggestedName: cand.suggestedName.trim(),
        items: [],
      };
      rawBuckets.set(key, bucket);
      groupOrder.push(key);
    }
    bucket.items.push(cand);
  }

  return groupOrder.flatMap((groupKey) => {
    const bucket = rawBuckets.get(groupKey);
    if (!bucket) return [];
    const fpOrder: string[] = [];
    const fpBuckets = new Map<
      string,
      {
        firstIndex: number;
        representative: ImportCandidate;
        latestModifiedAt: number | null;
        sources: ImportVariantSource[];
      }
    >();

    bucket.items.forEach((cand, idx) => {
      const fp = cand.fingerprint || `raw-${idx}`;
      const candMtime =
        cand.sourceModifiedAt != null &&
        Number.isFinite(cand.sourceModifiedAt) &&
        cand.sourceModifiedAt > 0
          ? cand.sourceModifiedAt
          : null;

      let vBucket = fpBuckets.get(fp);
      if (!vBucket) {
        vBucket = {
          firstIndex: idx,
          representative: cand,
          latestModifiedAt: candMtime,
          sources: [],
        };
        fpBuckets.set(fp, vBucket);
        fpOrder.push(fp);
      } else if (
        candMtime !== null &&
        (vBucket.latestModifiedAt === null || candMtime > vBucket.latestModifiedAt)
      ) {
        vBucket.representative = cand;
        vBucket.latestModifiedAt = candMtime;
      }

      const dupSrc = vBucket.sources.some(
        (s) => s.sourceLabel === cand.sourceLabel && s.sourcePath === cand.sourcePath,
      );
      if (!dupSrc) {
        vBucket.sources.push({
          sourceLabel: cand.sourceLabel,
          sourcePath: cand.sourcePath,
          sourceModifiedAt: candMtime,
        });
      }
    });

    const sortedVariantEntries = fpOrder
      .flatMap((fp) => {
        const found = fpBuckets.get(fp);
        return found ? [{ fp, ...found }] : [];
      })
      .sort((a, b) => {
        const aTime = a.latestModifiedAt ?? -1;
        const bTime = b.latestModifiedAt ?? -1;
        if (bTime !== aTime) return bTime - aTime;
        return a.firstIndex - b.firstIndex;
      });

    const variants: ImportCandidateVariant[] = sortedVariantEntries.map((entry) => ({
      fingerprint: entry.fp,
      representative: entry.representative,
      sources: entry.sources,
      latestModifiedAt: entry.latestModifiedAt,
    }));

    const kind: ImportCardKind =
      variants.length > 1 ? 'conflict' : bucket.items.length > 1 ? 'merged' : 'single';

    const initialManagedUpstream = findManagedUpstream(
      bucket.suggestedScope,
      bucket.suggestedName,
      existingUpstreams,
      projects,
    );

    return [
      {
        id: groupKey,
        kind,
        suggestedScope: bucket.suggestedScope,
        suggestedName: bucket.suggestedName,
        rawCount: bucket.items.length,
        variants,
        defaultVariantIndex: 0,
        initialManagedUpstream,
      },
    ];
  });
}

/** 检测当前勾选项中重名的分组 ID 集合 */
export function detectDuplicateSelectedKeys(
  groups: readonly ImportCardGroup[],
  rows: Record<string, EditableImportCardState>,
  projects?: ReadonlyArray<{ id: string }>,
): Set<string> {
  const byIdentity = new Map<string, string[]>();
  for (const group of groups) {
    const row = rows[group.id];
    if (!row?.selected) continue;
    const scopeTrim = row.scope.trim();
    const nameTrim = row.name.trim();
    if (!scopeTrim || !nameTrim) continue;
    const identity = buildImportIdentityKey(scopeTrim, nameTrim, projects);
    const list = byIdentity.get(identity);
    if (list) {
      list.push(group.id);
    } else {
      byIdentity.set(identity, [group.id]);
    }
  }

  const collidingGroupIds = new Set<string>();
  for (const ids of byIdentity.values()) {
    if (ids.length > 1) {
      for (const id of ids) {
        collidingGroupIds.add(id);
      }
    }
  }
  return collidingGroupIds;
}

/** 校验导入行作用域 */
function validateImportScope(raw: string): string | null {
  const value = raw.trim();
  if (!value) {
    return '请填写作用域';
  }
  if (value.toLowerCase() === 'global') {
    return null;
  }
  return validateProjectId(value);
}

/** 展开格式化来源客户端清单，超 3 端时保留前 3 端并附总数 */
export function formatVariantClientsLabel(sources: readonly ImportVariantSource[]): {
  label: string;
  title: string;
  clientNames: string[];
} {
  if (sources.length === 0) {
    return { label: '未知来源', title: '', clientNames: [] };
  }
  const clientNames: string[] = [];
  for (const s of sources) {
    const name = extractImportClientName(s.sourceLabel);
    if (!clientNames.includes(name)) {
      clientNames.push(name);
    }
  }
  const label =
    clientNames.length <= 3
      ? clientNames.join(' / ')
      : `${clientNames.slice(0, 3).join(' / ')} 等 ${clientNames.length} 端`;
  const title = sources
    .map((s) => {
      const mtime = formatImportSourceMtime(s.sourceModifiedAt);
      const shortPath = shortenImportPath(s.sourcePath);
      return mtime
        ? `${s.sourceLabel} · ${shortPath} (${mtime})`
        : `${s.sourceLabel} · ${shortPath}`;
    })
    .join('\n');
  return { label, title, clientNames };
}

/** 格式化单版本对应的配置文件短路径摘要 */
export function formatVariantPathSummary(sources: readonly ImportVariantSource[]): {
  label: string;
  title: string;
} {
  if (sources.length === 0) {
    return { label: '—', title: '' };
  }
  const primary = shortenImportPath(sources[0].sourcePath);
  const label = sources.length > 1 ? `${primary} 等 ${sources.length} 处相同` : primary;
  const title = sources.map((s) => shortenImportPath(s.sourcePath)).join('\n');
  return { label, title };
}

/** 计算导入卡片唯一主状态或聚合徽章 */
export function resolveImportCardPrimaryBadge(opts: {
  isConflict: boolean;
  variantCount: number;
  managedUpstream: UpstreamSummary | null;
  kind: ImportCardKind;
  rawCount: number;
}): { label: string; variant: 'warning' | 'secondary' } | null {
  if (opts.isConflict && opts.variantCount > 1) {
    return { label: `${opts.variantCount} 端差异`, variant: 'warning' };
  }
  if (opts.managedUpstream) {
    return { label: '已托管', variant: 'secondary' };
  }
  if (opts.kind === 'merged' && opts.rawCount > 1) {
    return { label: `合并 ${opts.rawCount} 端定义`, variant: 'secondary' };
  }
  return null;
}

/** 构造上游名规整与扫描警告的悬浮提示文本 */
export function buildImportNormalizeTooltip(
  candidate: Pick<ImportCandidate, 'rawName' | 'suggestedName' | 'warnings'>,
): string | null {
  const parts: string[] = [];
  const raw = candidate.rawName.trim();
  const suggested = candidate.suggestedName.trim();
  if (raw && suggested && raw !== suggested) {
    parts.push(`名称已规整：${raw} → ${suggested}`);
  }
  for (const w of candidate.warnings || []) {
    const clean = w.trim();
    if (clean && !parts.includes(clean)) {
      parts.push(clean);
    }
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/** 渲染并排对比卡片内的脱敏字段键值列表 */
function SideBySideConfigFields({
  rows,
  columnIndex,
}: {
  rows: readonly AlignedConfigFieldRow[];
  columnIndex: number;
}) {
  return (
    <div className="divide-y divide-border/60 rounded-[8px] border border-border bg-card font-mono text-[0.71875rem]">
      {rows.map((field) => {
        const val = field.values[columnIndex] ?? null;
        return (
          <div
            key={field.key}
            className={cn(
              'grid grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)] items-start gap-2.5 border-l-2 px-2.5 py-1.5 leading-snug',
              field.differs
                ? 'border-l-amber-500 bg-amber-500/10 dark:border-l-amber-400 dark:bg-amber-500/15'
                : 'border-l-transparent',
            )}
          >
            <span
              className={cn(
                'shrink-0 select-none',
                field.differs ? 'font-medium text-amber-800 dark:text-amber-300' : 'text-ink-3',
              )}
            >
              {field.key}
            </span>
            <span
              className={cn(
                'min-w-0 break-all',
                val === null
                  ? 'text-ink-3/60'
                  : field.differs
                    ? 'font-medium text-foreground'
                    : 'text-ink-2',
              )}
            >
              {val ?? '—'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ImportPage({ onImported }: { onImported: () => void }) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [includeUserFiles, setIncludeUserFiles] = useState(true);
  const [extraDirsOpen, setExtraDirsOpen] = useState(false);
  const [projectRootsText, setProjectRootsText] = useState('');
  const [scanState, setScanState] = useState<ButtonState>('idle');
  const [applyState, setApplyState] = useState<ButtonState>('idle');

  const [scanRes, setScanRes] = useState<ScanResult | null>(null);
  const [existingUpstreams, setExistingUpstreams] = useState<UpstreamSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [groups, setGroups] = useState<ImportCardGroup[]>([]);
  const [rows, setRows] = useState<Record<string, EditableImportCardState>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [touchedRows, setTouchedRows] = useState<Record<string, boolean>>({});
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [managedCheckError, setManagedCheckError] = useState<string | null>(null);
  const [overwriteConfirmTargets, setOverwriteConfirmTargets] = useState<string[] | null>(null);

  const mountedRef = useRef(true);
  const scanSeqRef = useRef(0);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyingRef = useRef(false);
  const applyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testReqCounterRef = useRef(0);
  const rowTestSeqRef = useRef<Record<string, number>>({});
  const testTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanSeqRef.current += 1;
      applyingRef.current = false;
      if (scanTimerRef.current) {
        clearTimeout(scanTimerRef.current);
        scanTimerRef.current = null;
      }
      if (applyTimerRef.current) {
        clearTimeout(applyTimerRef.current);
        applyTimerRef.current = null;
      }
      for (const t of Object.values(testTimersRef.current)) {
        clearTimeout(t);
      }
      testTimersRef.current = {};
      rowTestSeqRef.current = {};
    };
  }, []);

  const handleScan = async () => {
    const seq = ++scanSeqRef.current;
    if (scanTimerRef.current) {
      clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    for (const t of Object.values(testTimersRef.current)) {
      clearTimeout(t);
    }
    testTimersRef.current = {};
    rowTestSeqRef.current = {};
    setScanState('loading');
    setManagedCheckError(null);
    try {
      const projectRoots = projectRootsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const [res, upRes, projRes] = await Promise.all([
        apiRequest<ScanResult>('/import/scan', {
          method: 'POST',
          body: JSON.stringify({ includeUserFiles, projectRoots }),
        }),
        apiRequest<{ items: UpstreamSummary[] }>('/upstreams').catch((err: unknown) => {
          throw new Error(`无法读取现有服务列表，已阻断导入，请重新扫描：${getErrorMessage(err)}`);
        }),
        apiRequest<{ items: ProjectSummary[] }>('/projects').catch((err: unknown) => {
          throw new Error(`无法读取现有项目列表，已阻断导入，请重新扫描：${getErrorMessage(err)}`);
        }),
      ]);
      if (!mountedRef.current || seq !== scanSeqRef.current) return;

      const currentUpstreams = upRes.items || [];
      const currentProjects = projRes.items || [];
      const builtGroups = buildImportCardGroups(res.candidates, currentUpstreams, currentProjects);
      const initRows: Record<string, EditableImportCardState> = {};

      for (const grp of builtGroups) {
        const rep =
          grp.variants[grp.defaultVariantIndex]?.representative ?? grp.variants[0]?.representative;
        if (!rep) continue;
        initRows[grp.id] = {
          selected: grp.initialManagedUpstream === null,
          scope: grp.suggestedScope,
          name: grp.suggestedName,
          share: rep.suggestedShare,
          chosenVariantIndex: grp.defaultVariantIndex,
          editOpen: false,
          diffOpen: false,
          diffTab: grp.kind === 'conflict' ? 'conflict' : 'managed',
          testState: 'idle',
        };
      }

      setScanRes(res);
      setExistingUpstreams(currentUpstreams);
      setProjects(currentProjects);
      setGroups(builtGroups);
      setRows(initRows);
      setSubmitAttempted(false);
      setTouchedRows({});
      setSelectionError(null);
      setManagedCheckError(null);
      setOverwriteConfirmTargets(null);
      setScanState('success');
      appToast.success('扫描完成', `发现 ${builtGroups.length} 个候选服务`);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      const errMsg = getErrorMessage(err);
      setManagedCheckError(errMsg);
      setOverwriteConfirmTargets(null);
      setScanState('error');
      appToast.error('扫描失败', errMsg);
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current) {
        scanTimerRef.current = setTimeout(() => {
          scanTimerRef.current = null;
          if (mountedRef.current && seq === scanSeqRef.current) {
            setScanState('idle');
          }
        }, 1400);
      }
    }
  };

  const duplicateGroupIds = useMemo(
    () => detectDuplicateSelectedKeys(groups, rows, projects),
    [groups, rows, projects],
  );

  const mergedDuplicateCount = useMemo(
    () =>
      groups.reduce(
        (sum, grp) =>
          sum + grp.variants.reduce((vSum, v) => vSum + Math.max(0, v.sources.length - 1), 0),
        0,
      ),
    [groups],
  );

  const buildDefForCandidate = (c: ImportCandidate, row: EditableImportCardState): UpstreamDef => ({
    title: c.title || undefined,
    transport: c.transport,
    command: c.command || undefined,
    args: c.args || [],
    env: c.env || {},
    cwd: c.cwd || undefined,
    url: c.url || undefined,
    headers: c.headers || {},
    share: row.share,
    startupTimeoutSec: c.startupTimeoutSec || 3000,
    enabled: c.enabled !== false,
    tools: { allow: [], deny: [] },
    agents: { only: [] },
  });

  const handleTestCandidate = async (group: ImportCardGroup) => {
    const row = rows[group.id];
    if (!row) return;
    const variant = group.variants[row.chosenVariantIndex] ?? group.variants[0];
    const c = variant?.representative;
    if (!c) return;

    const scopeErr = validateImportScope(row.scope);
    const nameErr = validateUpstreamSlug(row.name);
    if (scopeErr || nameErr) {
      setTouchedRows((prev) => ({ ...prev, [group.id]: true }));
      setRows((prev) =>
        prev[group.id] ? { ...prev, [group.id]: { ...prev[group.id], editOpen: true } } : prev,
      );
      return;
    }

    if (testTimersRef.current[group.id]) {
      clearTimeout(testTimersRef.current[group.id]);
      delete testTimersRef.current[group.id];
    }

    const scanGen = scanSeqRef.current;
    const chosenVariantIndex = row.chosenVariantIndex;
    const reqSeq = ++testReqCounterRef.current;
    rowTestSeqRef.current[group.id] = reqSeq;

    setRows((prev) =>
      prev[group.id] ? { ...prev, [group.id]: { ...prev[group.id], testState: 'loading' } } : prev,
    );
    try {
      const res = await apiRequest<TestConnectionResult>('/upstreams/test', {
        method: 'POST',
        body: JSON.stringify({
          scope: resolveTargetScopeValue(row.scope, projects),
          name: row.name.trim(),
          projectRoot: c.projectRoot,
          definition: buildDefForCandidate(c, row),
        }),
      });
      if (
        !mountedRef.current ||
        scanGen !== scanSeqRef.current ||
        rowTestSeqRef.current[group.id] !== reqSeq
      ) {
        return;
      }
      setRows((prev) => {
        const cur = prev[group.id];
        if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
        return {
          ...prev,
          [group.id]: {
            ...cur,
            testState: res.ok ? 'success' : 'error',
            testOutcome: res.ok
              ? { ok: true, msg: `${res.tools.length} 工具` }
              : { ok: false, msg: formatConnectionError(res.error).summary },
          },
        };
      });
    } catch (err: unknown) {
      if (
        !mountedRef.current ||
        scanGen !== scanSeqRef.current ||
        rowTestSeqRef.current[group.id] !== reqSeq
      ) {
        return;
      }
      setRows((prev) => {
        const cur = prev[group.id];
        if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
        return {
          ...prev,
          [group.id]: {
            ...cur,
            testState: 'error',
            testOutcome: { ok: false, msg: getErrorMessage(err) },
          },
        };
      });
    } finally {
      if (
        mountedRef.current &&
        scanGen === scanSeqRef.current &&
        rowTestSeqRef.current[group.id] === reqSeq
      ) {
        testTimersRef.current[group.id] = setTimeout(() => {
          delete testTimersRef.current[group.id];
          if (
            !mountedRef.current ||
            scanGen !== scanSeqRef.current ||
            rowTestSeqRef.current[group.id] !== reqSeq
          ) {
            return;
          }
          setRows((prev) => {
            const cur = prev[group.id];
            if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
            return { ...prev, [group.id]: { ...cur, testState: 'idle' } };
          });
        }, 1800);
      }
    }
  };

  const executeApplyImport = async (selectedGroups: ImportCardGroup[]) => {
    if (applyingRef.current || applyState === 'loading' || applyState === 'success') return;
    if (managedCheckError) {
      setSelectionError(managedCheckError);
      return;
    }

    const items: Array<{
      scope: string;
      projectRoot: string | null | undefined;
      projectName: string;
      name: string;
      definition: UpstreamDef;
    }> = [];

    for (const grp of selectedGroups) {
      const row = rows[grp.id];
      const variant = grp.variants[row?.chosenVariantIndex ?? 0] ?? grp.variants[0];
      const c = variant?.representative;
      if (!row || !c) continue;
      items.push({
        scope: resolveTargetScopeValue(row.scope, projects),
        projectRoot: c.projectRoot,
        projectName: '',
        name: row.name.trim(),
        definition: buildDefForCandidate(c, row),
      });
    }

    if (applyTimerRef.current) {
      clearTimeout(applyTimerRef.current);
      applyTimerRef.current = null;
    }
    applyingRef.current = true;
    setApplyState('loading');
    try {
      const res = await apiRequest<{ ok: boolean; imported: number }>('/import/apply', {
        method: 'POST',
        body: JSON.stringify({ items }),
      });
      if (!mountedRef.current) return;
      setOverwriteConfirmTargets(null);
      setApplyState('success');
      appToast.success(`已导入 ${res.imported} 项配置至 Zevan`);
      applyTimerRef.current = setTimeout(() => {
        applyTimerRef.current = null;
        applyingRef.current = false;
        if (!mountedRef.current) return;
        setApplyState('idle');
        onImported();
      }, 450);
    } catch (err: unknown) {
      applyingRef.current = false;
      if (!mountedRef.current) return;
      setOverwriteConfirmTargets(null);
      setApplyState('error');
      appToast.error('写入配置失败', getErrorMessage(err));
      applyTimerRef.current = setTimeout(() => {
        applyTimerRef.current = null;
        if (mountedRef.current) setApplyState('idle');
      }, 1600);
    }
  };

  const handleApplyImport = async () => {
    if (!scanRes || applyingRef.current || applyState === 'loading' || applyState === 'success') {
      return;
    }
    if (managedCheckError) {
      setSelectionError(managedCheckError);
      return;
    }
    const selectedGroups = groups.filter((g) => Boolean(rows[g.id]?.selected));

    if (selectedGroups.length === 0) {
      setSelectionError('请至少勾选一项要导入的服务');
      return;
    }

    if (duplicateGroupIds.size > 0) {
      setSubmitAttempted(true);
      setRows((prev) => {
        const next = { ...prev };
        for (const dupId of duplicateGroupIds) {
          if (next[dupId]) next[dupId] = { ...next[dupId], editOpen: true };
        }
        return next;
      });
      setSelectionError('存在重复的「作用域 / 服务名称」，请修改名称或取消勾选后再导入');
      return;
    }
    setSelectionError(null);

    const invalidGroups = selectedGroups.filter((grp) => {
      const row = rows[grp.id];
      if (!row) return true;
      return Boolean(validateImportScope(row.scope) || validateUpstreamSlug(row.name));
    });
    if (invalidGroups.length > 0) {
      setSubmitAttempted(true);
      setTouchedRows((prev) => {
        const next = { ...prev };
        for (const grp of invalidGroups) {
          next[grp.id] = true;
        }
        return next;
      });
      setRows((prev) => {
        const next = { ...prev };
        for (const grp of invalidGroups) {
          if (next[grp.id]) next[grp.id] = { ...next[grp.id], editOpen: true };
        }
        return next;
      });
      return;
    }

    const overwriteList = selectedGroups
      .map((grp) => {
        const row = rows[grp.id];
        if (!row) return null;
        const managed = findManagedUpstream(row.scope, row.name, existingUpstreams, projects);
        if (!managed) return null;
        return `${resolveTargetScopeValue(row.scope, projects)}/${row.name.trim()}`;
      })
      .filter((v): v is string => Boolean(v));

    if (overwriteList.length > 0) {
      setOverwriteConfirmTargets(overwriteList);
      return;
    }

    await executeApplyImport(selectedGroups);
  };

  const hitFiles = useMemo(() => (scanRes?.files || []).filter((f) => f.exists), [scanRes?.files]);
  const projectColorMap = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const p of projects) {
      map.set(p.id.toLowerCase(), p.color);
    }
    return map;
  }, [projects]);

  return (
    <div className="space-y-5">
      {/* 扫描设置卡片 */}
      <section className="space-y-3 rounded-[11px] border border-border bg-card-subtle p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-[0.875rem] font-semibold text-foreground">扫描本机配置</h2>
            <Badge variant="secondary">只读</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-[0.75rem] select-none">
              <DesktopSwitch
                checked={includeUserFiles}
                onCheckedChange={setIncludeUserFiles}
                ariaLabel="包含用户级配置文件"
              />
              <span className="text-foreground">包含用户级配置</span>
            </div>
            <StatefulButton
              size="sm"
              state={scanState}
              loadingText="扫描中"
              successText="扫描完成"
              errorText="扫描失败"
              icon={<MagnifyingGlass className="size-3.5" />}
              onClick={() => void handleScan()}
              className="h-8 rounded-[8px] px-3.5 text-[0.78125rem]"
            >
              开始扫描
            </StatefulButton>
          </div>
        </div>

        <div className="border-t border-border/70 pt-2.5">
          <button
            type="button"
            aria-expanded={extraDirsOpen}
            onClick={() => setExtraDirsOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer select-none"
          >
            <CaretDown
              weight="bold"
              className={cn(
                'size-3 transition-transform duration-150',
                !extraDirsOpen && '-rotate-90',
              )}
            />
            <span>附加项目目录</span>
            {projectRootsText.trim().length > 0 && (
              <span className="text-[0.6875rem] tabular-nums text-ink-3">
                (
                {
                  projectRootsText
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean).length
                }
                )
              </span>
            )}
          </button>
          {extraDirsOpen && (
            <div className="mt-2">
              <Textarea
                rows={3}
                value={projectRootsText}
                onChange={(e) => setProjectRootsText(e.target.value)}
                placeholder={'每行一个项目路径，如 D:/Projects/my-app'}
                className="bg-card"
              />
            </div>
          )}
        </div>
        {!scanRes && <FieldError message={managedCheckError} />}
      </section>

      {scanRes && (
        <>
          {/* 单行紧凑命中配置文件短徽章 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[0.75rem] font-medium text-ink-2">命中配置文件：</span>
            {hitFiles.length === 0 ? (
              <span className="text-[0.75rem] text-ink-3">未找到任何已存在的配置文件</span>
            ) : (
              hitFiles.map((f) => (
                <Badge
                  key={`${f.sourceKind}-${f.path}`}
                  variant={f.error ? 'danger' : 'secondary'}
                  title={f.error ? `${f.path}\n${f.error}` : f.path}
                  className="tabular-nums"
                >
                  {extractImportClientName(f.sourceKind)} ({f.entryCount})
                </Badge>
              ))
            )}
          </div>

          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[0.8125rem] font-semibold tabular-nums text-foreground">
                候选服务 ({groups.length})
                {mergedDuplicateCount > 0 && (
                  <span className="ml-1.5 font-normal text-ink-3">
                    · 已合并 {mergedDuplicateCount} 处重复
                  </span>
                )}
              </h2>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    const next = { ...rows };
                    Object.keys(next).forEach((k) => {
                      next[k] = { ...next[k], selected: true };
                    });
                    setRows(next);
                    setSelectionError(null);
                  }}
                >
                  全选
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    const next = { ...rows };
                    Object.keys(next).forEach((k) => {
                      next[k] = { ...next[k], selected: false };
                    });
                    setRows(next);
                  }}
                >
                  清空勾选
                </Button>
                <StatefulButton
                  size="sm"
                  state={applyState}
                  disabled={Boolean(managedCheckError)}
                  loadingText="写入中"
                  successText="导入完成"
                  errorText="导入失败"
                  icon={<DownloadSimple weight="bold" className="size-3.5" />}
                  onClick={() => void handleApplyImport()}
                  className="h-6.5 rounded-[7px] px-3 text-[0.71875rem]"
                >
                  确认导入勾选服务
                </StatefulButton>
              </div>
            </div>

            <FieldError message={managedCheckError || selectionError} />

            {groups.length === 0 ? (
              <div className="rounded-[10px] border border-border bg-card py-10 text-center text-[0.78125rem] text-ink-3">
                在所选扫描位置未发现可导入的 MCP 服务条目
              </div>
            ) : (
              <div className="space-y-2">
                {groups.map((group) => {
                  const row = rows[group.id];
                  if (!row) return null;
                  const activeVariant = group.variants[row.chosenVariantIndex] ?? group.variants[0];
                  const c = activeVariant?.representative;
                  if (!c) return null;

                  const isConflict = group.kind === 'conflict' && group.variants.length > 1;
                  const managedUpstream = findManagedUpstream(
                    row.scope,
                    row.name,
                    existingUpstreams,
                    projects,
                  );
                  const isDuplicate = duplicateGroupIds.has(group.id);
                  const sourceInfo = formatVariantClientsLabel(activeVariant.sources);
                  const activePathInfo = formatVariantPathSummary(activeVariant.sources);
                  const fullEndpoint = formatRedactedImportEndpoint(c);
                  const normalizeTip = buildImportNormalizeTooltip(c);
                  const primaryBadge = resolveImportCardPrimaryBadge({
                    isConflict,
                    variantCount: group.variants.length,
                    managedUpstream,
                    kind: group.kind,
                    rawCount: group.rawCount,
                  });
                  const scopeErr = validateImportScope(row.scope);
                  const nameErr =
                    validateUpstreamSlug(row.name) || (isDuplicate ? '与其他勾选项重名' : null);
                  const showScopeErr = Boolean(
                    scopeErr &&
                      (touchedRows[group.id] ||
                        (row.selected && submitAttempted) ||
                        row.scope.trim().length > 0),
                  );
                  const showNameErr = Boolean(
                    nameErr &&
                      (isDuplicate ||
                        touchedRows[group.id] ||
                        (row.selected && submitAttempted) ||
                        row.name.trim().length > 0),
                  );
                  const hasCardErr = showScopeErr || showNameErr || isDuplicate;
                  const resolvedScope = resolveTargetScopeValue(row.scope, projects);
                  const isGlobalScope = !resolvedScope || resolvedScope.toLowerCase() === 'global';
                  const projectTagStyle = !isGlobalScope
                    ? resolveProjectTagStyle(
                        projectColorMap.get(resolvedScope.toLowerCase()),
                        isDark,
                      )
                    : null;
                  const canCompare = isConflict || Boolean(managedUpstream);
                  const activeDiffTab =
                    isConflict && managedUpstream
                      ? row.diffTab
                      : isConflict
                        ? 'conflict'
                        : 'managed';

                  const conflictComparisonRows =
                    row.diffOpen && isConflict
                      ? buildSideBySideConfigComparison(group.variants.map((v) => v.representative))
                      : null;
                  const conflictClientCount = Math.max(
                    new Set(
                      group.variants.flatMap((v) =>
                        v.sources.map((s) => extractImportClientName(s.sourceLabel)),
                      ),
                    ).size,
                    group.variants.length,
                  );
                  const managedComparisonRows =
                    row.diffOpen && managedUpstream
                      ? buildSideBySideConfigComparison([managedUpstream.definition, c], {
                          normalizeAllSecretsToMask: true,
                        })
                      : null;
                  const managedDiffFieldCount = managedComparisonRows
                    ? managedComparisonRows.filter((field) => field.differs).length
                    : 0;

                  return (
                    <div
                      key={group.id}
                      className={cn(
                        'overflow-hidden rounded-[10px] border bg-card transition-colors',
                        hasCardErr
                          ? 'border-destructive/55 bg-destructive/[0.02]'
                          : row.selected
                            ? 'border-border-strong'
                            : 'border-border',
                      )}
                    >
                      {/* 清爽两行横向主卡片 */}
                      <div className="flex items-center gap-3 px-3.5 py-2.5">
                        <div className="flex shrink-0 items-center gap-2.5">
                          <Checkbox
                            checked={row.selected}
                            onCheckedChange={(v) => {
                              const checked = Boolean(v);
                              setRows((prev) => ({
                                ...prev,
                                [group.id]: { ...prev[group.id], selected: checked },
                              }));
                              if (checked) {
                                setSelectionError(null);
                              }
                            }}
                          />
                          <UpstreamIcon icon={managedUpstream?.definition.icon} size="sm" />
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          {/* 第 1 行：服务名 + 规整提示 + 协议 + 作用域 + 至多 1 个状态/聚合徽章 */}
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span
                              title={row.name.trim() || group.suggestedName}
                              className="max-w-[16rem] truncate font-mono text-[0.8125rem] font-semibold text-foreground"
                            >
                              {row.name.trim() || group.suggestedName}
                            </span>

                            {normalizeTip && (
                              <span
                                role="img"
                                title={normalizeTip}
                                aria-label={normalizeTip}
                                className="inline-flex shrink-0 items-center text-amber-500"
                              >
                                <Warning weight="fill" className="size-3.5" />
                              </span>
                            )}

                            <span className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] font-mono text-[0.625rem] leading-none font-medium uppercase text-ink-2">
                              {c.transport}
                            </span>

                            {isGlobalScope ? (
                              <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] leading-none font-medium text-ink-2">
                                全局
                              </span>
                            ) : (
                              projectTagStyle && (
                                <span
                                  title={resolvedScope}
                                  className="inline-flex max-w-[10rem] shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-[1px] font-mono text-[0.65625rem] leading-none font-medium"
                                  style={{
                                    backgroundColor: projectTagStyle.backgroundColor,
                                    borderColor: projectTagStyle.borderColor,
                                    color: projectTagStyle.color,
                                  }}
                                >
                                  <span
                                    className="size-1.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: projectTagStyle.hex }}
                                  />
                                  <span className="truncate">{resolvedScope}</span>
                                </span>
                              )
                            )}

                            {primaryBadge && (
                              <Badge variant={primaryBadge.variant} className="text-[0.625rem]">
                                {primaryBadge.label}
                              </Badge>
                            )}
                          </div>

                          {/* 第 2 行：单行截断命令/URL + 来源客户端 */}
                          <div className="flex min-w-0 items-center gap-1.5 text-[0.71875rem]">
                            <span
                              title={fullEndpoint}
                              className="min-w-0 truncate font-mono text-xs text-ink-2"
                            >
                              {fullEndpoint || '—'}
                            </span>
                            <span aria-hidden="true" className="shrink-0 text-ink-3/70">
                              ·
                            </span>
                            <span
                              title={sourceInfo.title}
                              className="shrink-0 whitespace-nowrap text-ink-3"
                            >
                              来源: {sourceInfo.label}
                            </span>
                          </div>
                        </div>

                        {/* 右侧紧凑操作区 */}
                        <div className="flex shrink-0 items-center gap-1.5">
                          {row.testOutcome &&
                            (row.testOutcome.ok ? (
                              <span className="inline-flex shrink-0 items-center gap-1 text-[0.71875rem] font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                                <Check weight="bold" className="size-3" />
                                <span>{row.testOutcome.msg}</span>
                              </span>
                            ) : (
                              <span
                                title={row.testOutcome.msg}
                                className="inline-flex max-w-[8rem] shrink-0 items-center gap-1 text-[0.71875rem] font-medium text-destructive"
                              >
                                <XCircle weight="fill" className="size-3.5 shrink-0" />
                                <span className="truncate">{row.testOutcome.msg}</span>
                              </span>
                            ))}

                          <Button
                            type="button"
                            variant={row.editOpen ? 'secondary' : 'ghost'}
                            size="xs"
                            aria-expanded={row.editOpen}
                            onClick={() =>
                              setRows((prev) => ({
                                ...prev,
                                [group.id]: {
                                  ...prev[group.id],
                                  editOpen: !prev[group.id].editOpen,
                                },
                              }))
                            }
                            className="h-6.5 rounded-[7px] px-2 text-[0.71875rem]"
                          >
                            <PencilSimple className="size-3" />
                            编辑
                          </Button>

                          {canCompare && (
                            <Button
                              type="button"
                              variant={row.diffOpen ? 'secondary' : 'ghost'}
                              size="xs"
                              aria-expanded={row.diffOpen}
                              onClick={() =>
                                setRows((prev) => ({
                                  ...prev,
                                  [group.id]: {
                                    ...prev[group.id],
                                    diffOpen: !prev[group.id].diffOpen,
                                  },
                                }))
                              }
                              className="h-6.5 rounded-[7px] px-2 text-[0.71875rem]"
                            >
                              {isConflict ? '比对 Diff' : '比对'}
                            </Button>
                          )}

                          <StatefulButton
                            variant="outline"
                            size="sm"
                            state={row.testState}
                            loadingText="测试"
                            successText="通过"
                            errorText="失败"
                            icon={<Lightning weight="regular" className="size-3.5" />}
                            onClick={() => void handleTestCandidate(group)}
                            className="h-6.5 rounded-[7px] px-2 text-[0.71875rem]"
                          >
                            测试
                          </StatefulButton>
                        </div>
                      </div>

                      {/* 就地展开编辑抽屉 */}
                      {row.editOpen && (
                        <div className="border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                            <div className="space-y-1">
                              <Label required className="text-[0.6875rem]">
                                作用域
                              </Label>
                              <Input
                                value={row.scope}
                                error={showScopeErr}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRows((prev) => ({
                                    ...prev,
                                    [group.id]: { ...prev[group.id], scope: val },
                                  }));
                                  setTouchedRows((prev) => ({ ...prev, [group.id]: true }));
                                }}
                                placeholder="global 或项目 ID"
                                className="h-7 bg-card font-mono text-[0.75rem]"
                              />
                              <FieldError message={showScopeErr ? scopeErr : null} />
                            </div>

                            <div className="space-y-1">
                              <Label required className="text-[0.6875rem]">
                                服务名称
                              </Label>
                              <Input
                                value={row.name}
                                error={showNameErr}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRows((prev) => ({
                                    ...prev,
                                    [group.id]: { ...prev[group.id], name: val },
                                  }));
                                  setTouchedRows((prev) => ({ ...prev, [group.id]: true }));
                                }}
                                className="h-7 bg-card font-mono text-[0.75rem]"
                              />
                              <FieldError message={showNameErr ? nameErr : null} />
                            </div>

                            <div className="space-y-1">
                              <Label className="text-[0.6875rem]">复用范围</Label>
                              <Select
                                value={row.share}
                                onValueChange={(val) =>
                                  setRows((prev) => ({
                                    ...prev,
                                    [group.id]: { ...prev[group.id], share: val as ShareScope },
                                  }))
                                }
                              >
                                <SelectTrigger className="h-7 w-full rounded-[7px] bg-card px-2 text-[0.75rem]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="session">按会话独占</SelectItem>
                                  <SelectItem value="project">按项目复用</SelectItem>
                                  <SelectItem value="global">全局共享</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* 并排对比卡片展开区 */}
                      {row.diffOpen && canCompare && (
                        <div className="border-t border-border bg-card-subtle/60 px-3.5 py-3">
                          <div className="space-y-3">
                            {isConflict && managedUpstream && (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRows((prev) => ({
                                      ...prev,
                                      [group.id]: { ...prev[group.id], diffTab: 'conflict' },
                                    }))
                                  }
                                  className={cn(
                                    'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                                    activeDiffTab === 'conflict'
                                      ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                                      : 'text-ink-2 hover:text-foreground',
                                  )}
                                >
                                  多端来源差异
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRows((prev) => ({
                                      ...prev,
                                      [group.id]: { ...prev[group.id], diffTab: 'managed' },
                                    }))
                                  }
                                  className={cn(
                                    'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                                    activeDiffTab === 'managed'
                                      ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                                      : 'text-ink-2 hover:text-foreground',
                                  )}
                                >
                                  与已托管对比
                                </button>
                              </div>
                            )}

                            {activeDiffTab === 'conflict' &&
                            isConflict &&
                            conflictComparisonRows ? (
                              <div className="space-y-2.5">
                                <p className="text-[0.75rem] text-ink-2">
                                  <span className="font-mono font-semibold text-foreground">
                                    {row.name.trim() || group.suggestedName}
                                  </span>{' '}
                                  在本机 {conflictClientCount}{' '}
                                  个客户端配置不一致（已高亮差异字段，点击卡片切换导入版本）
                                </p>
                                <div
                                  role="radiogroup"
                                  aria-label={`选择 ${row.name.trim() || group.suggestedName} 导入版本`}
                                  className={cn(
                                    'grid gap-3',
                                    group.variants.length === 2
                                      ? 'grid-cols-1 md:grid-cols-2'
                                      : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3',
                                  )}
                                >
                                  {group.variants.map((variant, vIdx) => {
                                    const picked = row.chosenVariantIndex === vIdx;
                                    const vClients = formatVariantClientsLabel(variant.sources);
                                    const vPath = formatVariantPathSummary(variant.sources);
                                    const mtimeText = formatImportSourceMtime(
                                      variant.latestModifiedAt,
                                    );
                                    const selectVariant = () => {
                                      if (picked) return;
                                      if (testTimersRef.current[group.id]) {
                                        clearTimeout(testTimersRef.current[group.id]);
                                        delete testTimersRef.current[group.id];
                                      }
                                      rowTestSeqRef.current[group.id] = ++testReqCounterRef.current;
                                      setRows((prev) =>
                                        prev[group.id]
                                          ? {
                                              ...prev,
                                              [group.id]: {
                                                ...prev[group.id],
                                                chosenVariantIndex: vIdx,
                                                share: variant.representative.suggestedShare,
                                                testState: 'idle',
                                                testOutcome: undefined,
                                              },
                                            }
                                          : prev,
                                      );
                                    };
                                    return (
                                      <div
                                        key={variant.fingerprint}
                                        role="radio"
                                        aria-checked={picked}
                                        tabIndex={0}
                                        onClick={selectVariant}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            selectVariant();
                                          }
                                        }}
                                        className={cn(
                                          'flex min-w-0 flex-col gap-2 rounded-[10px] border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                                          picked
                                            ? 'border-primary bg-card shadow-[inset_0_0_0_1px_var(--primary)]'
                                            : 'border-border bg-card/65 hover:border-border-strong hover:bg-card cursor-pointer',
                                        )}
                                      >
                                        <div className="flex items-start justify-between gap-2">
                                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                            <span
                                              aria-hidden="true"
                                              className={cn(
                                                'grid size-3.5 shrink-0 place-items-center rounded-full border',
                                                picked
                                                  ? 'border-foreground bg-foreground'
                                                  : 'border-border-strong bg-card',
                                              )}
                                            >
                                              {picked && (
                                                <span className="size-1.5 rounded-full bg-background" />
                                              )}
                                            </span>
                                            <span
                                              title={vClients.title}
                                              className="truncate text-[0.78125rem] font-semibold text-foreground"
                                            >
                                              {vClients.label}
                                            </span>
                                            {mtimeText && (
                                              <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                                                {mtimeText}
                                              </span>
                                            )}
                                            {vIdx === 0 && (
                                              <span className="shrink-0 rounded-[4px] bg-secondary px-1.5 py-[1px] text-[0.625rem] font-medium text-ink-2">
                                                最近修改
                                              </span>
                                            )}
                                          </div>
                                          <span
                                            className={cn(
                                              'shrink-0 rounded-[5px] px-1.5 py-[1px] text-[0.65625rem] font-medium',
                                              picked
                                                ? 'bg-foreground text-background'
                                                : 'border border-border bg-secondary text-ink-2',
                                            )}
                                          >
                                            {picked ? '将导入此配置' : '点击选用'}
                                          </span>
                                        </div>

                                        <div
                                          title={vPath.title}
                                          className="truncate font-mono text-[0.6875rem] text-ink-3"
                                        >
                                          {vPath.label}
                                        </div>

                                        <SideBySideConfigFields
                                          rows={conflictComparisonRows}
                                          columnIndex={vIdx}
                                        />
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            ) : (
                              managedUpstream &&
                              managedComparisonRows && (
                                <div className="space-y-2.5">
                                  <p className="text-[0.75rem] text-ink-2">
                                    {managedDiffFieldCount === 0
                                      ? '与 Zevan 当前配置关键字段一致（无可见差异）'
                                      : `与 Zevan 当前配置对比（已高亮 ${managedDiffFieldCount} 处差异字段）`}
                                  </p>
                                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                    <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                                          Zevan 当前配置
                                        </span>
                                        <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                                          当前生效
                                        </span>
                                      </div>
                                      <div className="truncate font-mono text-[0.6875rem] text-ink-3">
                                        {managedUpstream.scope}/{managedUpstream.name}
                                      </div>
                                      <SideBySideConfigFields
                                        rows={managedComparisonRows}
                                        columnIndex={0}
                                      />
                                    </div>

                                    <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                                      <div className="flex items-center justify-between gap-2">
                                        <span
                                          title={sourceInfo.title}
                                          className="truncate text-[0.78125rem] font-semibold text-foreground"
                                        >
                                          待导入配置 · {sourceInfo.label}
                                        </span>
                                        <span className="shrink-0 rounded-[5px] border border-amber-500/35 bg-amber-500/12 px-1.5 py-[1px] text-[0.65625rem] font-medium text-amber-800 dark:text-amber-300">
                                          勾选导入后将覆盖
                                        </span>
                                      </div>
                                      <div
                                        title={activePathInfo.title}
                                        className="truncate font-mono text-[0.6875rem] text-ink-3"
                                      >
                                        {activePathInfo.label}
                                      </div>
                                      <SideBySideConfigFields
                                        rows={managedComparisonRows}
                                        columnIndex={1}
                                      />
                                    </div>
                                  </div>
                                </div>
                              )
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {/* 覆盖已托管服务二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(overwriteConfirmTargets && overwriteConfirmTargets.length > 0)}
        onOpenChange={(open) => {
          if (!open && applyState !== 'loading') {
            setOverwriteConfirmTargets(null);
          }
        }}
        title="确认覆盖已托管服务"
        description={`以下 ${overwriteConfirmTargets?.length ?? 0} 项服务已存在于 Zevan 中，确认导入将覆盖原配置：${(overwriteConfirmTargets || []).join('、')}`}
        confirmText="确认覆盖导入"
        busyText="写入中…"
        busy={applyState === 'loading'}
        onConfirm={async () => {
          const selectedGroups = groups.filter((g) => Boolean(rows[g.id]?.selected));
          await executeApplyImport(selectedGroups);
        }}
      />
    </div>
  );
}
