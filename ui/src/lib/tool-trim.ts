/** High-cost tool threshold (>= 1k token units) */
export const HEAVY_TOOL_TOKEN_THRESHOLD = 1000;

/** Minimum cold-start observation window (24h) before bulk-disabling zero-call tools */
export const COLD_START_MIN_AGE_SEC = 24 * 3600;

/** First-day high-activity exemption threshold (7-day cumulative calls) for bulk-disabling zero-call tools */
export const COLD_START_MIN_CALLS = 10;

/** Segmented filter dimensions for tool lists */
export type ToolFilterMode = 'all' | 'heavy' | 'unused';

/** Sort modes for tool lists */
export type ToolSortMode = 'default' | 'tokens_desc' | 'calls_desc';

/** Minimal tool shape participating in trimming governance and filtering */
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

/** Per-bucket counts for tool filter segments */
export interface ToolFilterCounts {
  all: number;
  heavy: number;
  unused: number;
}

/** Cold-start evaluation result for bulk-disabling zero-call tools */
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

/** Extract the first sentence of a description locally with zero dependencies */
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

  // Prefer CJK sentence-ending punctuation first
  const zhMatch = singleLine.match(/^(.+?[。！？])/);
  // Match English sentence-ending punctuation while avoiding decimals and common abbreviations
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

/** Determine whether a single tool is enabled in the active scope */
export function isToolEffectivelyEnabled(
  tool: GovernableToolLike,
  enabledMap?: Readonly<Record<string, boolean>>,
): boolean {
  const allowed = enabledMap ? Boolean(enabledMap[tool.originalName]) : tool.allowed;
  return allowed && !tool.projectDisabled;
}

/** Evaluate bulk-disable eligibility and estimated token savings under cold-start protection */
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

/** Count tools matching each filter segment */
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

/** Filter and sort tools by keyword, status segment, and sort order */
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

/** Match tool name `*` wildcard patterns aligned with `naming::wildcard_match` */
function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(text);
}

/** Build backend `tools.allow` and `tools.deny` filter rules from tool enablement map */
export function buildToolFilterRules(
  allToolNames: string[],
  checkedMap: Record<string, boolean>,
  existingDeny: string[] = [],
): { allow: string[]; deny: string[] } {
  const allowedList = allToolNames.filter((toolName) => Boolean(checkedMap[toolName]));
  if (allToolNames.length === 0) {
    return { allow: [], deny: existingDeny };
  }
  if (allowedList.length === 0) {
    return { allow: [], deny: ['*'] };
  }
  if (allowedList.length === allToolNames.length) {
    return { allow: [], deny: [] };
  }
  const filteredDeny = existingDeny.filter(
    (pat) => !allowedList.some((toolName) => wildcardMatch(pat, toolName)),
  );
  return { allow: allowedList, deny: filteredDeny };
}

/** Compare two tool enablement maps across the given tool list */
export function areToolMapsEqual(
  allToolNames: string[],
  a: Record<string, boolean>,
  b: Record<string, boolean>,
): boolean {
  for (const name of allToolNames) {
    if (Boolean(a[name]) !== Boolean(b[name])) return false;
  }
  return true;
}

/** Build an enablement map keyed by original tool name */
export function buildCheckedMapFromDetail(detail: {
  tools?: ReadonlyArray<{ originalName: string; allowed: boolean }>;
}): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const t of detail.tools || []) {
    map[t.originalName] = t.allowed;
  }
  return map;
}
