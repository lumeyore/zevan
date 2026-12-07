import type {
  ImportCandidate,
  ScanResult,
  ShareScope,
  TransportKind,
  UpstreamSummary,
} from '@/lib/api';
import { validateProjectId } from '@/lib/format';

/** 可对比的配置脱敏字段集合 */
export interface ComparableImportConfigInput {
  transport: TransportKind;
  command?: string | null;
  args?: readonly string[];
  cwd?: string | null;
  url?: string | null;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

/** 导入候选变体的单个来源信息 */
export interface ImportVariantSource {
  sourceLabel: string;
  sourcePath: string;
  sourceModifiedAt?: number | null;
}

/** 按内容指纹聚合的导入候选变体 */
export interface ImportCandidateVariant {
  fingerprint: string;
  representative: ImportCandidate;
  sources: ImportVariantSource[];
  latestModifiedAt: number | null;
}

export type ImportCardKind = 'single' | 'merged' | 'conflict';

/** 按作用域与服务名归并后的导入分组 */
export interface ImportCardGroup {
  id: string;
  kind: ImportCardKind;
  suggestedScope: string;
  suggestedName: string;
  rawCount: number;
  variants: ImportCandidateVariant[];
  defaultVariantIndex: number;
  initialManagedUpstream: UpstreamSummary | null;
}

/** 导入列表行的可编辑状态 */
export interface EditableImportCardState {
  selected: boolean;
  scope: string;
  name: string;
  share: ShareScope;
  chosenVariantIndex: number;
  editOpen: boolean;
  diffOpen: boolean;
  diffTab: 'conflict' | 'managed';
  testState: 'idle' | 'loading' | 'success' | 'error';
  testOutcome?: { ok: boolean; msg: string };
}

/** 并排配置对比中的单行键值 */
export interface AlignedConfigFieldRow {
  key: string;
  values: Array<string | null>;
  differs: boolean;
}

/** 配置导入来源客户端筛选摘要 */
export interface ImportClientFilterSummary {
  hitClients: Array<{ client: string; count: number }>;
  unhitClients: Array<{ client: string; paths: string[] }>;
}

/** 将导入候选转换为后端脱敏后的可对比展示配置 */
export function toRedactedComparableConfig(c: ImportCandidate): ComparableImportConfigInput {
  return {
    transport: c.transport,
    command: c.redacted.command,
    args: c.redacted.args,
    cwd: c.redacted.cwd,
    url: c.redacted.url,
    env: c.redacted.env,
    headers: c.redacted.headers,
  };
}

/** 读取后端产出的导入候选项脱敏端点摘要 */
export function formatRedactedImportEndpoint(candidate: Pick<ImportCandidate, 'redacted'>): string {
  return candidate.redacted.endpointSummary;
}

/** 提取单份已脱敏配置的结构化字段映射 */
function extractComparableConfigMap(cfg: ComparableImportConfigInput): {
  baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>>;
  envFields: Map<string, string>;
  headerFields: Map<string, string>;
} {
  const baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>> = {
    transport: cfg.transport,
  };
  if (cfg.transport === 'stdio') {
    const cmd = (cfg.command || '').trim();
    if (cmd) baseFields.command = cmd;
    const args = cfg.args || [];
    if (args.length > 0) baseFields.args = args.join(' ');
    const cwd = (cfg.cwd || '').trim();
    if (cwd) baseFields.cwd = cwd;
  } else {
    const url = (cfg.url || '').trim();
    if (url) baseFields.url = url;
  }
  const envFields = new Map<string, string>();
  for (const [key, val] of Object.entries(cfg.env || {}).sort(([a], [b]) => a.localeCompare(b))) {
    envFields.set(key, val);
  }
  const headerFields = new Map<string, string>();
  for (const [key, val] of Object.entries(cfg.headers || {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    headerFields.set(key, val);
  }
  return { baseFields, envFields, headerFields };
}

/** 构建多份配置严格对齐的脱敏键值对比行 */
export function buildSideBySideConfigComparison(
  configs: readonly ComparableImportConfigInput[],
): AlignedConfigFieldRow[] {
  const maps = configs.map((cfg) => extractComparableConfigMap(cfg));
  const rows: AlignedConfigFieldRow[] = [];
  const pushRow = (key: string, values: Array<string | null>) => {
    const distinct = new Set(values.map((v) => (v === null ? '__ABSENT__' : v)));
    rows.push({ key, values, differs: distinct.size > 1 });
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
    if (key === 'transport' || values.some((v) => v !== null)) pushRow(key, values);
  }
  const envKeySet = new Set<string>();
  for (const m of maps) for (const k of m.envFields.keys()) envKeySet.add(k);
  for (const envKey of Array.from(envKeySet).sort((a, b) => a.localeCompare(b))) {
    pushRow(
      `env.${envKey}`,
      maps.map((m) => m.envFields.get(envKey) ?? null),
    );
  }
  const headerKeySet = new Set<string>();
  for (const m of maps) for (const k of m.headerFields.keys()) headerKeySet.add(k);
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
export function resolveTargetScopeValue(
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
  return new Date(tsMs).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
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
    { suggestedScope: string; suggestedName: string; items: ImportCandidate[] }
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
      if (
        !vBucket.sources.some(
          (s) => s.sourceLabel === cand.sourceLabel && s.sourcePath === cand.sourcePath,
        )
      ) {
        vBucket.sources.push({
          sourceLabel: cand.sourceLabel,
          sourcePath: cand.sourcePath,
          sourceModifiedAt: candMtime,
        });
      }
    });
    const variants: ImportCandidateVariant[] = fpOrder
      .flatMap((fp) => {
        const found = fpBuckets.get(fp);
        return found ? [{ fp, ...found }] : [];
      })
      .sort((a, b) => {
        const aTime = a.latestModifiedAt ?? -1;
        const bTime = b.latestModifiedAt ?? -1;
        return bTime !== aTime ? bTime - aTime : a.firstIndex - b.firstIndex;
      })
      .map((entry) => ({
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

/** 判定导入行是否允许勾选与导入 */
export function canSelectImportRow(
  row: Pick<EditableImportCardState, 'scope' | 'name'> | undefined,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): boolean {
  if (!row) return false;
  return findManagedUpstream(row.scope, row.name, existingUpstreams, projects) === null;
}

/** 判定导入行当前是否处于有效勾选状态 */
export function isImportRowEffectivelySelected(
  row: Pick<EditableImportCardState, 'selected' | 'scope' | 'name'> | undefined,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): boolean {
  return Boolean(row?.selected) && canSelectImportRow(row, existingUpstreams, projects);
}

/** 更新导入行目标作用域或名称，命中已托管冲突时立即归零勾选 */
export function patchImportRowTarget(
  row: EditableImportCardState,
  patch: Partial<Pick<EditableImportCardState, 'scope' | 'name'>>,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): EditableImportCardState {
  const next = { ...row, ...patch };
  return canSelectImportRow(next, existingUpstreams, projects)
    ? next
    : { ...next, selected: false };
}

/** 检测当前勾选项中重名的分组 ID 集合 */
export function detectDuplicateSelectedKeys(
  groups: readonly ImportCardGroup[],
  rows: Record<string, EditableImportCardState>,
  projects?: ReadonlyArray<{ id: string }>,
  existingUpstreams: readonly UpstreamSummary[] = [],
): Set<string> {
  const byIdentity = new Map<string, string[]>();
  for (const group of groups) {
    const row = rows[group.id];
    if (!isImportRowEffectivelySelected(row, existingUpstreams, projects)) continue;
    const scopeTrim = row.scope.trim();
    const nameTrim = row.name.trim();
    if (!scopeTrim || !nameTrim) continue;
    const identity = buildImportIdentityKey(scopeTrim, nameTrim, projects);
    const list = byIdentity.get(identity);
    if (list) list.push(group.id);
    else byIdentity.set(identity, [group.id]);
  }
  const colliding = new Set<string>();
  for (const ids of byIdentity.values()) {
    if (ids.length > 1) for (const id of ids) colliding.add(id);
  }
  return colliding;
}

/** 校验导入行作用域 */
export function validateImportScope(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '请填写作用域';
  if (value.toLowerCase() === 'global') return null;
  return validateProjectId(value);
}

/** 展开格式化来源客户端清单，超 3 端时保留前 3 端并附总数 */
export function formatVariantClientsLabel(sources: readonly ImportVariantSource[]): {
  label: string;
  title: string;
  clientNames: string[];
} {
  if (sources.length === 0) return { label: '未知来源', title: '', clientNames: [] };
  const clientNames: string[] = [];
  for (const s of sources) {
    const name = extractImportClientName(s.sourceLabel);
    if (!clientNames.includes(name)) clientNames.push(name);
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
  if (sources.length === 0) return { label: '—', title: '' };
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
  if (opts.managedUpstream) return { label: '已托管', variant: 'secondary' };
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
  if (raw && suggested && raw !== suggested) parts.push(`名称已规整：${raw} → ${suggested}`);
  for (const w of candidate.warnings || []) {
    const clean = w.trim();
    if (clean && !parts.includes(clean)) parts.push(clean);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/** 从扫描来源文本提取客户端简名 */
export function extractClientLabel(source: string): string {
  const clean = source.trim();
  if (!clean) return '未知客户端';
  const parenIdx = clean.indexOf('(');
  const fullParenIdx = clean.indexOf('（');
  const cut =
    parenIdx >= 0 && fullParenIdx >= 0
      ? Math.min(parenIdx, fullParenIdx)
      : parenIdx >= 0
        ? parenIdx
        : fullParenIdx;
  return (cut > 0 ? clean.slice(0, cut) : clean).trim() || clean;
}

/** 统计命中与未命中的客户端来源 */
export function summarizeImportScanClients(
  files: readonly ScanResult['files'][number][],
  groupClientNames: ReadonlyArray<readonly string[]>,
): ImportClientFilterSummary {
  const hitCountMap = new Map<string, number>();
  for (const clients of groupClientNames) {
    for (const c of new Set(clients)) {
      hitCountMap.set(c, (hitCountMap.get(c) ?? 0) + 1);
    }
  }
  const fileClients = new Map<string, { hasHit: boolean; paths: string[] }>();
  for (const f of files) {
    const client = extractClientLabel(f.sourceKind);
    const cur = fileClients.get(client) ?? { hasHit: false, paths: [] };
    if (f.exists && f.entryCount > 0) cur.hasHit = true;
    if (f.path && !cur.paths.includes(f.path)) cur.paths.push(f.path);
    fileClients.set(client, cur);
  }
  const hitClients = Array.from(hitCountMap.entries())
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([client, count]) => ({ client, count }));
  const hitSet = new Set(hitClients.map((item) => item.client));
  const unhitClients = Array.from(fileClients.entries())
    .filter(([client, info]) => !hitSet.has(client) && !info.hasHit)
    .map(([client, info]) => ({ client, paths: info.paths }))
    .sort((a, b) => a.client.localeCompare(b.client));
  return { hitClients, unhitClients };
}

/** 判断候选项是否属于安全可一键勾选的新服务 */
export function isSafeImportGroup(opts: {
  isConflict: boolean;
  managedUpstream: UpstreamSummary | null;
  warnings?: readonly string[] | null;
  hasPathRisk?: boolean;
}): boolean {
  if (opts.managedUpstream !== null) return false;
  if (opts.isConflict) return false;
  if (opts.hasPathRisk) return false;
  return !opts.warnings?.some((w) => w.trim().length > 0);
}

/** 提取单行克制告警原因说明 */
export function formatImportInlineWarning(
  candidate: Pick<ImportCandidate, 'command' | 'args' | 'warnings'>,
): string | null {
  const firstWarn = (candidate.warnings || []).map((w) => w.trim()).find(Boolean);
  if (firstWarn) return firstWarn;
  const joined = [candidate.command || '', ...(candidate.args || [])].join(' ');
  if (/app-\d+\.\d+|versions?[/\\]\d+\.\d+/i.test(joined)) {
    return '路径随应用版本变动，导入前建议先测试';
  }
  return null;
}
