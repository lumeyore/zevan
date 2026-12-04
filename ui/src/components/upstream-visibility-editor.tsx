import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { CaretDown, Check } from '@phosphor-icons/react';
import { useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClientAvatar } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/input';
import {
  ClientVisibilityIcons,
  resolveVisibilityIconSummary,
} from '@/components/upstream-status-badge';
import { apiRequest, type TokensResponse } from '@/lib/api';
import {
  findPresetClient,
  formatVisibilityClientLabel,
  normalizeVisibilityClientId,
  normalizeVisibilityClientList,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { cn } from '@/lib/utils';

export type AgentVisibilityMode = 'all' | 'only';

export interface AgentVisibilityRules {
  // 白名单客户端标识
  only?: string[];
}

export interface AgentVisibilityState {
  // 可见性模式
  mode: AgentVisibilityMode;
  // 已选客户端标识列表
  items: string[];
}

export interface VisibilityClientOption {
  // 规范客户端标识
  id: string;
  // 客户端展示名称
  label: string;
  // 图标匹配标识
  clientKind: string;
  // 已登记令牌标记
  isRegistered: boolean;
}

const MODE_OPTIONS: ReadonlyArray<{ value: AgentVisibilityMode; label: string }> = [
  { value: 'all', label: '全部可见' },
  { value: 'only', label: '指定可见' },
];

/** 提取表单客户端可见性初始状态 */
export function deriveAgentVisibilityState(only?: string[]): AgentVisibilityState {
  const cleanOnly = normalizeVisibilityClientList(only);
  if (cleanOnly.length > 0) {
    return { mode: 'only', items: cleanOnly };
  }
  return { mode: 'all', items: [] };
}

/** 构造后端落盘的客户端可见性规则 */
export function buildAgentVisibilityRules(state: AgentVisibilityState): {
  only: string[];
} {
  const normalized = normalizeVisibilityClientList(state.items);
  if (state.mode === 'only') {
    return { only: normalized };
  }
  return { only: [] };
}

/** 校验客户端可见性规则合法性 */
export function validateAgentVisibilityState(state: AgentVisibilityState): string | null {
  if (state.mode === 'only' && normalizeVisibilityClientList(state.items).length === 0) {
    return '请至少选择 1 个客户端，或切回「全部可见」';
  }
  return null;
}

/** 比较两份客户端可见性状态是否等价 */
export function areAgentVisibilityStatesEqual(
  a: AgentVisibilityState,
  b: AgentVisibilityState,
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'all') return true;
  const listA = [...normalizeVisibilityClientList(a.items)].sort();
  const listB = [...normalizeVisibilityClientList(b.items)].sort();
  if (listA.length !== listB.length) return false;
  return listA.every((item, idx) => item === listB[idx]);
}

/** 汇总已建令牌与残留已选客户端 */
export function buildVisibilityClientOptions(
  registeredTokens: TokensResponse['entryTokens'],
  selectedAgents: string[],
): VisibilityClientOption[] {
  const seen = new Set<string>();
  const list: VisibilityClientOption[] = [];

  for (const tok of registeredTokens) {
    if (tok.id === 'default') continue;
    const visId = resolveTokenVisibilityId(tok);
    if (!visId || seen.has(visId)) continue;
    seen.add(visId);
    const preset = findPresetClient(visId);
    const label = preset ? preset.name : tok.name.trim() || formatVisibilityClientLabel(visId);
    list.push({
      id: visId,
      label,
      clientKind: tok.clientKind || visId,
      isRegistered: true,
    });
  }

  for (const rawId of selectedAgents) {
    const clean = normalizeVisibilityClientId(rawId);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    list.push({
      id: clean,
      label: formatVisibilityClientLabel(clean),
      clientKind: clean,
      isRegistered: false,
    });
  }

  return list;
}

interface UpstreamVisibilityEditorProps {
  // 当前可见性模式
  mode: AgentVisibilityMode;
  // 已选客户端列表
  selectedAgents: string[];
  // 已登记客户端令牌列表
  registeredTokens: TokensResponse['entryTokens'];
  // 深色主题标记
  isDark: boolean;
  // 紧凑浮层排版标记
  compact?: boolean;
  // 校验错误文案
  error?: string | null;
  // 切换模式回调
  onModeChange: (nextMode: AgentVisibilityMode) => void;
  // 切换客户端勾选回调
  onToggleAgent: (clientId: string) => void;
}

