import type { ClientIconId } from '@/components/client-icon';

/** Installation health status for a single skill or repo group on a target client. */
export type SkillClientInstallStatus =
  | 'installed'
  | 'via_shared'
  | 'stale'
  | 'broken'
  | 'partial'
  | 'not_installed';

/** Underlying delivery mode when a skill is active on a client. */
export type SkillInstallDelivery = 'symlink' | 'copy' | 'shared_dir';

/** Target client descriptor consumed by `AgentIconStrip`. */
export interface SkillAgentStripTarget {
  /** Stable identifier for the client target. */
  id: string;
  /** Client kind hint passed to `resolveClientIconId`. */
  clientKind?: string | null;
  /** Human-readable client display name. */
  name: string;
  /** Optional explicit icon identifier overriding `resolveClientIconId`. */
  iconId?: ClientIconId | null;
  /** Current installation status for this skill on this client. */
  status: SkillClientInstallStatus;
  /** Optional partial ratio summary for repo group strips (e.g. "2/4"). */
  partialCountText?: string;
  /** Underlying delivery mechanism when installed or linked. */
  delivery?: SkillInstallDelivery | null;
  /** Concrete destination path shown in the overflow popover or inspection views. */
  targetPath?: string | null;
  /** Whether toggling this client is currently disabled. */
  disabled?: boolean;
  /** Whether this client is detected locally on disk. */
  detected?: boolean;
  /** Whether this client is a user-defined custom target. */
  isCustom?: boolean;
  /** Whether this client has an explicit custom path override configured. */
  hasPathOverride?: boolean;
  /** Whether this client's global skill directory matches the shared universal directory. */
  sharesUniversalDir?: boolean;
}

/** Registered project descriptor consumed by the quick project popover in `AgentIconStrip`. */
export interface SkillStripProjectTarget {
  id: string;
  name: string;
  color?: string | null;
  status: 'installed' | 'partial' | 'stale' | 'broken' | 'not_installed';
  partialCountText?: string;
  disabled?: boolean;
}

/** Compact project tag rendered with a 5px route color dot in collapsed strip footers and headers. */
export interface SkillStripProjectTag {
  id: string;
  name: string;
  color?: string | null;
}

/** Node descriptor for files and directories inside `SkillFileWorkbench`. */
export interface SkillFileEntry {
  /** Normalized POSIX-style relative path from the skill root. */
  path: string;
  /** Basename of the file or directory. */
  name: string;
  /** True when the entry is a directory node. */
  isDir?: boolean;
  /** Optional file size in bytes. */
  sizeBytes?: number;
  /** True when the file contains binary bytes and cannot be previewed or edited inline. */
  isBinary?: boolean;
  /** True when the file exceeds the 1 MiB inline read/edit guard. */
  isTooLarge?: boolean;
  /** Optional UTF-8 text content when supplied upfront for read-only previews. */
  content?: string;
  /** Optional nested children if callers pass a hierarchical tree directly. */
  children?: SkillFileEntry[];
}

/** Precomputed unified diff line input for `SkillDiffViewer`. */
export interface SkillDiffLineInput {
  kind: 'ctx' | 'add' | 'del';
  oldLine?: number | null;
  newLine?: number | null;
  text: string;
}

/** Local database tag descriptor consumed by `SkillTagPickerModal`. */
export interface SkillTagItem {
  id: string;
  name: string;
  skillCount?: number;
}

export const AGENT_STRIP_MIN_VISIBLE = 4;
export const AGENT_STRIP_COMPACT_MIN_VISIBLE = 1;
export const AGENT_STRIP_MAX_VISIBLE = 10;
export const AGENT_STRIP_ICON_SIZE_PX = 24;
export const AGENT_STRIP_COMPACT_ICON_SIZE_PX = 22;
export const AGENT_STRIP_GAP_PX = 4;
export const AGENT_STRIP_ALL_BUTTON_DEFAULT_PX = 44;
export const AGENT_STRIP_SHARED_SLOT_WIDTH_PX = 37;
export const AGENT_STRIP_COMPACT_SHARED_SLOT_WIDTH_PX = 33;
export const AGENT_STRIP_OVERFLOW_BADGE_DEFAULT_PX = 34;
export const AGENT_STRIP_PROJECT_DIVIDER_OVERHEAD_PX = 10;
export const AGENT_STRIP_PROJECT_SLOT_WIDTH_PX = 82;
export const AGENT_STRIP_SAFETY_MARGIN_PX = 10;

