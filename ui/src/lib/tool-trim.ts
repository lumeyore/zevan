/** 高开销工具阈值（≥1k 字符单元） */
export const HEAVY_TOOL_TOKEN_THRESHOLD = 1000;

/** 批量停用零调用工具的最小冷启动观察窗口（24 小时） */
export const COLD_START_MIN_AGE_SEC = 24 * 3600;

/** 批量停用零调用工具的首日高活跃豁免阈值（7 日累计调用次数） */
export const COLD_START_MIN_CALLS = 10;

/** 工具列表分段筛选维度 */
export type ToolFilterMode = 'all' | 'heavy' | 'unused';

/** 工具列表排序方式 */
export type ToolSortMode = 'default' | 'tokens_desc' | 'calls_desc';

/** 参与瘦身治理与筛选的工具形状 */
export interface GovernableToolLike {
  originalName: string;
  exposedName?: string;
  effectiveName?: string;
  description?: string | null;
  effectiveDescription?: string | null;
  estimatedTokens: number;
  allowed: boolean;
  projectDisabled?: boolean;
  calls7d: number;
  failed7d: number;
}

/** 工具分段筛选各桶计数 */
export interface ToolFilterCounts {
  all: number;
  heavy: number;
  unused: number;
}

/** 批量停用零调用工具的冷启动评估结果 */
export interface ZeroCallTrimEligibility {
  eligible: boolean;
  hasUnusedPendingGate: boolean;
  enabledCount: number;
  keptCount: number;
  zeroCallTools: string[];
  currentTokens: number;
  afterTokens: number;
  savedTokens: number;
  totalCalls7d: number;
}

/** 纯本地零依赖提取说明文本首句 */
export function extractFirstSentence(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const firstParagraph =
    normalized
      .split(/\n\s*\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? normalized;
  const singleLine = firstParagraph.replace(/\s*\n+\s*/g, ' ').trim();
  if (!singleLine) return '';

  // 优先匹配中文句末标点
  const zhMatch = singleLine.match(/^(.+?[。！？])/);
  // 匹配英文句末标点且避开小数与常见缩写
  const enMatch = singleLine.match(/^(.+?[.!?])(?=\s|$)/);

  const candidates: string[] = [];
  if (zhMatch?.[1]) candidates.push(zhMatch[1].trim());
  if (enMatch?.[1]) {
    const candidate = enMatch[1].trim();
    if (!/(?:\be\.g\.|\bi\.e\.|\betc\.|\bv\d+\.|\d+\.)$/i.test(candidate)) {
      candidates.push(candidate);
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.length - b.length);
    return candidates[0];
  }
  return singleLine;
}

/** 判定单个工具在当前作用域是否处于启用态 */
export function isToolEffectivelyEnabled(
  tool: GovernableToolLike,
  enabledMap?: Readonly<Record<string, boolean>>,
): boolean {
  const allowed = enabledMap ? Boolean(enabledMap[tool.originalName]) : tool.allowed;
  return allowed && !tool.projectDisabled;
}

/** 计算冷启动保护下的批量停用零调用工具资格与节省预估 */
export function evaluateZeroCallTrimEligibility(params: {
  tools: readonly GovernableToolLike[];
  catalogFetchedAt?: number | null;
  nowSec?: number;
  enabledMap?: Readonly<Record<string, boolean>>;
}): ZeroCallTrimEligibility {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  let enabledCount = 0;
  let keptCount = 0;
  let currentTokens = 0;
  let afterTokens = 0;
  let totalCalls7d = 0;
  const zeroCallTools: string[] = [];

  for (const tool of params.tools) {
    totalCalls7d += Math.max(0, tool.calls7d || 0);
    if (!isToolEffectivelyEnabled(tool, params.enabledMap)) continue;
    const tok = Math.max(0, tool.estimatedTokens || 0);
    enabledCount += 1;
    currentTokens += tok;
    if ((tool.calls7d || 0) === 0) {
      zeroCallTools.push(tool.originalName);
    } else {
      keptCount += 1;
      afterTokens += tok;
    }
  }

  const ageSatisfied =
    params.catalogFetchedAt != null && nowSec - params.catalogFetchedAt >= COLD_START_MIN_AGE_SEC;
  const callsSatisfied = totalCalls7d >= COLD_START_MIN_CALLS;
  const eligible = totalCalls7d > 0 && zeroCallTools.length > 0 && (ageSatisfied || callsSatisfied);
  const hasUnusedPendingGate = zeroCallTools.length > 0 && !eligible;

  return {
    eligible,
    hasUnusedPendingGate,
    enabledCount,
    keptCount,
    zeroCallTools,
    currentTokens,
    afterTokens,
    savedTokens: Math.max(0, currentTokens - afterTokens),
    totalCalls7d,
  };
}

/** 统计工具在各筛选分段的命中数 */
export function countToolFilterBuckets(
  tools: readonly GovernableToolLike[],
  enabledMap?: Readonly<Record<string, boolean>>,
): ToolFilterCounts {
  const counts: ToolFilterCounts = { all: tools.length, heavy: 0, unused: 0 };
  for (const tool of tools) {
    if (tool.estimatedTokens >= HEAVY_TOOL_TOKEN_THRESHOLD) counts.heavy += 1;
    if (isToolEffectivelyEnabled(tool, enabledMap) && (tool.calls7d || 0) === 0) counts.unused += 1;
  }
  return counts;
}

/** 按关键词、状态分段与排序规则筛选工具列表 */
export function filterAndSortUpstreamTools<T extends GovernableToolLike>(
  tools: readonly T[],
  options: {
    query: string;
    filter: ToolFilterMode;
    sort: ToolSortMode;
    enabledMap?: Readonly<Record<string, boolean>>;
  },
): T[] {
  const q = options.query.trim().toLowerCase();
  const filtered = tools.filter((tool) => {
    if (options.filter === 'heavy' && tool.estimatedTokens < HEAVY_TOOL_TOKEN_THRESHOLD) {
      return false;
    }
    if (
      options.filter === 'unused' &&
      (!isToolEffectivelyEnabled(tool, options.enabledMap) || (tool.calls7d || 0) !== 0)
    ) {
      return false;
    }
    if (!q) return true;
    const desc = (tool.effectiveDescription ?? tool.description ?? '').toLowerCase();
    return (
      tool.originalName.toLowerCase().includes(q) ||
      (tool.exposedName?.toLowerCase().includes(q) ?? false) ||
      (tool.effectiveName?.toLowerCase().includes(q) ?? false) ||
      desc.includes(q)
    );
  });

  if (options.sort === 'tokens_desc') {
    return [...filtered].sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  }
  if (options.sort === 'calls_desc') {
    return [...filtered].sort((a, b) => b.calls7d - a.calls7d);
  }
  return filtered;
}