/** 渲染共享客户端可见性两态编辑器 */
export function UpstreamVisibilityEditor({
  mode,
  selectedAgents,
  registeredTokens,
  isDark,
  compact = false,
  error,
  onModeChange,
  onToggleAgent,
}: UpstreamVisibilityEditorProps) {
  const options = useMemo(
    () => buildVisibilityClientOptions(registeredTokens, selectedAgents),
    [registeredTokens, selectedAgents],
  );

  return (
    <div className={cn('min-w-0', compact ? 'space-y-2.5' : 'space-y-3')}>
      <div
        role="radiogroup"
        aria-label="客户端可见性模式"
        className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card p-0.5"
      >
        {MODE_OPTIONS.map((item) => {
          const active = mode === item.value;
          return (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onModeChange(item.value)}
              className={cn(
                'flex h-7 items-center justify-center rounded-[6px] px-2 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                active
                  ? 'bg-card-subtle text-foreground shadow-[var(--nav-shadow)] ring-1 ring-border-strong/70'
                  : 'text-ink-2 hover:text-foreground',
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {mode === 'only' && (
        <div className="space-y-2">
          {options.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-border bg-card px-3 py-4 text-center text-[0.75rem] text-ink-3">
              尚未创建客户端令牌，请先在「访问令牌」中生成
            </div>
          ) : (
            <div
              className={cn(
                'grid grid-cols-2 gap-1.5 overflow-y-auto pr-0.5',
                compact ? 'max-h-48' : 'max-h-56',
              )}
            >
              {options.map((opt) => {
                const checked = selectedAgents.includes(opt.id);
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={checked}
                    title={opt.isRegistered ? opt.label : `${opt.label}（未建令牌，点击可取消）`}
                    onClick={() => onToggleAgent(opt.id)}
                    className={cn(
                      'flex h-9 min-w-0 items-center justify-between gap-1.5 rounded-[7px] border px-2.5 text-left text-[0.75rem] transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45',
                      checked
                        ? 'border-sky-500/60 bg-sky-500/12 font-semibold text-sky-900 ring-1 ring-sky-500/20 dark:border-sky-400/60 dark:bg-sky-400/16 dark:text-sky-100 dark:ring-sky-400/25'
                        : 'border-border bg-card font-medium text-ink-2 hover:border-border-strong hover:bg-surface-hover/55 hover:text-foreground',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ClientAvatar
                        name={opt.label}
                        clientKind={opt.clientKind}
                        isDark={isDark}
                        size="xs"
                      />
                      <span className="truncate">{opt.label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {!opt.isRegistered && (
                        <span className="shrink-0 rounded-[4px] border border-border bg-secondary px-1 py-[1px] text-[0.625rem] font-normal text-ink-3">
                          未建令牌
                        </span>
                      )}
                      {checked && <Check weight="bold" className="size-3 shrink-0" />}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <FieldError message={error} />
        </div>
      )}
    </div>
  );
}

interface UpstreamVisibilityPopoverProps {
  // 当前上游唯一键
  upstreamKey: string;
  // 已保存的客户端可见性规则
  agents?: AgentVisibilityRules;
  // 深色主题标记
  isDark: boolean;
  // 保存新可见性规则回调
  onSave: (nextAgents: { only: string[] }) => Promise<void>;
}

/** 渲染服务详情顶栏可点击可见性浮层 */
export function UpstreamVisibilityPopover({
  upstreamKey,
  agents,
  isDark,
  onSave,
}: UpstreamVisibilityPopoverProps) {
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);

  const savedState = useMemo(() => deriveAgentVisibilityState(agents?.only), [agents?.only]);
  const [draftMode, setDraftMode] = useState<AgentVisibilityMode>(savedState.mode);
  const [draftItems, setDraftItems] = useState<string[]>(savedState.items);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);

  // 切换选中上游时关闭浮层并复位草稿
  useEffect(() => {
    void upstreamKey;
    setOpen(false);
    setSaving(false);
    setDraftMode(savedState.mode);
    setDraftItems(savedState.items);
  }, [upstreamKey, savedState.mode, savedState.items]);

  // 打开浮层时拉取已登记令牌并重置草稿
  useEffect(() => {
    if (!open) return;
    setDraftMode(savedState.mode);
    setDraftItems(savedState.items);
    let cancelled = false;
    void apiRequest<TokensResponse>('/tokens')
      .then((res) => {
        if (!cancelled) {
          setRegisteredTokens(res.entryTokens || []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegisteredTokens([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, savedState]);

  // 计算浮层防溢出视口坐标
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

  // 点击外部或按 Esc 关闭浮层
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (saving) return;
      const target = ev.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !saving) {
        ev.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, saving]);

  const draftState = useMemo<AgentVisibilityState>(
    () => ({ mode: draftMode, items: draftItems }),
    [draftMode, draftItems],
  );
  const isDirty = useMemo(
    () => !areAgentVisibilityStatesEqual(savedState, draftState),
    [savedState, draftState],
  );
  const validationError = useMemo(() => validateAgentVisibilityState(draftState), [draftState]);
  const iconSummary = useMemo(() => resolveVisibilityIconSummary(agents, 4), [agents]);

  const triggerToneClass =
    iconSummary.kind === 'only'
      ? 'border-border-strong/85 bg-card text-foreground hover:border-border-strong hover:bg-surface-hover/85 dark:border-border-strong/80 dark:bg-card dark:hover:bg-surface-hover'
      : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-surface-hover/80 hover:text-foreground';

  // 切换单个客户端选中状态
  const handleToggleAgent = (clientId: string) => {
    const clean = normalizeVisibilityClientId(clientId);
    if (!clean) return;
    setDraftItems((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [...prev, clean],
    );
  };

  // 提交并保存可见性规则
  const handleSave = async () => {
    if (saving || !isDirty || validationError) return;
    setSaving(true);
    try {
      await onSave(buildAgentVisibilityRules(draftState));
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const triggerAriaLabel =
    iconSummary.kind === 'only'
      ? `配置客户端可见性：${iconSummary.tooltip}`
      : '配置客户端可见性：全部可见';

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      aria-label={triggerAriaLabel}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-visibility-mode={iconSummary.kind}
      onClick={() => setOpen((prev) => !prev)}
      className={cn(
        'inline-flex h-6 shrink-0 items-center rounded-[6px] border text-[0.6875rem] font-medium transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45',
        iconSummary.kind === 'only' ? 'gap-[5px] px-[7px]' : 'gap-1 px-2',
        triggerToneClass,
        open && 'border-border-strong bg-surface-hover/85 ring-1 ring-border-strong/45',
      )}
    >
      {iconSummary.kind === 'only' ? (
        <ClientVisibilityIcons
          items={iconSummary.visible}
          overflow={iconSummary.overflow}
          size="sm"
        />
      ) : (
        <span>全部可见</span>
      )}
      <CaretDown
        weight="bold"
        className={cn(
          'size-2.5 shrink-0 text-ink-3 transition-transform',
          reduce ? 'duration-0' : 'duration-150',
          open && 'rotate-180 text-foreground',
        )}
      />
    </button>
  );

  return (
    <>
      {open ? (
        triggerButton
      ) : (
        <Tooltip content={iconSummary.tooltip} side="top" sideOffset={6}>
          {triggerButton}
        </Tooltip>
      )}

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="快速配置客户端可见性"
            style={{
              position: 'fixed',
              left: coords ? `${coords.x}px` : 0,
              top: coords ? `${coords.y}px` : 0,
              visibility: coords ? 'visible' : 'hidden',
            }}
            className="z-50 w-[372px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_30px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.58)]"
          >
            {/* 浮层头部标题与计数 */}
            <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[0.78125rem] font-semibold text-foreground">客户端可见性</div>
                <div className="text-[0.6875rem] text-ink-3">按客户端身份隔离工具目录与调用</div>
              </div>
              {draftMode === 'only' && draftItems.length > 0 && (
                <span className="shrink-0 rounded-[6px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2">
                  已选 {draftItems.length} 项
                </span>
              )}
            </div>

            {/* 共享可见性编辑区 */}
            <div className="px-3.5 py-3">
              <UpstreamVisibilityEditor
                mode={draftMode}
                selectedAgents={draftItems}
                registeredTokens={registeredTokens}
                isDark={isDark}
                compact
                onModeChange={setDraftMode}
                onToggleAgent={handleToggleAgent}
              />
            </div>

            {/* 底部校验提示与操作条 */}
            <div className="flex items-center justify-between gap-2 border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
              <div className="min-w-0 text-[0.6875rem]">
                {validationError ? (
                  <span className="text-destructive">至少选择 1 个客户端</span>
                ) : isDirty ? (
                  <span className="text-ink-3">保存后立即对新请求生效</span>
                ) : (
                  <span className="text-ink-3">未修改规则</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={saving}
                  onClick={() => setOpen(false)}
                  className="rounded-[6px]"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="xs"
                  disabled={saving || !isDirty || Boolean(validationError)}
                  onClick={() => void handleSave()}
                  className="rounded-[6px]"
                >
                  {saving ? '保存中…' : '保存'}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
