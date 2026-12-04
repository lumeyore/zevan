import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import {
  ArrowCounterClockwise,
  CaretDown,
  CaretRight,
  Check,
  ClockCounterClockwise,
  Code,
  Copy,
  DotsThree,
  Eye,
  EyeSlash,
  PlugsConnected,
  Plus,
  Trash,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ClientAvatar,
  ClientIcon,
  type ClientIconId,
  findPresetClient,
  PRESET_CLIENT_OPTIONS,
} from '@/components/client-icon';
import { ClientSnapshotsDialog } from '@/components/client-snapshots-dialog';
import { CodeSnippet } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { CopyButton } from '@/components/motion/copy-button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  apiRequest,
  applyClientSetup,
  type ClientConfigSnapshot,
  type ClientPathState,
  type ClientSetupStatus,
  type EntryTokenItem,
  fetchClientSnapshots,
  fetchClientsStatus,
  type PreviewClientResult,
  previewClientSetup,
  type TokensResponse,
  type UpdateEntryTokenResponse,
} from '@/lib/api';
import {
  buildClientMcpSnippet,
  formatVisibilityClientLabel,
  getErrorMessage,
  resolveTokenVisibilityId,
} from '@/lib/format';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveProjectTagStyle,
  resolveTokenColorHex,
} from '@/lib/palette';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { maskSensitiveLine } from '@/lib/snapshot-diff';
import { useTheme } from '@/lib/theme';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

// 常驻路由规则中性片段
const LAZY_ROUTING_RULE_SNIPPET = `## Zevan 自动项目路由规则
- 当当前工作区对应 Zevan 已登记项目，且任务涉及该项目的专属工具或上下文时，先调用 \`zevan__use_project\`（传入目标 \`project\` ID）挂载对应项目；纯常规代码读写或日常问答无需提前挂载。
- 若客户端将 MCP 工具折叠为延迟加载（Lazy），请先搜索并调用 \`zevan__use_project\`，或直接通过 \`zevan__call_tool\` 按需执行目标工具。`;

/** 遮罩令牌明文展示前七后四 */
function maskToken(token: string): string {
  if (token.length <= 12) return '••••••••••••';
  return `${token.slice(0, 7)}••••••••••••${token.slice(-4)}`;
}

/** 渲染内联轻量化复制图标按钮 */
function InlineCopyIconButton({
  value,
  tip,
  toastText,
}: {
  value: string;
  tip: string;
  toastText: string;
}) {
  const { copied, copy } = useCopyFeedback();

  return (
    <Tooltip content={copied ? '已复制' : tip} side="top" sideOffset={5}>
      <button
        type="button"
        aria-label={tip}
        onClick={() => void copy(value, toastText)}
        className={cn(
          'grid size-6 shrink-0 place-items-center rounded-[6px] transition-colors cursor-pointer',
          copied
            ? 'text-emerald-600 dark:text-emerald-400'
            : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
        )}
      >
        {copied ? <Check weight="bold" className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
    </Tooltip>
  );
}

/** 渲染客户端全局规则折叠片段 */
function LazyRoutingRuleSection({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className="overflow-hidden rounded-[10px] border border-border bg-card-subtle/65">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover/65 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CaretRight
            weight="bold"
            className={cn(
              'size-3.5 shrink-0 text-ink-3 transition-transform',
              reduce ? 'duration-0' : 'duration-150',
              open && 'rotate-90 text-foreground',
            )}
          />
          <span className="truncate text-[0.78125rem] font-semibold text-foreground">
            客户端全局规则片段
          </span>
          <InfoTooltip
            ariaLabel="客户端全局规则片段说明"
            side="top"
            stopPropagation
            content="可选增强配置。部分客户端默认折叠 MCP 工具，AI 可能不会主动切换项目；将下方片段贴入 AGENTS.md、CLAUDE.md 或全局规则即可让 AI 按目录自动切换。"
          />
        </div>
        <CopyButton
          value={LAZY_ROUTING_RULE_SNIPPET}
          showLabel
          labels={{ copy: '复制规则', copied: '已复制' }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onCopy={() => appToast.success('已复制客户端全局规则片段')}
          className="h-6 shrink-0 rounded-[6px] border-border bg-card px-2 text-[0.6875rem]"
        />
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduce ? { duration: 0 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden border-t border-border"
          >
            <div className="space-y-2.5 px-3.5 py-3">
              <p className="text-[0.71875rem] leading-relaxed text-ink-2">
                可粘贴到{' '}
                <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
                  AGENTS.md
                </code>{' '}
                /{' '}
                <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
                  CLAUDE.md
                </code>{' '}
                或全局指令中，让客户端按工作区自动切换对应项目工具。
              </p>
              <CodeSnippet
                title="AGENTS.md / CLAUDE.md"
                language="markdown"
                code={LAZY_ROUTING_RULE_SNIPPET}
                copyNotice="已复制客户端全局规则片段"
                maxHeightClassName="max-h-48"
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/** 渲染可点击换色的彩色标识徽章 */
function InlineColorBadgePicker({
  entry,
  isDefault,
  isDark,
  dotHex,
  disabled,
  open,
  onOpenChange,
  onSelectColor,
}: {
  entry: EntryTokenItem;
  isDefault: boolean;
  isDark: boolean;
  dotHex: string;
  disabled: boolean;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onSelectColor: (hex: string) => void;
}) {
  const reduce = useReducedMotion();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    if (!triggerRef.current || !panelRef.current) return;
    const referenceEl = triggerRef.current;
    const floatingEl = panelRef.current;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => setCoords({ x, y }));
    };
    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (panelRef.current?.querySelector('.zv-color-popover')) return;
        ev.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const tone = isDefault ? null : resolveProjectTagStyle(entry.color || dotHex, isDark);

  return (
    <>
      <Tooltip content="点击切换路由色标" side="top" sideOffset={5}>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-expanded={open}
          aria-label={`切换 ${entry.name} 路由色标`}
          onClick={() => onOpenChange(!open)}
          style={
            tone
              ? {
                  backgroundColor: tone.backgroundColor,
                  borderColor: tone.borderColor,
                  color: tone.color,
                }
              : undefined
          }
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-[6px] border px-1.5 py-[1px] text-[0.6875rem] font-medium transition-colors cursor-pointer select-none disabled:opacity-50',
            isDefault
              ? 'border-border bg-secondary text-ink-2 hover:border-border-strong hover:text-foreground'
              : 'hover:brightness-95 dark:hover:brightness-110',
          )}
        >
          <span
            aria-hidden="true"
            className="size-[6px] shrink-0 rounded-full"
            style={{ backgroundColor: tone ? tone.hex : dotHex }}
          />
          <span>{isDefault ? '默认' : '标识'}</span>
          <CaretDown
            weight="bold"
            className={cn(
              'size-2.5 shrink-0 opacity-75 transition-transform',
              reduce ? 'duration-0' : 'duration-150',
              open && 'rotate-180 opacity-100',
            )}
          />
        </button>
      </Tooltip>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            style={{
              position: 'fixed',
              left: coords ? `${coords.x}px` : 0,
              top: coords ? `${coords.y}px` : 0,
              visibility: coords ? 'visible' : 'hidden',
            }}
            className="z-50 w-auto max-w-[calc(100vw-24px)] rounded-[10px] border border-border-strong bg-popover px-3 py-2.5 text-popover-foreground shadow-[0_12px_30px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.58)]"
          >
            <RouteColorPicker
              surface="popover"
              value={entry.color || dotHex}
              onChange={onSelectColor}
            />
          </div>,
          document.body,
        )}
    </>
  );
}

