import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { MagnifyingGlass, Plus, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import {
  DEFAULT_UPSTREAM_ICON_ID,
  filterUpstreamIconCatalog,
  normalizeUpstreamIconValue,
  resolveUpstreamIconMeta,
  UPSTREAM_ICON_CATALOG,
  UPSTREAM_ICON_CATEGORIES,
  UpstreamIcon,
  type UpstreamIconCategory,
  UpstreamIconGlyph,
} from '@/components/upstream-icon';
import { type DismissReason, useDismiss } from '@/lib/hooks/use-dismiss';
import { cn } from '@/lib/utils';

export interface UpstreamIconPickerPanelProps {
  // 当前选中图标标识，空值表示未选择
  selectedId?: string | null;
  // 选中图标回调
  onSelect: (id: string) => void;
  // 当前激活分类
  category: UpstreamIconCategory | 'all';
  // 分类切换回调
  onCategoryChange: (next: UpstreamIconCategory | 'all') => void;
  // 搜索关键词
  search: string;
  // 搜索变更回调
  onSearchChange: (next: string) => void;
  // 搜索输入框引用
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

/** 渲染 32 枚 4 分类单色语义图标选择面板内核 */
export function UpstreamIconPickerPanel({
  selectedId,
  onSelect,
  category,
  onCategoryChange,
  search,
  onSearchChange,
  searchInputRef,
}: UpstreamIconPickerPanelProps) {
  const activeId = useMemo(
    () => (selectedId?.trim() ? resolveUpstreamIconMeta(selectedId).id : null),
    [selectedId],
  );
  const filteredList = useMemo(
    () => filterUpstreamIconCatalog(category, search),
    [category, search],
  );

  return (
    <div className="flex flex-col gap-2.5">
      {/* 搜索框与四分类分段筛选 */}
      <div className="flex flex-col gap-2">
        <div className="relative">
          <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
          <Input
            ref={searchInputRef}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索图标名称，如 数据库、终端、桥接…"
            aria-label="搜索服务图标"
            className={cn('bg-card pl-8', search && 'pr-7')}
          />
          {search && (
            <button
              type="button"
              aria-label="清空图标搜索"
              onClick={() => onSearchChange('')}
              className="absolute right-1.5 top-1.5 inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1.5"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div
          role="tablist"
          aria-label="图标分类"
          className="flex flex-wrap gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={category === 'all'}
            onClick={() => onCategoryChange('all')}
            className={cn(
              'rounded-[6px] px-2.5 py-1 text-[0.71875rem] transition-colors cursor-pointer select-none',
              category === 'all'
                ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                : 'font-medium text-ink-2 hover:text-foreground',
            )}
          >
            全部 ({UPSTREAM_ICON_CATALOG.length})
          </button>
          {UPSTREAM_ICON_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={category === cat.id}
              onClick={() => onCategoryChange(cat.id)}
              className={cn(
                'rounded-[6px] px-2.5 py-1 text-[0.71875rem] transition-colors cursor-pointer select-none',
                category === cat.id
                  ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                  : 'font-medium text-ink-2 hover:text-foreground',
              )}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* 32 枚图标 8 列网格 */}
      <div className="grid max-h-[min(56vh,360px)] grid-cols-4 gap-1.5 overflow-y-auto p-0.5 sm:max-h-none sm:grid-cols-8 sm:overflow-visible">
        {filteredList.length === 0 ? (
          <div className="col-span-full py-8 text-center text-[0.75rem] text-ink-3">
            未找到匹配图标
          </div>
        ) : (
          filteredList.map((item) => {
            const picked = activeId !== null && activeId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.name}
                aria-pressed={picked}
                onClick={() => onSelect(item.id)}
                className={cn(
                  'flex h-[54px] flex-col items-center justify-center gap-1 rounded-[8px] border px-0.5 py-1.5 transition-colors cursor-pointer select-none',
                  picked
                    ? 'border-primary bg-card text-foreground shadow-[inset_0_0_0_1px_var(--primary)]'
                    : 'border-border bg-card-subtle text-ink-2 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <UpstreamIconGlyph icon={item.id} className="size-[18px]" />
                <span className="max-w-full truncate text-[0.625rem] leading-tight">
                  {item.name}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface IconPickerPopoverProps {
  // 浮层开启状态
  open: boolean;
  // 状态变更回调
  onOpenChange: (open: boolean) => void;
  // 锚点元素引用
  anchorRef: RefObject<HTMLElement | null>;
  // 当前已选图标标识
  value?: string | null;
  // 允许未选态与清空回未选态
  allowEmpty?: boolean;
  // 选定图标回调
  onSelect: (nextIcon: string | undefined) => void;
}

/** 渲染锚定于触发按钮的轻量图标选择浮层 */
export function IconPickerPopover({
  open,
  onOpenChange,
  anchorRef,
  value,
  allowEmpty = false,
  onSelect,
}: IconPickerPopoverProps) {
  const reduce = useReducedMotion();
  const [category, setCategory] = useState<UpstreamIconCategory | 'all'>('all');
  const [search, setSearch] = useState('');
  const [coords, setCoords] = useState<{ x: number; y: number; placement: string } | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const focusedOnOpenRef = useRef(false);

  const hasExplicitSelection = Boolean(value?.trim());
  const isEmptyState = allowEmpty && !hasExplicitSelection;
  const currentMeta = useMemo(() => resolveUpstreamIconMeta(value), [value]);

  useEffect(() => {
    if (!open) {
      focusedOnOpenRef.current = false;
      return;
    }
    setCategory('all');
    setSearch('');
  }, [open]);

  // 追踪锚点位置并防裁切溢出视口
  useLayoutEffect(() => {
    if (!open) return;
    const referenceEl = anchorRef.current;
    const floatingEl = panelRef.current;
    if (!referenceEl || !floatingEl) return;

    let disposed = false;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y, placement }) => {
        if (disposed) return;
        setCoords({ x, y, placement });
      });
    };

    update();
    const cleanup = autoUpdate(referenceEl, floatingEl, update);
    return () => {
      disposed = true;
      cleanup();
    };
  }, [open, anchorRef]);

  const handleDismiss = useCallback(
    (reason: DismissReason) => {
      if (reason === 'escape' && panelRef.current?.contains(document.activeElement)) {
        anchorRef.current?.focus({ preventScroll: true });
      }
      onOpenChange(false);
    },
    [anchorRef, onOpenChange],
  );

  // 接入全局层栈以协同 Drawer 焦点陷阱与 Escape 键
  useDismiss(open, handleDismiss, panelRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(anchorRef.current?.contains(target)),
  });

  // 定位完成后自动聚焦搜索框
  useEffect(() => {
    if (!open || !coords || focusedOnOpenRef.current) return;
    focusedOnOpenRef.current = true;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open, coords]);

  const handlePickIcon = (id: string) => {
    onSelect(allowEmpty ? id : normalizeUpstreamIconValue(id));
    onOpenChange(false);
  };

  const handleClearIcon = () => {
    onSelect(undefined);
    onOpenChange(false);
  };

  const canClear = allowEmpty ? hasExplicitSelection : Boolean(normalizeUpstreamIconValue(value));

  if (typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <AnimatePresence onExitComplete={() => setCoords(null)}>
      {open && (
        <motion.div
          key="icon-picker-popover"
          ref={panelRef}
          role="dialog"
          aria-label="选择服务图标"
          initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
          animate={
            coords
              ? {
                  opacity: 1,
                  scale: 1,
                  transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
                }
              : reduce
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.97 }
          }
          exit={
            reduce
              ? { opacity: 0, transition: { duration: 0 } }
              : { opacity: 0, scale: 0.97, transition: OVERLAY_EXIT_TRANSITION }
          }
          style={{
            position: 'fixed',
            left: coords ? `${coords.x}px` : 0,
            top: coords ? `${coords.y}px` : 0,
            visibility: coords ? 'visible' : 'hidden',
            pointerEvents: coords ? 'auto' : 'none',
            transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
          }}
          className="z-[55] w-[min(34rem,calc(100vw-24px))] space-y-2.5 rounded-[10px] border border-border-strong bg-popover p-3.5 text-popover-foreground shadow-[0_16px_40px_-10px_rgba(15,23,42,0.22),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[0_20px_48px_-10px_rgba(0,0,0,0.68),0_0_0_1px_rgba(255,255,255,0.06)]"
        >
          {/* 浮层顶栏当前图标预览与快捷重置 */}
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {isEmptyState ? (
                <span
                  aria-hidden="true"
                  className="grid size-[26px] shrink-0 place-items-center rounded-[7px] border-[1.5px] border-dashed border-slate-300/95 bg-[#fafafa] text-ink-3 dark:border-white/25 dark:bg-white/[0.03]"
                >
                  <Plus weight="regular" className="size-3.5" />
                </span>
              ) : (
                <UpstreamIcon icon={currentMeta.id} size="xs" className="text-foreground" />
              )}
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                  {isEmptyState ? '未选择图标' : currentMeta.name}
                </span>
                <span className="shrink-0 text-[0.6875rem] text-ink-3">
                  {isEmptyState ? '保存时使用默认图标' : currentMeta.categoryLabel}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canClear}
                onClick={handleClearIcon}
                className="h-6 rounded-[6px] px-2 text-[0.6875rem] text-ink-2 hover:text-foreground"
              >
                {allowEmpty ? '清空图标' : '恢复默认'}
              </Button>
              <button
                type="button"
                aria-label="关闭图标选择器"
                onClick={() => {
                  anchorRef.current?.focus({ preventScroll: true });
                  onOpenChange(false);
                }}
                className="relative inline-flex size-6 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>

          <UpstreamIconPickerPanel
            selectedId={isEmptyState ? undefined : currentMeta.id}
            onSelect={handlePickIcon}
            category={category}
            onCategoryChange={setCategory}
            search={search}
            onSearchChange={setSearch}
            searchInputRef={searchInputRef}
          />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export interface IconPickerDialogProps {
  // 弹窗开启状态
  open: boolean;
  // 状态变更回调
  onOpenChange: (open: boolean) => void;
  // 当前目标服务名
  serviceName?: string;
  // 当前已选图标标识
  value?: string | null;
  // 保存提交中状态
  saving?: boolean;
  // 确认保存回调
  onSave: (nextIcon: string | undefined) => void | Promise<void>;
}

/** 渲染 32 枚 4 分类单色语义图标选择弹窗 */
export function IconPickerDialog({
  open,
  onOpenChange,
  serviceName,
  value,
  saving = false,
  onSave,
}: IconPickerDialogProps) {
  const [draftId, setDraftId] = useState<string>(DEFAULT_UPSTREAM_ICON_ID);
  const [category, setCategory] = useState<UpstreamIconCategory | 'all'>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!open) return;
    setDraftId(normalizeUpstreamIconValue(value) ?? DEFAULT_UPSTREAM_ICON_ID);
    setCategory('all');
    setSearch('');
  }, [open, value]);

  const currentMeta = useMemo(() => resolveUpstreamIconMeta(draftId), [draftId]);

  const handleConfirmSave = async () => {
    if (saving) return;
    const normalized = normalizeUpstreamIconValue(draftId);
    await onSave(normalized);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="w-[min(94vw,36.5rem)] max-w-[36.5rem] gap-3 p-5">
        <div className="flex items-center justify-between gap-3 border-b border-border pb-3 pr-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <UpstreamIcon icon={currentMeta.id} size="md" className="text-foreground" />
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-1.5 truncate text-[0.875rem] font-semibold text-foreground">
                <span>选择服务图标</span>
                {serviceName?.trim() && (
                  <>
                    <span className="text-ink-3">·</span>
                    <span className="truncate font-mono text-[0.8125rem] font-medium">
                      {serviceName.trim()}
                    </span>
                  </>
                )}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-[0.71875rem] text-ink-3">
                当前选中：{currentMeta.name}（{currentMeta.categoryLabel}）
              </DialogDescription>
            </div>
          </div>
        </div>

        <UpstreamIconPickerPanel
          selectedId={draftId}
          onSelect={setDraftId}
          category={category}
          onCategoryChange={setCategory}
          search={search}
          onSearchChange={setSearch}
        />

        {/* 底栏恢复默认与确认 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving || !normalizeUpstreamIconValue(draftId)}
            onClick={() => setDraftId(DEFAULT_UPSTREAM_ICON_ID)}
            className="h-7 rounded-[7px] px-2.5 text-[0.75rem] text-ink-2 hover:text-foreground"
          >
            恢复默认（协议桥接）
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
              className="h-7 rounded-[7px] px-3 text-[0.75rem]"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void handleConfirmSave()}
              className="h-7 rounded-[7px] px-3.5 text-[0.75rem]"
            >
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