export interface ComputeAgentStripCapacityOptions {
  /** Measured container width in pixels. */
  containerWidthPx: number;
  /** Total number of available targets. */
  totalTargets: number;
  /** Width of the leading "All" button in pixels, or `0` when omitted. */
  allButtonWidthPx?: number;
  /** Additional leading fixed width in pixels (e.g. Universal Dir slot + hairline). */
  leadingExtraWidthPx?: number;
  /** Additional trailing fixed width in pixels (e.g. divider + quick Projects trigger). */
  trailingExtraWidthPx?: number;
  /** Width of a single icon button in pixels. */
  iconWidthPx?: number;
  /** Gap between adjacent strip controls in pixels. */
  gapPx?: number;
  /** Width reserved for the trailing `+N` overflow badge in pixels. */
  overflowBadgeWidthPx?: number;
  /** Extra horizontal safety margin deducted from available width in pixels. */
  safetyMarginPx?: number;
  /** Lower clamp bound when enough targets exist. Defaults to `4`. */
  minVisible?: number;
  /** Upper clamp bound regardless of extra width. Defaults to `10`. */
  maxVisible?: number;
}

export type ComputeAgentStripIdealWidthOptions = Omit<
  ComputeAgentStripCapacityOptions,
  'containerWidthPx' | 'minVisible'
>;

/** Computes the unshrunk strip width needed for up to `maxVisible` icons without wrapping. */
export function computeAgentStripIdealWidthPx({
  totalTargets,
  allButtonWidthPx = AGENT_STRIP_ALL_BUTTON_DEFAULT_PX,
  leadingExtraWidthPx = 0,
  trailingExtraWidthPx = 0,
  iconWidthPx = AGENT_STRIP_ICON_SIZE_PX,
  gapPx = AGENT_STRIP_GAP_PX,
  overflowBadgeWidthPx = AGENT_STRIP_OVERFLOW_BADGE_DEFAULT_PX,
  maxVisible = AGENT_STRIP_MAX_VISIBLE,
}: ComputeAgentStripIdealWidthOptions): number {
  const safeGap = Math.max(0, gapPx);
  const leadingExtra = Math.max(0, leadingExtraWidthPx);
  const trailingExtra = Math.max(0, trailingExtraWidthPx);
  if (totalTargets <= 0) {
    return leadingExtra > 0 || trailingExtra > 0
      ? (allButtonWidthPx > 0 ? allButtonWidthPx + safeGap : 0) + leadingExtra + trailingExtra
      : 0;
  }
  const cap = Math.max(1, Math.min(totalTargets, maxVisible));
  const leadingWidth = (allButtonWidthPx > 0 ? allButtonWidthPx + safeGap : 0) + leadingExtra;
  const iconsWidth = cap * Math.max(12, iconWidthPx) + Math.max(0, cap - 1) * safeGap;
  const overflowReserve = totalTargets > cap ? safeGap + Math.max(20, overflowBadgeWidthPx) : 0;
  return leadingWidth + iconsWidth + overflowReserve + trailingExtra;
}

/** Computes how many client icons fit in one row, clamped to `[minVisible, maxVisible]`. */
export function computeAgentStripVisibleCount({
  containerWidthPx,
  totalTargets,
  allButtonWidthPx = AGENT_STRIP_ALL_BUTTON_DEFAULT_PX,
  leadingExtraWidthPx = 0,
  trailingExtraWidthPx = 0,
  iconWidthPx = AGENT_STRIP_ICON_SIZE_PX,
  gapPx = AGENT_STRIP_GAP_PX,
  overflowBadgeWidthPx = AGENT_STRIP_OVERFLOW_BADGE_DEFAULT_PX,
  safetyMarginPx = 0,
  minVisible = AGENT_STRIP_MIN_VISIBLE,
  maxVisible = AGENT_STRIP_MAX_VISIBLE,
}: ComputeAgentStripCapacityOptions): number {
  if (totalTargets <= 0) {
    return 0;
  }

  const effectiveMax = Math.max(1, Math.min(totalTargets, maxVisible));
  const effectiveMin = Math.min(effectiveMax, Math.max(1, minVisible));

  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return effectiveMin;
  }

  const leadingWidth =
    (allButtonWidthPx > 0 ? allButtonWidthPx + gapPx : 0) + Math.max(0, leadingExtraWidthPx);
  const trailingWidth = Math.max(0, trailingExtraWidthPx);
  const safeIconWidth = Math.max(12, iconWidthPx);
  const safeGap = Math.max(0, gapPx);
  const safeOverflowWidth = Math.max(20, overflowBadgeWidthPx);
  const effectiveBudgetPx = Math.max(0, containerWidthPx - Math.max(0, safetyMarginPx));

  let bestCount = effectiveMin;
  for (let count = effectiveMin; count <= effectiveMax; count += 1) {
    const hasOverflow = count < totalTargets;
    const iconsWidth = count * safeIconWidth + Math.max(0, count - 1) * safeGap;
    const overflowReserve = hasOverflow ? safeGap + safeOverflowWidth : 0;
    const totalNeeded = leadingWidth + iconsWidth + overflowReserve + trailingWidth;

    if (totalNeeded <= effectiveBudgetPx) {
      bestCount = count;
    } else {
      break;
    }
  }

  return bestCount;
}