/** 渲染列表行右侧更多操作菜单 */
function TokenRowMoreMenu({
  open,
  canDelete,
  onOpenChange,
  onViewSnippet,
  onOpenSnapshots,
  onRotate,
  onDelete,
}: {
  open: boolean;
  canDelete: boolean;
  onOpenChange: (next: boolean) => void;
  onViewSnippet: () => void;
  onOpenSnapshots: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    if (!triggerRef.current || !menuRef.current) return;
    const referenceEl = triggerRef.current;
    const floatingEl = menuRef.current;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-end',
        middleware: [offset(5), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => setCoords({ x, y }));
    };
    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="icon"
        aria-label="更多操作"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="size-7 rounded-[7px]"
      >
        <DotsThree weight="bold" className="size-4" />
      </Button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{
              position: 'fixed',
              left: coords ? `${coords.x}px` : 0,
              top: coords ? `${coords.y}px` : 0,
              visibility: coords ? 'visible' : 'hidden',
            }}
            className="z-50 w-44 rounded-[9px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_12px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.62)]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenChange(false);
                onViewSnippet();
              }}
              className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover cursor-pointer"
            >
              <Code className="size-3.5 text-ink-2" />
              <span>查看配置片段</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenChange(false);
                onOpenSnapshots();
              }}
              className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover cursor-pointer"
            >
              <ClockCounterClockwise className="size-3.5 text-ink-2" />
              <span>配置快照与回退</span>
            </button>
            <div className="my-1 h-px bg-border" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onOpenChange(false);
                onRotate();
              }}
              className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover cursor-pointer"
            >
              <ArrowCounterClockwise className="size-3.5 text-ink-2" />
              <span>刷新令牌</span>
            </button>
            {canDelete && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onOpenChange(false);
                  onDelete();
                }}
                className="flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-destructive transition-colors hover:bg-destructive/10 cursor-pointer"
              >
                <Trash className="size-3.5" />
                <span>删除令牌</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

export const CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS = 600;

// 写入成功按钮浅绿主题样式
export const CLIENT_APPLY_SUCCESS_BUTTON_CLASS =
  'border border-emerald-200 bg-emerald-50 text-emerald-700 hover:opacity-100 disabled:opacity-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300';

// 溢出客户端选择面板样式
export const OVERFLOW_CLIENT_PANEL_CLASS =
  'z-50 w-[372px] max-w-[calc(100vw-2rem)] rounded-[10px] border border-border-strong bg-popover p-2 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_16px_38px_-8px_rgba(0,0,0,0.62)]';

export type ClientApplyPhase = 'idle' | 'writing' | 'done' | 'unchanged';

export interface ClientApplyFlowState {
  applyState: ButtonState;
  applyPhase: ClientApplyPhase;
  lastResultUnchanged: boolean;
}

export interface ClientApplyResultLike {
  unchanged?: boolean;
}

export const INITIAL_CLIENT_APPLY_FLOW_STATE: ClientApplyFlowState = {
  applyState: 'idle',
  applyPhase: 'idle',
  lastResultUnchanged: false,
};

export const UNCHANGED_CLIENT_APPLY_FLOW_STATE: ClientApplyFlowState = {
  applyState: 'idle',
  applyPhase: 'unchanged',
  lastResultUnchanged: true,
};

/** 根据预检结果构造一键接入弹窗初始状态 */
export function createInitialClientApplyFlowState(upToDate: boolean): ClientApplyFlowState {
  return upToDate
    ? { ...UNCHANGED_CLIENT_APPLY_FLOW_STATE }
    : { ...INITIAL_CLIENT_APPLY_FLOW_STATE };
}

/** 比较两组服务名称去重集合是否一致 */
function hasSameStringSet(a: string[], b: string[]): boolean {
  const setA = new Set(a.map((item) => item.trim()).filter(Boolean));
  const setB = new Set(b.map((item) => item.trim()).filter(Boolean));
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/** 根据可归档服务列表构造默认全选映射 */
function buildCheckedArchiveMap(keys: string[]): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const key of keys) {
    next[key] = true;
  }
  return next;
}

/** 按路径执行只读预检并在旧服务集合变化时对齐复检 */
async function previewPathWithAlignedArchives(options: {
  clientId: string;
  tokenId: string;
  targetPath: string;
  cachedArchives: string[];
  previewFn: typeof previewClientSetup;
}): Promise<PreviewClientResult> {
  const { clientId, tokenId, targetPath, cachedArchives, previewFn } = options;
  const first = await previewFn(clientId, {
    tokenId,
    targetPath: targetPath || undefined,
    archiveUpstreams: cachedArchives,
  });
  if (hasSameStringSet(cachedArchives, first.reusableOldMcps)) {
    return first;
  }
  return previewFn(clientId, {
    tokenId,
    targetPath: first.targetPath || targetPath || undefined,
    archiveUpstreams: first.reusableOldMcps,
  });
}

export interface PreparedClientApplyOpenState {
  // 初始目标配置文件路径
  initialPath: string;
  // 初始默认勾选归档映射
  initialCheckedArchive: Record<string, boolean>;
  // 实时只读预检结果
  initialPreview: PreviewClientResult | null;
  // 首帧确定弹窗状态
  initialFlowState: ClientApplyFlowState;
}

/** 打开一键接入弹窗前执行只读预检并生成首帧确定态 */
export async function prepareClientApplyDialogState(options: {
  clientId: string;
  token: Pick<EntryTokenItem, 'id' | 'name'>;
  status: ClientSetupStatus;
  previewFn?: typeof previewClientSetup;
  onError?: (error: unknown) => void;
}): Promise<PreparedClientApplyOpenState> {
  const { clientId, token, status, previewFn = previewClientSetup, onError } = options;
  const fallbackPath = status.defaultPath || status.candidatePaths[0] || '';
  const fallbackState =
    status.pathStates.find((item) => item.path === fallbackPath) ?? status.pathStates[0] ?? null;
  const cachedArchives = fallbackState?.reusableOldMcps ?? [];
  const tokenId = token.id || token.name;

  try {
    const preview = await previewPathWithAlignedArchives({
      clientId,
      tokenId,
      targetPath: fallbackPath,
      cachedArchives,
      previewFn,
    });
    const resolvedPath = preview.targetPath || fallbackPath;
    return {
      initialPath: resolvedPath,
      initialCheckedArchive: buildCheckedArchiveMap(preview.reusableOldMcps),
      initialPreview: preview,
      initialFlowState: createInitialClientApplyFlowState(preview.upToDate),
    };
  } catch (err: unknown) {
    onError?.(err);
    return {
      initialPath: fallbackPath,
      initialCheckedArchive: buildCheckedArchiveMap(cachedArchives),
      initialPreview: null,
      initialFlowState: { ...INITIAL_CLIENT_APPLY_FLOW_STATE },
    };
  }
}

export interface ClientApplyRecheckController {
  recheck: <T>(
    run: () => Promise<T>,
    onResult: (result: T) => void,
    onError?: (error: unknown) => void,
  ) => Promise<boolean>;
  cancel: () => void;
  dispose: () => void;
}

/** 创建带序号防竞态的动态重检控制器 */
export function createClientApplyRecheckController(): ClientApplyRecheckController {
  let seq = 0;
  let disposed = false;

  const cancel = () => {
    seq += 1;
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
  };

  const recheck = async <T,>(
    run: () => Promise<T>,
    onResult: (result: T) => void,
    onError?: (error: unknown) => void,
  ): Promise<boolean> => {
    if (disposed) return false;
    const currentSeq = ++seq;
    try {
      const result = await run();
      if (disposed || currentSeq !== seq) return false;
      onResult(result);
      return true;
    } catch (err: unknown) {
      if (disposed || currentSeq !== seq) return false;
      onError?.(err);
      return false;
    }
  };

  return { recheck, cancel, dispose };
}

/** 判断一键接入结果是否无需写入 */
export function isClientApplyResultUnchanged(result: ClientApplyResultLike): boolean {
  return result.unchanged === true;
}

/** 判断一键接入主按钮是否应禁用 */
export function isClientApplySubmitDisabled(
  state: ButtonState,
  phase: ClientApplyPhase = 'idle',
): boolean {
  return state === 'loading' || state === 'success' || phase === 'unchanged';
}

export interface ClientApplySubmitCallbacks<TResult extends ClientApplyResultLike> {
  execute: () => Promise<TResult>;
  onSuccess: (result: TResult) => void;
  onError: (error: unknown) => void;
  onAutoClose: () => void;
}

export interface ClientApplyFlowController {
  getState: () => ClientApplyFlowState;
  submit: <TResult extends ClientApplyResultLike>(
    callbacks: ClientApplySubmitCallbacks<TResult>,
  ) => Promise<void>;
  syncUpToDate: (upToDate: boolean) => void;
  cancel: () => void;
  dispose: () => void;
}

/** 创建一键接入提交状态与延迟关闭控制器 */
export function createClientApplyFlowController(
  onStateChange: (next: ClientApplyFlowState) => void,
  closeDelayMs: number = CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
  initialState: ClientApplyFlowState = INITIAL_CLIENT_APPLY_FLOW_STATE,
): ClientApplyFlowController {
  let state: ClientApplyFlowState = { ...initialState };
  let seq = 0;
  let disposed = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCloseTimer = () => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  };

  const setState = (next: ClientApplyFlowState) => {
    state = next;
    if (!disposed) {
      onStateChange(next);
    }
  };

  const syncUpToDate = (upToDate: boolean) => {
    if (disposed || state.applyPhase === 'writing' || state.applyPhase === 'done') return;
    const next = createInitialClientApplyFlowState(upToDate);
    if (
      state.applyState === next.applyState &&
      state.applyPhase === next.applyPhase &&
      state.lastResultUnchanged === next.lastResultUnchanged
    ) {
      return;
    }
    setState(next);
  };

  const cancel = () => {
    seq += 1;
    clearCloseTimer();
    setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
    clearCloseTimer();
  };

  const submit = async <TResult extends ClientApplyResultLike>({
    execute,
    onSuccess,
    onError,
    onAutoClose,
  }: ClientApplySubmitCallbacks<TResult>) => {
    if (disposed || isClientApplySubmitDisabled(state.applyState, state.applyPhase)) return;
    const currentSeq = ++seq;
    clearCloseTimer();
    setState({
      applyState: 'loading',
      applyPhase: 'writing',
      lastResultUnchanged: false,
    });
    try {
      const result = await execute();
      if (disposed || currentSeq !== seq) return;
      if (isClientApplyResultUnchanged(result)) {
        setState({ ...UNCHANGED_CLIENT_APPLY_FLOW_STATE });
        onSuccess(result);
        return;
      }
      setState({
        applyState: 'success',
        applyPhase: 'done',
        lastResultUnchanged: false,
      });
      onSuccess(result);
      // 核对会话序号是否仍在当前写入周期
      if (disposed || currentSeq !== seq) return;
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        if (disposed || currentSeq !== seq) return;
        setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
        onAutoClose();
      }, closeDelayMs);
    } catch (err: unknown) {
      if (disposed || currentSeq !== seq) return;
      setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
      onError(err);
    }
  };

  return {
    getState: () => state,
    submit,
    syncUpToDate,
    cancel,
    dispose,
  };
}

/** 一键接入客户端配置弹窗 */
function ClientApplyDialog({
  open,
  onOpenChange,
  token,
  clientId,
  status,
  initialPath,
  initialCheckedArchive,
  initialPreview,
  mcpUrl,
  isDark,
  onApplied,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: EntryTokenItem;
  clientId: string;
  status: ClientSetupStatus;
  initialPath: string;
  initialCheckedArchive: Record<string, boolean>;
  initialPreview: PreviewClientResult | null;
  mcpUrl: string;
  isDark: boolean;
  onApplied: () => void;
}) {
  const initialFlowState = createInitialClientApplyFlowState(initialPreview?.upToDate === true);
  const [selectedPath, setSelectedPath] = useState(initialPath);
  const [checkedArchive, setCheckedArchive] =
    useState<Record<string, boolean>>(initialCheckedArchive);
  const [livePathState, setLivePathState] = useState<ClientPathState | null>(() =>
    initialPreview
      ? {
          path: initialPreview.targetPath || initialPath,
          fileExists: initialPreview.fileExists,
          zevanConfigured: initialPreview.zevanConfigured,
          reusableOldMcps: initialPreview.reusableOldMcps,
        }
      : null,
  );
  const [diffOpen, setDiffOpen] = useState(false);
  const [flowState, setFlowState] = useState<ClientApplyFlowState>(initialFlowState);

  const initialFlowStateRef = useRef(initialFlowState);
  const controllerRef = useRef<ClientApplyFlowController | null>(null);
  const recheckControllerRef = useRef<ClientApplyRecheckController | null>(null);

  const { applyState, applyPhase, lastResultUnchanged } = flowState;
  const controlsLocked = applyPhase === 'writing' || applyPhase === 'done';

  useEffect(() => {
    const controller = createClientApplyFlowController(
      setFlowState,
      CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
      initialFlowStateRef.current,
    );
    const recheckController = createClientApplyRecheckController();
    controllerRef.current = controller;
    recheckControllerRef.current = recheckController;
    return () => {
      recheckController.dispose();
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      if (recheckControllerRef.current === recheckController) {
        recheckControllerRef.current = null;
      }
    };
  }, []);

  const activePathState = useMemo(() => {
    if (livePathState && (!selectedPath || livePathState.path === selectedPath)) {
      return livePathState;
    }
    if (selectedPath) {
      const hit = status.pathStates.find((st) => st.path === selectedPath);
      if (hit) return hit;
    }
    return (
      status.pathStates.find((st) => st.path === status.defaultPath) ?? status.pathStates[0] ?? null
    );
  }, [livePathState, status, selectedPath]);

  const handleSelectPath = (nextPath: string) => {
    if (controlsLocked) return;
    setSelectedPath(nextPath);
    const cachedState = status.pathStates.find((item) => item.path === nextPath) ?? null;
    const cachedArchives = cachedState?.reusableOldMcps ?? [];
    setCheckedArchive(buildCheckedArchiveMap(cachedArchives));
    const recheckController = recheckControllerRef.current;
    if (!recheckController) return;
    void recheckController.recheck(
      () =>
        previewPathWithAlignedArchives({
          clientId,
          tokenId: token.id || token.name,
          targetPath: nextPath,
          cachedArchives,
          previewFn: previewClientSetup,
        }),
      (preview) => {
        setLivePathState({
          path: preview.targetPath || nextPath,
          fileExists: preview.fileExists,
          zevanConfigured: preview.zevanConfigured,
          reusableOldMcps: preview.reusableOldMcps,
        });
        setCheckedArchive(buildCheckedArchiveMap(preview.reusableOldMcps));
        controllerRef.current?.syncUpToDate(preview.upToDate);
      },
      (err) => {
        controllerRef.current?.syncUpToDate(false);
        appToast.error('预检客户端配置失败', getErrorMessage(err));
      },
    );
  };

  const handleDialogOpenChange = (next: boolean) => {
    if (!next) {
      recheckControllerRef.current?.cancel();
      controllerRef.current?.cancel();
    }
    onOpenChange(next);
  };

  const snippet = buildClientMcpSnippet(mcpUrl, token.token, clientId, token.name);
  const reusableList = activePathState?.reusableOldMcps || [];
  const selectedArchives = reusableList.filter((name) => checkedArchive[name]);
  const effectivePath = selectedPath || status.defaultPath || status.candidatePaths[0] || '';
  const diffLines = [
    ...selectedArchives.map((oldKey) => ({
      id: `del-${oldKey}`,
      kind: 'del' as const,
      text: `${oldKey}（已归档移除）`,
    })),
    ...snippet.code
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line, lineNo) => ({
        id: `add-${lineNo + 1}`,
        kind: 'add' as const,
        text: maskSensitiveLine(line),
      })),
  ];

  const handleToggleArchive = (oldKey: string, nextVal: boolean) => {
    if (controlsLocked) return;
    const nextChecked = { ...checkedArchive, [oldKey]: nextVal };
    setCheckedArchive(nextChecked);
    const nextArchives = reusableList.filter((name) => nextChecked[name]);
    const recheckController = recheckControllerRef.current;
    if (!recheckController) return;
    void recheckController.recheck(
      () =>
        previewClientSetup(clientId, {
          tokenId: token.id || token.name,
          targetPath: effectivePath || undefined,
          archiveUpstreams: nextArchives,
        }),
      (preview) => {
        setLivePathState({
          path: preview.targetPath || effectivePath,
          fileExists: preview.fileExists,
          zevanConfigured: preview.zevanConfigured,
          reusableOldMcps: preview.reusableOldMcps,
        });
        controllerRef.current?.syncUpToDate(preview.upToDate);
      },
      (err) => {
        controllerRef.current?.syncUpToDate(false);
        appToast.error('预检客户端配置失败', getErrorMessage(err));
      },
    );
  };

  const handleConfirmApply = async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    recheckControllerRef.current?.cancel();
    await controller.submit({
      execute: () =>
        applyClientSetup(clientId, {
          tokenId: token.id || token.name,
          targetPath: effectivePath || undefined,
          archiveUpstreams: selectedArchives,
        }),
      onSuccess: (res) => {
        if (isClientApplyResultUnchanged(res)) {
          appToast.info(
            `${formatVisibilityClientLabel(clientId)} 配置已是最新`,
            '无需重复写入，未新增备份快照',
          );
        } else {
          appToast.success(
            `已写入 ${formatVisibilityClientLabel(clientId)} 配置`,
            res.archivedUpstreams.length > 0
              ? `已归档 ${res.archivedUpstreams.length} 个旧服务，原配置已备份`
              : '已留存备份快照，可随时回退',
          );
        }
        onApplied();
      },
      onError: (err) => {
        appToast.error('一键接入失败', getErrorMessage(err));
      },
      onAutoClose: () => {
        onOpenChange(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="w-[min(92vw,38rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),38rem)] max-w-[38rem] max-h-[88dvh] overflow-y-auto rounded-[10px] px-6 py-5">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2">
              <ClientAvatar
                name={token.name}
                clientKind={token.clientKind || clientId}
                colorHex={resolveTokenColorHex(token.color, token.name)}
                isDark={isDark}
                size="xs"
              />
              <span>一键接入 · {token.name}</span>
            </DialogTitle>
            {applyPhase !== 'idle' && (
              <span
                className={cn(
                  'inline-flex shrink-0 items-center rounded-[6px] border px-2 py-[2px] text-[0.6875rem] font-medium transition-colors',
                  applyPhase === 'done'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300'
                    : 'border-border bg-secondary text-ink-2',
                )}
              >
                {applyPhase === 'writing'
                  ? '正在备份并写入…'
                  : applyPhase === 'unchanged'
                    ? '已是最新'
                    : '✓ 写入成功'}
              </span>
            )}
          </div>
          <DialogDescription>
            将本机统一{' '}
            <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
              /gateway
            </code>{' '}
            入口局部合并写入客户端全局配置，保留原有其他设置与注释。
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-3.5 py-0.5">
          {/* 目标配置文件路径与探测状态 */}
          <div className="space-y-1.5 rounded-[9px] border border-border bg-card-subtle p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[0.75rem] font-medium text-ink-2">目标配置文件</span>
              <div className="flex items-center gap-1.5">
                {activePathState?.zevanConfigured && (
                  <Badge variant="success" dot>
                    已接入
                  </Badge>
                )}
                <Badge variant="secondary">
                  {activePathState?.fileExists ? '文件已存在' : '将自动新建'}
                </Badge>
              </div>
            </div>

            {status.candidatePaths.length > 1 ? (
              <Select
                value={effectivePath}
                onValueChange={handleSelectPath}
                disabled={controlsLocked}
              >
                <SelectTrigger className="h-8 rounded-[8px] bg-card px-2.5 font-mono text-[0.71875rem]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {status.candidatePaths.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <div
                title={effectivePath}
                className="truncate rounded-[7px] border border-border bg-card px-2.5 py-1.5 font-mono text-[0.71875rem] text-foreground"
              >
                {effectivePath}
              </div>
            )}
          </div>

          {/* 即将写入的配置片段预览 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>即将写入的 zevan 条目</Label>
              <button
                type="button"
                aria-expanded={diffOpen}
                onClick={() => setDiffOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer select-none"
              >
                <span>查看完整 Diff</span>
                <CaretDown
                  weight="bold"
                  className={cn(
                    'size-3 transition-transform duration-150',
                    diffOpen && 'rotate-180',
                  )}
                />
              </button>
            </div>
            <CodeSnippet
              title={snippet.title}
              language={snippet.language}
              code={snippet.code}
              copyNotice={`已复制 ${snippet.title}`}
              maxHeightClassName="max-h-52"
            />
            {diffOpen && (
              <div className="max-h-48 overflow-auto rounded-[8px] border border-border bg-card-subtle font-mono text-[0.71875rem] leading-relaxed">
                {diffLines.map((line) => (
                  <div
                    key={line.id}
                    className={cn(
                      'flex items-start gap-2 px-2.5 py-0.5',
                      line.kind === 'add'
                        ? 'bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : 'bg-destructive/10 text-destructive',
                    )}
                  >
                    <span className="w-3 shrink-0 select-none text-center opacity-75">
                      {line.kind === 'add' ? '+' : '-'}
                    </span>
                    <span className="min-w-0 break-all">{line.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 可归档的重复旧 MCP 列表 */}
          {reusableList.length > 0 && (
            <div className="space-y-2 rounded-[9px] border border-border bg-card-subtle p-3">
              <span className="block text-[0.75rem] font-semibold text-foreground">
                移除重复旧 MCP（原配置已自动备份，可随时回退）
              </span>
              <div className="flex flex-wrap gap-2">
                {reusableList.map((oldKey) => {
                  const isChecked = Boolean(checkedArchive[oldKey]);
                  const checkboxId = `archive-old-mcp-${oldKey}`;
                  return (
                    <label
                      key={oldKey}
                      htmlFor={checkboxId}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[0.71875rem] font-mono transition-colors cursor-pointer select-none',
                        isChecked
                          ? 'border-border-strong bg-card text-foreground'
                          : 'border-border bg-card/50 text-ink-3',
                      )}
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={isChecked}
                        disabled={controlsLocked}
                        onCheckedChange={(val) => handleToggleArchive(oldKey, val === true)}
                        className="rounded-[5px]"
                      />
                      <span>{oldKey}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* 自动备份说明 / 写入完成确认 */}
          {applyPhase === 'done' || applyPhase === 'unchanged' ? (
            <p className="text-[0.71875rem] font-medium leading-relaxed text-emerald-700 dark:text-emerald-300">
              {applyPhase === 'unchanged' || lastResultUnchanged
                ? '✓ 当前客户端配置已是最新，无需重复写入。'
                : '✓ 原配置已自动备份至 ~/.zevan/backups/client-configs/，随时可在「配置快照」中一键回退。'}
            </p>
          ) : (
            <p className="text-[0.71875rem] leading-relaxed text-ink-3">
              写入前自动原样备份至{' '}
              <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-ink-2">
                ~/.zevan/backups/client-configs/
              </code>
              ，随时可在「配置快照」中一键回退。
            </p>
          )}
        </div>

        <DialogFooter className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => handleDialogOpenChange(false)}
          >
            {applyPhase === 'unchanged' ? '关闭' : '取消'}
          </Button>
          <StatefulButton
            size="sm"
            state={applyState}
            disabled={isClientApplySubmitDisabled(applyState, applyPhase)}
            loadingText="写入中"
            successText="写入成功"
            icon={applyPhase === 'unchanged' ? undefined : <PlugsConnected className="size-3.5" />}
            onClick={() => void handleConfirmApply()}
            className={cn(
              'rounded-[8px] px-4',
              applyState === 'success' && CLIENT_APPLY_SUCCESS_BUTTON_CLASS,
              applyPhase === 'unchanged' &&
                'border border-border bg-secondary text-ink-2 hover:opacity-100 disabled:opacity-100',
            )}
          >
            {applyPhase === 'unchanged' ? '已是最新' : '确认写入'}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TokensPage({
  refreshTrigger,
  onSaved,
}: {
  refreshTrigger: number;
  onSaved: () => void;
}) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [data, setData] = useState<TokensResponse | null>(null);
  const [clientStatuses, setClientStatuses] = useState<ClientSetupStatus[]>([]);
  const [snapshots, setSnapshots] = useState<ClientConfigSnapshot[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [createNameError, setCreateNameError] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<ClientIconId | null>(null);
  const [newColor, setNewColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [createState, setCreateState] = useState<ButtonState>('idle');

  // 预设客户端溢出悬浮层状态
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const morePanelRef = useRef<HTMLDivElement | null>(null);
  const moreHoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [moreCoords, setMoreCoords] = useState<{ x: number; y: number } | null>(null);

  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [snippetToken, setSnippetToken] = useState<EntryTokenItem | null>(null);
  const [applyTarget, setApplyTarget] = useState<{
    openNonce: number;
    token: EntryTokenItem;
    clientId: string;
    fallbackStatus: ClientSetupStatus;
    initialPath: string;
    initialCheckedArchive: Record<string, boolean>;
    initialPreview: PreviewClientResult | null;
  } | null>(null);
  const [openingApplyKey, setOpeningApplyKey] = useState<string | null>(null);
  const openApplySeqRef = useRef(0);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [snapshotsFilterClient, setSnapshotsFilterClient] = useState<string | null>(null);

  const [openColorPicker, setOpenColorPicker] = useState<string | null>(null);
  const [openMoreMenu, setOpenMoreMenu] = useState<string | null>(null);
  const [savingColorFor, setSavingColorFor] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    { kind: 'rotate-entry'; name: string } | { kind: 'delete-entry'; name: string } | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const latestDataRef = useRef<TokensResponse | null>(null);
  const creatingTokenRef = useRef(false);
  const createTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const colorWriteSeqRef = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const enqueueTokenWrite = useMemo(() => createSerialWriteQueue(() => latestDataRef.current), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      creatingTokenRef.current = false;
      if (createTimerRef.current) {
        clearTimeout(createTimerRef.current);
        createTimerRef.current = null;
      }
      clearTimeout(moreHoverTimerRef.current);
    };
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const [tokRes, statusRes, snapRes] = await Promise.all([
        apiRequest<TokensResponse>('/tokens'),
        fetchClientsStatus().catch(() => ({ mcpBaseUrl: '', items: [] as ClientSetupStatus[] })),
        fetchClientSnapshots().catch(() => ({ items: [] as ClientConfigSnapshot[] })),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      latestDataRef.current = tokRes;
      setLoadError(null);
      setData(tokRes);
      setClientStatuses(statusRes.items || []);
      setSnapshots(snapRes.items || []);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const msg = getErrorMessage(err);
      setLoadError(msg);
      appToast.error('加载接入凭据失败', msg);
    }
  }, []);

  useEffect(() => {
    void refreshTrigger;
    void loadAll();
  }, [refreshTrigger, loadAll]);

  // 打开快照弹窗时刷新磁盘实时匹配状态
  useEffect(() => {
    if (snapshotsOpen) {
      void loadAll();
    }
  }, [snapshotsOpen, loadAll]);

  useEffect(() => () => clearTimeout(moreHoverTimerRef.current), []);

  const clientStatusMap = useMemo(() => {
    const map = new Map<string, ClientSetupStatus>();
    for (const item of clientStatuses) {
      map.set(item.client.toLowerCase(), item);
    }
    return map;
  }, [clientStatuses]);

  // 计算客户端主行与溢出列表
  const hasOverflowPresets = PRESET_CLIENT_OPTIONS.length > 10;
  const primaryPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(0, 10) : PRESET_CLIENT_OPTIONS),
    [hasOverflowPresets],
  );
  const overflowPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(10) : []),
    [hasOverflowPresets],
  );
  const isSelectedInOverflow = useMemo(
    () => Boolean(selectedPreset && overflowPresets.some((p) => p.id === selectedPreset)),
    [selectedPreset, overflowPresets],
  );

  // 定位 ··· 溢出预设面板
  useLayoutEffect(() => {
    if (!moreOpen || !moreBtnRef.current || !morePanelRef.current) return;
    const referenceEl = moreBtnRef.current;
    const floatingEl = morePanelRef.current;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        placement: 'bottom-end',
        middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => setMoreCoords({ x, y }));
    };
    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [moreOpen]);

  // 点击外部或按 Esc 关闭溢出预设面板
  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (morePanelRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setMoreOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [moreOpen]);

  if (!data) {
    if (loadError) {
      return (
        <div className="mx-auto w-full max-w-[820px] rounded-[10px] border border-border bg-card p-6 text-center space-y-3">
          <p className="text-[0.8125rem] font-medium text-foreground">加载接入凭据失败</p>
          <p className="text-[0.75rem] text-ink-3">{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => void loadAll()}>
            重试
          </Button>
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-[820px] space-y-4">
        <div className="h-56 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
        <div className="h-24 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
      </div>
    );
  }

  const mcpUrl = data.mcpBaseUrl || `http://${data.listen}/gateway`;
  const selectedPresetMeta = selectedPreset ? findPresetClient(selectedPreset) : null;
  const displayInputValue = selectedPresetMeta ? selectedPresetMeta.name : newName;

  // 打开新建令牌弹窗并初始化状态
  const handleOpenCreateModal = () => {
    if (createTimerRef.current) {
      clearTimeout(createTimerRef.current);
      createTimerRef.current = null;
    }
    creatingTokenRef.current = false;
    setSelectedPreset(null);
    setNewName('');
    setCreateNameError(null);
    setMoreOpen(false);
    setCreateState('idle');
    setNewColor(nextAvailableRouteColor(data.entryTokens.map((t) => t.color)));
    setCreateOpen(true);
  };

  // 清除已选预设并恢复手动输入
  const handleClearPreset = () => {
    setSelectedPreset(null);
    setCreateNameError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const openMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    setMoreOpen(true);
  };

  const closeMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    moreHoverTimerRef.current = setTimeout(() => {
      setMoreOpen(false);
    }, 130);
  };

  const handleCreateToken = async () => {
    if (creatingTokenRef.current || createState === 'loading' || createState === 'success') return;
    const cleanName = selectedPresetMeta ? selectedPresetMeta.name : newName.trim();
    if (!cleanName) {
      setCreateNameError('请输入客户端名称或选择预设客户端图标');
      return;
    }
    if (cleanName.toLowerCase() === 'default') {
      setCreateNameError('不能使用保留名称 default');
      return;
    }
    const exists = data.entryTokens.some(
      (t) => t.name.trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (exists) {
      setCreateNameError(`令牌 ${cleanName} 已存在`);
      return;
    }

    if (createTimerRef.current) {
      clearTimeout(createTimerRef.current);
      createTimerRef.current = null;
    }
    creatingTokenRef.current = true;
    setCreateNameError(null);
    setCreateState('loading');
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await apiRequest<{ ok: boolean; revision?: string }>('/tokens/entry', {
          method: 'POST',
          body: JSON.stringify({
            name: cleanName,
            clientKind: selectedPresetMeta ? selectedPresetMeta.id : undefined,
            color: newColor,
            revision: latest.revision,
          }),
        });
        if (res.revision) {
          latestDataRef.current = { ...latest, revision: res.revision };
        }
      });
      if (!mountedRef.current) return;
      appToast.success(`已创建 ${cleanName} 令牌`);
      setRevealed((prev) => ({ ...prev, [cleanName]: true }));
      await loadAll();
      if (!mountedRef.current) return;
      onSaved();
      setCreateState('success');
      createTimerRef.current = setTimeout(() => {
        createTimerRef.current = null;
        creatingTokenRef.current = false;
        if (!mountedRef.current) return;
        setCreateOpen(false);
        setCreateState('idle');
        setSelectedPreset(null);
        setNewName('');
      }, 220);
    } catch (err: unknown) {
      creatingTokenRef.current = false;
      if (!mountedRef.current) return;
      setCreateState('error');
      appToast.error('创建令牌失败', getErrorMessage(err));
      createTimerRef.current = setTimeout(() => {
        createTimerRef.current = null;
        if (mountedRef.current) setCreateState('idle');
      }, 1400);
    }
  };

  const handleUpdateColor = async (entryId: string, colorHex: string) => {
    const colorSeq = ++colorWriteSeqRef.current;
    setSavingColorFor(entryId);
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await apiRequest<UpdateEntryTokenResponse>(
          `/tokens/entry/${encodeURIComponent(entryId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              color: colorHex,
              revision: latest.revision,
            }),
          },
        );
        const resolvedColor = res.item?.color ?? colorHex;
        const nextEntryTokens = latest.entryTokens.map((item) =>
          item.name === entryId ? { ...item, color: resolvedColor } : item,
        );
        const updated: TokensResponse = {
          ...latest,
          revision: res.revision ?? latest.revision,
          entryTokens: nextEntryTokens,
        };
        latestDataRef.current = updated;
        if (mountedRef.current) {
          setData(updated);
        }
      });
      if (!mountedRef.current) return;
      if (colorSeq === colorWriteSeqRef.current) {
        await loadAll();
        if (!mountedRef.current) return;
        onSaved();
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('更新色标失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && colorSeq === colorWriteSeqRef.current) {
        setSavingColorFor(null);
      }
    }
  };

  const handleDeleteToken = async (targetName: string) => {
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await apiRequest<{ ok: boolean; revision?: string }>(
          `/tokens/entry/${encodeURIComponent(targetName)}?revision=${encodeURIComponent(latest.revision)}`,
          { method: 'DELETE' },
        );
        if (res.revision) {
          latestDataRef.current = { ...latest, revision: res.revision };
        }
      });
      if (!mountedRef.current) return;
      appToast.success(`已删除令牌 ${targetName}`);
      await loadAll();
      if (!mountedRef.current) return;
      onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('删除令牌失败', getErrorMessage(err));
      }
    }
  };

  const handleRotateEntry = async (entryName: string) => {
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await apiRequest<{ ok: boolean; token: string; revision?: string }>(
          '/settings/rotate-token',
          {
            method: 'POST',
            body: JSON.stringify({
              target: 'entry',
              entryName,
              revision: latest.revision,
            }),
          },
        );
        if (res.revision) {
          latestDataRef.current = { ...latest, revision: res.revision };
        }
      });
      if (!mountedRef.current) return;
      appToast.success(`令牌 ${entryName} 已刷新`);
      await loadAll();
      if (!mountedRef.current) return;
      onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('刷新令牌失败', getErrorMessage(err));
      }
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'rotate-entry') {
        await handleRotateEntry(confirmAction.name);
      } else if (confirmAction.kind === 'delete-entry') {
        await handleDeleteToken(confirmAction.name);
      }
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeApplyStatus = applyTarget
    ? (clientStatusMap.get(applyTarget.clientId.toLowerCase()) ?? applyTarget.fallbackStatus)
    : null;

  const handleOpenApplyDialog = async (
    entry: EntryTokenItem,
    resolvedClientId: string,
    setupStatus: ClientSetupStatus,
  ) => {
    const rowKey = `${entry.id || entry.name}::${resolvedClientId}`;
    if (openingApplyKey === rowKey) return;
    const reqSeq = ++openApplySeqRef.current;
    setOpeningApplyKey(rowKey);
    try {
      const prepared = await prepareClientApplyDialogState({
        clientId: resolvedClientId,
        token: entry,
        status: setupStatus,
        onError: (err) => {
          if (mountedRef.current && reqSeq === openApplySeqRef.current) {
            appToast.error('预检客户端配置失败', getErrorMessage(err));
          }
        },
      });
      if (!mountedRef.current || reqSeq !== openApplySeqRef.current) return;
      setApplyTarget({
        openNonce: reqSeq,
        token: entry,
        clientId: resolvedClientId,
        fallbackStatus: setupStatus,
        initialPath: prepared.initialPath,
        initialCheckedArchive: prepared.initialCheckedArchive,
        initialPreview: prepared.initialPreview,
      });
    } finally {
      if (mountedRef.current && reqSeq === openApplySeqRef.current) {
        setOpeningApplyKey(null);
      }
    }
  };

  return (
    <div className="mx-auto w-full max-w-[820px] space-y-4">
      {/* 客户端接入令牌列表卡片 */}
      <section className="rounded-[10px] border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.8125rem] font-semibold text-foreground">客户端接入令牌</span>
            <span className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-medium tabular-nums text-ink-2">
              {data.entryTokens.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setSnapshotsFilterClient(null);
                setSnapshotsOpen(true);
              }}
              className="rounded-[7px] px-2.5"
            >
              <ClockCounterClockwise className="size-3.5" />
              <span>配置快照</span>
              {snapshots.length > 0 && (
                <span className="rounded-[5px] bg-secondary px-1 py-[0.5px] text-[0.625rem] tabular-nums text-ink-2">
                  {snapshots.length}
                </span>
              )}
            </Button>
            <Button size="xs" onClick={handleOpenCreateModal} className="rounded-[7px] px-2.5">
              <Plus weight="bold" className="size-3.5" />
              生成令牌
            </Button>
          </div>
        </div>

        <div className="divide-y divide-border">
          {data.entryTokens.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
              <div className="space-y-1">
                <p className="text-[0.8125rem] font-medium text-foreground">
                  尚未创建客户端接入令牌
                </p>
                <p className="text-[0.71875rem] text-ink-3">
                  点击「生成令牌」为常用 AI 客户端创建专属接入密钥
                </p>
              </div>
              <Button
                size="xs"
                onClick={handleOpenCreateModal}
                className="mt-0.5 rounded-[7px] px-2.5"
              >
                <Plus weight="bold" className="size-3.5" />
                生成令牌
              </Button>
            </div>
          ) : (
            data.entryTokens.map((entry) => {
              const isDefault = entry.name.trim().toLowerCase() === 'default';
              const isRevealed = Boolean(revealed[entry.name]);
              const dotHex = resolveTokenColorHex(entry.color, entry.name);
              const pickerOpen = openColorPicker === entry.id;
              const moreMenuOpen = openMoreMenu === entry.id;
              const resolvedClientId = isDefault ? null : resolveTokenVisibilityId(entry);
              const setupStatus = resolvedClientId
                ? (clientStatusMap.get(resolvedClientId.toLowerCase()) ?? null)
                : null;
              const supportsApply = Boolean(resolvedClientId && setupStatus?.supported);

              return (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-card-subtle/60"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <ClientAvatar
                      name={entry.name}
                      clientKind={entry.clientKind || resolvedClientId}
                      colorHex={dotHex}
                      isDark={isDark}
                      size="lg"
                    />

                    <div className="min-w-0 flex-1 space-y-1">
                      {/* 第一行：单行不折行 */}
                      <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
                        <span className="min-w-0 truncate text-[0.8125rem] font-semibold text-foreground">
                          {entry.name}
                        </span>
                        <InlineColorBadgePicker
                          entry={entry}
                          isDefault={isDefault}
                          isDark={isDark}
                          dotHex={dotHex}
                          disabled={savingColorFor === entry.id}
                          open={pickerOpen}
                          onOpenChange={(next) => {
                            setOpenColorPicker(next ? entry.id : null);
                            if (next) setOpenMoreMenu(null);
                          }}
                          onSelectColor={(hex) => void handleUpdateColor(entry.id, hex)}
                        />
                        {supportsApply && setupStatus?.zevanConfigured && (
                          <span className="inline-flex shrink-0 items-center rounded-[6px] border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/14 dark:text-emerald-300 select-none">
                            已接入
                          </span>
                        )}
                      </div>

                      {/* 第二行：令牌明文显隐与内联复制 */}
                      <div className="flex min-w-0 items-center gap-1">
                        <code className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-2">
                          {isRevealed ? entry.token : maskToken(entry.token)}
                        </code>
                        <Tooltip
                          content={isRevealed ? '隐藏 Token' : '显示 Token'}
                          side="top"
                          sideOffset={5}
                        >
                          <button
                            type="button"
                            aria-label={isRevealed ? '隐藏 Token' : '显示 Token'}
                            onClick={() =>
                              setRevealed((prev) => ({ ...prev, [entry.name]: !prev[entry.name] }))
                            }
                            className="grid size-6 shrink-0 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                          >
                            {isRevealed ? (
                              <EyeSlash className="size-3.5" />
                            ) : (
                              <Eye className="size-3.5" />
                            )}
                          </button>
                        </Tooltip>
                        <InlineCopyIconButton
                          value={`Bearer ${entry.token}`}
                          tip="复制 Bearer Token"
                          toastText={`已复制 ${entry.name} Bearer Token`}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 右侧极简操作区：主按钮 + 更多菜单 */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    {supportsApply && resolvedClientId && setupStatus ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={
                          openingApplyKey === `${entry.id || entry.name}::${resolvedClientId}`
                        }
                        onClick={() =>
                          void handleOpenApplyDialog(entry, resolvedClientId, setupStatus)
                        }
                        className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
                      >
                        <PlugsConnected className="size-3.5" />
                        一键接入
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => setSnippetToken(entry)}
                        className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
                      >
                        <Code className="size-3.5" />
                        配置片段
                      </Button>
                    )}

                    <TokenRowMoreMenu
                      open={moreMenuOpen}
                      canDelete={true}
                      onOpenChange={(next) => {
                        setOpenMoreMenu(next ? entry.id : null);
                        if (next) setOpenColorPicker(null);
                      }}
                      onViewSnippet={() => setSnippetToken(entry)}
                      onOpenSnapshots={() => {
                        setSnapshotsFilterClient(supportsApply ? resolvedClientId : null);
                        setSnapshotsOpen(true);
                      }}
                      onRotate={() => setConfirmAction({ kind: 'rotate-entry', name: entry.name })}
                      onDelete={() => setConfirmAction({ kind: 'delete-entry', name: entry.name })}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 常驻路由规则折叠提示 */}
      <LazyRoutingRuleSection />

      {/* 新建客户端令牌模态框 */}
      <Dialog
        open={createOpen}
        onOpenChange={(next) => {
          setCreateOpen(next);
          if (!next) {
            if (createTimerRef.current) {
              clearTimeout(createTimerRef.current);
              createTimerRef.current = null;
            }
            creatingTokenRef.current = false;
            setCreateState('idle');
            setMoreOpen(false);
            setCreateNameError(null);
          }
        }}
      >
        <DialogContent className="w-[min(92vw,480px)] max-w-[480px] overflow-visible rounded-[10px] px-6 py-5">
          <DialogHeader>
            <DialogTitle>生成客户端令牌</DialogTitle>
          </DialogHeader>

          <div className="w-full space-y-4 pt-0.5">
            {/* 客户端名称输入框 */}
            <div className="space-y-1.5">
              <Label htmlFor="new-token-client-name" required>
                客户端名称
              </Label>
              <div className="relative">
                {selectedPresetMeta && (
                  <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 flex items-center text-foreground">
                    <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                  </span>
                )}
                <Input
                  id="new-token-client-name"
                  ref={inputRef}
                  value={displayInputValue}
                  error={Boolean(createNameError)}
                  disabled={Boolean(selectedPresetMeta)}
                  onChange={(e) => {
                    if (!selectedPresetMeta) {
                      setNewName(e.target.value);
                      if (createNameError) setCreateNameError(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      void handleCreateToken();
                    }
                  }}
                  placeholder="输入自定义客户端名称，或点选下方图标"
                  className={cn(
                    'w-full rounded-[8px]',
                    selectedPresetMeta
                      ? 'border-border bg-muted pl-8 pr-8 font-medium text-ink-2 disabled:opacity-100 disabled:cursor-not-allowed'
                      : 'bg-card',
                  )}
                />
                {selectedPresetMeta && (
                  <button
                    type="button"
                    aria-label="清除预设客户端并恢复手动输入"
                    onClick={handleClearPreset}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                  >
                    <X weight="bold" className="size-3.5" />
                  </button>
                )}
              </div>
              <FieldError message={createNameError} />
            </div>

            {/* 客户端十一列网格与 3x3 悬浮浮层 */}
            <div className="space-y-1.5">
              <Label>客户端</Label>
              <div
                className="relative grid w-full grid-cols-11 gap-2"
                role="group"
                aria-label="客户端图标"
              >
                {primaryPresets.map((preset) => {
                  const active = selectedPreset === preset.id;
                  return (
                    <Tooltip
                      key={preset.id}
                      content={active ? `${preset.name}（再次点击取消）` : preset.name}
                      side="top"
                      sideOffset={5}
                    >
                      <button
                        type="button"
                        aria-label={preset.name}
                        aria-pressed={active}
                        data-preset-client={preset.id}
                        onClick={() => {
                          if (active) {
                            handleClearPreset();
                          } else {
                            setSelectedPreset(preset.id);
                            setCreateNameError(null);
                          }
                        }}
                        className={cn(
                          'grid h-8 w-full place-items-center rounded-[7px] border transition-colors cursor-pointer',
                          active
                            ? 'border-foreground bg-foreground/[0.08] text-foreground ring-2 ring-foreground/20 dark:bg-white/[0.12]'
                            : 'border-border bg-card text-foreground/85 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                        )}
                      >
                        <ClientIcon id={preset.id} className="size-4" />
                      </button>
                    </Tooltip>
                  );
                })}

                {hasOverflowPresets && (
                  <>
                    <button
                      ref={moreBtnRef}
                      type="button"
                      aria-label="更多客户端"
                      aria-expanded={moreOpen}
                      onMouseEnter={openMoreHover}
                      onMouseLeave={closeMoreHover}
                      onClick={() => setMoreOpen((prev) => !prev)}
                      className={cn(
                        'grid h-8 w-full place-items-center rounded-[7px] border transition-colors cursor-pointer',
                        isSelectedInOverflow
                          ? 'border-foreground bg-foreground/[0.08] text-foreground ring-2 ring-foreground/20 dark:bg-white/[0.12]'
                          : moreOpen
                            ? 'border-border-strong bg-card-subtle text-foreground'
                            : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                      )}
                    >
                      {isSelectedInOverflow && selectedPresetMeta ? (
                        <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                      ) : (
                        <DotsThree weight="bold" className="size-4" />
                      )}
                    </button>

                    {moreOpen && (
                      <div
                        ref={morePanelRef}
                        role="menu"
                        aria-label="其余客户端"
                        onMouseEnter={openMoreHover}
                        onMouseLeave={closeMoreHover}
                        style={{
                          position: 'absolute',
                          left: moreCoords ? `${moreCoords.x}px` : undefined,
                          right: moreCoords ? undefined : 0,
                          top: moreCoords ? `${moreCoords.y}px` : 'calc(100% + 6px)',
                          visibility: moreCoords ? 'visible' : 'hidden',
                        }}
                        className={OVERFLOW_CLIENT_PANEL_CLASS}
                      >
                        <div className="grid grid-cols-3 gap-1">
                          {overflowPresets.map((preset) => {
                            const active = selectedPreset === preset.id;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                onClick={() => {
                                  if (active) {
                                    handleClearPreset();
                                  } else {
                                    setSelectedPreset(preset.id);
                                    setCreateNameError(null);
                                  }
                                  setMoreOpen(false);
                                }}
                                className={cn(
                                  'flex items-center gap-1.5 rounded-[7px] border px-2 py-1.5 text-left text-[0.71875rem] transition-colors cursor-pointer',
                                  active
                                    ? 'border-foreground bg-foreground/[0.08] font-semibold text-foreground dark:bg-white/[0.12]'
                                    : 'border-transparent bg-transparent font-medium text-ink-2 hover:border-border hover:bg-surface-hover hover:text-foreground',
                                )}
                              >
                                <ClientIcon id={preset.id} className="size-3.5 shrink-0" />
                                <span className="truncate">{preset.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* 路由色标选择器与实景联动预览 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label>路由色标</Label>
                <RouteColorPreviewTag
                  color={newColor}
                  label={displayInputValue.trim() || '客户端预览'}
                />
              </div>
              <RouteColorPicker value={newColor} onChange={setNewColor} />
            </div>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setCreateOpen(false)}
              className="rounded-[8px]"
            >
              取消
            </Button>
            <StatefulButton
              size="sm"
              state={createState}
              loadingText="保存中"
              successText="已保存"
              errorText="失败"
              onClick={() => void handleCreateToken()}
              className="rounded-[8px] px-4"
            >
              保存
            </StatefulButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 一键接入配置弹窗 */}
      {applyTarget && activeApplyStatus && (
        <ClientApplyDialog
          key={applyTarget.openNonce}
          open
          onOpenChange={(next) => {
            if (!next) setApplyTarget(null);
          }}
          token={applyTarget.token}
          clientId={applyTarget.clientId}
          status={activeApplyStatus}
          initialPath={applyTarget.initialPath}
          initialCheckedArchive={applyTarget.initialCheckedArchive}
          initialPreview={applyTarget.initialPreview}
          mcpUrl={mcpUrl}
          isDark={isDark}
          onApplied={() => {
            void loadAll();
            onSaved();
          }}
        />
      )}

      {/* 配置快照与回退弹窗 */}
      <ClientSnapshotsDialog
        open={snapshotsOpen}
        onOpenChange={setSnapshotsOpen}
        snapshots={snapshots}
        filterClient={snapshotsFilterClient}
        onChangeFilterClient={setSnapshotsFilterClient}
        isDark={isDark}
        onMutated={async () => {
          await loadAll();
          onSaved();
        }}
      />

      {/* 刷新 / 删除二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(confirmAction)}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={
          confirmAction?.kind === 'delete-entry'
            ? `确认删除令牌 · ${confirmAction.name}`
            : `确认刷新令牌 · ${confirmAction?.name ?? ''}`
        }
        description={
          confirmAction?.kind === 'delete-entry'
            ? '删除后该客户端令牌将立即失效，使用该密钥接入的客户端将被拒绝。'
            : '刷新后将生成新密钥，原有密钥立即失效，对应客户端需更新配置中的 Bearer Token。'
        }
        confirmText={confirmAction?.kind === 'delete-entry' ? '确认删除' : '确认刷新'}
        busy={confirmBusy}
        destructive={confirmAction?.kind === 'delete-entry'}
        onConfirm={handleConfirmAction}
      />

      {/* 单令牌接入配置片段弹窗 */}
      <Dialog open={Boolean(snippetToken)} onOpenChange={(o) => !o && setSnippetToken(null)}>
        <DialogContent className="w-[min(92vw,38rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),38rem)] max-w-[38rem] max-h-[88dvh] overflow-y-auto rounded-[10px] px-6 py-5">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {snippetToken && (
                <ClientAvatar
                  name={snippetToken.name}
                  clientKind={snippetToken.clientKind}
                  colorHex={resolveTokenColorHex(snippetToken.color, snippetToken.name)}
                  isDark={isDark}
                  size="xs"
                />
              )}
              <span>MCP 接入配置 · {snippetToken?.name}</span>
            </DialogTitle>
            <DialogDescription>
              默认{' '}
              <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
                /gateway
              </code>{' '}
              入口已内置自动项目路由，全局配置后即可按当前打开的项目目录按需挂载项目专属 MCP。
            </DialogDescription>
          </DialogHeader>
          {snippetToken &&
            (() => {
              const snippet = buildClientMcpSnippet(
                mcpUrl,
                snippetToken.token,
                snippetToken.clientKind,
                snippetToken.name,
              );
              return (
                <div className="min-w-0 max-w-full space-y-3 pb-1">
                  <div className="space-y-1.5">
                    <CodeSnippet
                      title={snippet.title}
                      language={snippet.language}
                      code={snippet.code}
                      copyNotice={`已复制 ${snippet.title}`}
                    />
                    {snippet.configPathHint && (
                      <p className="text-[0.6875rem] text-ink-3">
                        配置文件路径：
                        <code className="font-mono text-ink-2">{snippet.configPathHint}</code>
                      </p>
                    )}
                  </div>
                  <LazyRoutingRuleSection />
                </div>
              );
            })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
