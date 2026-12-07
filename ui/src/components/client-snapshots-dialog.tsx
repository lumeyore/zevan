import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  CheckCircle,
  Eye,
  EyeSlash,
  Trash,
  WarningCircle,
} from '@phosphor-icons/react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  type ClientSnapshotListItem,
  clearClientSnapshots,
  deleteClientSnapshot,
  fetchClientSnapshotContent,
  restoreClientSnapshot,
  type SnapshotContentResponse,
} from '@/lib/api';
import { formatTime, formatVisibilityClientLabel, getErrorMessage } from '@/lib/format';
import { buildFoldedDiffBlocks, computeLineDiff, splitNormalizedLines } from '@/lib/snapshot-diff';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type ViewMode = 'diff' | 'raw';

type SnapshotConfirmAction =
  | { kind: 'restore'; snapshot: ClientSnapshotListItem }
  | { kind: 'delete'; snapshot: ClientSnapshotListItem }
  | { kind: 'clear'; client: string | null; count: number };

const ALL_CLIENTS_VALUE = '__all__';

/** 计算快照来源标签文案与色系 */
function resolveSourceBadge(snap: ClientSnapshotListItem): { label: string; className: string } {
  if (!snap.existedBefore) {
    return {
      label: '首次创建',
      className:
        'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:border-blue-400/35 dark:bg-blue-400/14 dark:text-blue-300',
    };
  }
  if (snap.kind === 'pre_restore') {
    return {
      label: '回退前',
      className:
        'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300',
    };
  }
  return {
    label: '接入前',
    className: 'border-border bg-card text-ink-2',
  };
}

/** 挑选列表打开后的默认选中快照 */
function pickDefaultSnapshotId(items: ClientSnapshotListItem[]): string | null {
  if (items.length === 0) return null;
  const firstDiff = items.find((item) => item.matchesCurrent !== true);
  return (firstDiff ?? items[0]).id;
}

/** 客户端配置快照双栏管理与差异对比弹窗 */
export function ClientSnapshotsDialog({
  open,
  onOpenChange,
  snapshots,
  filterClient,
  onChangeFilterClient,
  isDark,
  onMutated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  snapshots: ClientSnapshotListItem[];
  filterClient: string | null;
  onChangeFilterClient: (client: string | null) => void;
  isDark: boolean;
  onMutated: () => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('diff');
  const [maskSecrets, setMaskSecrets] = useState(true);
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({});
  const [content, setContent] = useState<SnapshotContentResponse | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentReloadSeq, setContentReloadSeq] = useState(0);
  const [confirmAction, setConfirmAction] = useState<SnapshotConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const contentReqSeqRef = useRef(0);

  const clientOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const snap of snapshots) {
      const key = snap.client.toLowerCase();
      if (!map.has(key)) {
        map.set(key, snap.client);
      }
    }
    if (filterClient && !map.has(filterClient.toLowerCase())) {
      map.set(filterClient.toLowerCase(), filterClient);
    }
    return Array.from(map.values());
  }, [snapshots, filterClient]);

  const visibleSnapshots = useMemo(() => {
    if (!filterClient) return snapshots;
    const needle = filterClient.toLowerCase();
    return snapshots.filter((s) => s.client.toLowerCase() === needle);
  }, [snapshots, filterClient]);

  // 弹窗打开或列表变更时自动选中首条差异快照
  useEffect(() => {
    if (!open) return;
    setSelectedId((prev) => {
      if (prev && visibleSnapshots.some((s) => s.id === prev)) {
        return prev;
      }
      return pickDefaultSnapshotId(visibleSnapshots);
    });
  }, [open, visibleSnapshots]);

  // 关闭弹窗时重置局部视图状态
  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      setContent(null);
      setContentError(null);
      setExpandedFolds({});
      setViewMode('diff');
      setMaskSecrets(true);
      setConfirmAction(null);
    }
  }, [open]);

  const selectedSnapshot = useMemo(
    () => visibleSnapshots.find((s) => s.id === selectedId) ?? null,
    [visibleSnapshots, selectedId],
  );

  // 拉取当前选中快照的完整对比内容
  const loadSelectedContent = useCallback(async (snapshotId: string, includeSecrets: boolean) => {
    const seq = ++contentReqSeqRef.current;
    setContentLoading(true);
    setContentError(null);
    try {
      const res = await fetchClientSnapshotContent(snapshotId, includeSecrets);
      if (seq !== contentReqSeqRef.current) return;
      setContent(res);
    } catch (err: unknown) {
      if (seq !== contentReqSeqRef.current) return;
      setContent(null);
      setContentError(getErrorMessage(err, '读取快照内容失败'));
    } finally {
      if (seq === contentReqSeqRef.current) {
        setContentLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open || !selectedId) return;
    setExpandedFolds({});
  }, [open, selectedId]);

  useEffect(() => {
    if (!open || !selectedId) {
      setContent(null);
      setContentError(null);
      return;
    }
    void contentReloadSeq;
    void loadSelectedContent(selectedId, !maskSecrets);
  }, [open, selectedId, maskSecrets, contentReloadSeq, loadSelectedContent]);

  const diffResult = useMemo(() => {
    if (!content || content.binary) {
      return { rows: [], added: 0, removed: 0 };
    }
    const currentText = content.currentContent ?? '';
    const restoredText = content.existedBefore
      ? (content.snapshotContent ?? '')
      : (content.restoredPreviewContent ?? '');
    return computeLineDiff(currentText, restoredText);
  }, [content]);

  const diffBlocks = useMemo(() => buildFoldedDiffBlocks(diffResult.rows, 3), [diffResult.rows]);

  const rawLines = useMemo(() => {
    if (!content || content.binary || !content.snapshotContent) return [];
    return splitNormalizedLines(content.snapshotContent).map((text, index) => ({
      no: index + 1,
      text,
    }));
  }, [content]);

  const toggleFold = (foldId: string) => {
    setExpandedFolds((prev) => ({ ...prev, [foldId]: !prev[foldId] }));
  };

  const handleConfirmExecute = async () => {
    if (!confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'restore') {
        const snap = confirmAction.snapshot;
        const label = formatVisibilityClientLabel(snap.client);
        const res = await restoreClientSnapshot(snap.id);
        if (res.alreadyMatched) {
          appToast.info(`${label} 已是当前配置`, '目标文件与该快照一致，无需重复回退');
        } else {
          appToast.success(
            `已回退 ${label} 配置`,
            res.removedFile
              ? '已移除新建的配置文件'
              : res.reusedExistingBackup
                ? '检测到已有同内容快照，已直接复用（未新增重复备份）'
                : '已为回退前配置留存 1 份保护快照，可随时再次切回',
          );
        }
        await onMutated();
        setExpandedFolds({});
        setContentReloadSeq((n) => n + 1);
      } else if (confirmAction.kind === 'delete') {
        const snap = confirmAction.snapshot;
        await deleteClientSnapshot(snap.id);
        appToast.success(
          '已删除快照',
          `${formatVisibilityClientLabel(snap.client)}（${formatTime(Math.floor(snap.createdAt / 1000))}）备份已清理`,
        );
        await onMutated();
      } else if (confirmAction.kind === 'clear') {
        const res = await clearClientSnapshots(confirmAction.client ?? undefined);
        const scopeLabel = confirmAction.client
          ? formatVisibilityClientLabel(confirmAction.client)
          : '全部客户端';
        appToast.success(`已清空${scopeLabel}快照`, `共清理 ${res.deletedCount} 份历史备份`);
        await onMutated();
      }
      setConfirmAction(null);
    } catch (err: unknown) {
      const actionTitle =
        confirmAction.kind === 'restore'
          ? '回退配置快照失败'
          : confirmAction.kind === 'delete'
            ? '删除配置快照失败'
            : '清空配置快照失败';
      appToast.error(actionTitle, getErrorMessage(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeMatchesCurrent = content?.matchesCurrent ?? selectedSnapshot?.matchesCurrent ?? false;
  const clearScopeLabel = filterClient
    ? `清空 ${formatVisibilityClientLabel(filterClient)} 快照`
    : '清空全部快照';

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="w-[min(94vw,56rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),56rem)] max-w-[56rem] max-h-[88dvh] gap-0 overflow-hidden p-0">
          {/* 弹窗标题栏 */}
          <DialogHeader className="border-b border-border px-5 pt-4 pb-3.5 pr-11">
            <DialogTitle className="flex items-center gap-2">
              <span>客户端配置快照与回退</span>
              <span className="inline-flex items-center rounded-[6px] border border-border bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-semibold tabular-nums text-ink-2">
                {snapshots.length}
              </span>
            </DialogTitle>
            <DialogDescription>
              每个客户端自动保留最近 10 份不重复快照；点击条目可查看差异并安全回退或清理。
            </DialogDescription>
          </DialogHeader>

          {/* 主从双栏内容区 */}
          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:h-[29.5rem] md:grid-cols-[228px_minmax(0,1fr)]">
            {/* 左栏：客户端筛选与快照列表 */}
            <aside className="flex max-h-[14rem] min-h-0 flex-col border-b border-border bg-card-subtle md:max-h-none md:border-r md:border-b-0">
              <div className="border-b border-border px-2.5 py-2">
                <Select
                  value={filterClient ?? ALL_CLIENTS_VALUE}
                  onValueChange={(val) =>
                    onChangeFilterClient(val === ALL_CLIENTS_VALUE ? null : val)
                  }
                >
                  <SelectTrigger
                    aria-label="按客户端筛选快照"
                    className="h-7.5 w-full rounded-[6px] bg-card px-2.5 text-[0.75rem]"
                  >
                    <SelectValue placeholder={`全部客户端 (${snapshots.length})`} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_CLIENTS_VALUE}>
                      {`全部客户端 (${snapshots.length})`}
                    </SelectItem>
                    {clientOptions.map((cid) => (
                      <SelectItem key={cid} value={cid}>
                        {formatVisibilityClientLabel(cid)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex-1 space-y-1 overflow-y-auto p-1.5">
                {visibleSnapshots.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
                    <div className="text-[0.78125rem] font-medium text-ink-2">暂无配置快照</div>
                    <div className="mt-1 text-[0.71875rem] text-ink-3">
                      执行一键接入时会自动留存原文件备份
                    </div>
                  </div>
                ) : (
                  visibleSnapshots.map((snap) => {
                    const selected = snap.id === selectedId;
                    const matched = snap.matchesCurrent === true;
                    const badge = resolveSourceBadge(snap);
                    const clientLabel = formatVisibilityClientLabel(snap.client);
                    return (
                      <div
                        key={snap.id}
                        className={cn(
                          'group relative rounded-[7px] border transition-colors',
                          selected
                            ? 'border-blue-500/35 bg-blue-500/8 dark:border-blue-400/40 dark:bg-blue-400/12'
                            : 'border-transparent hover:bg-surface-hover/80',
                        )}
                      >
                        <button
                          type="button"
                          title={snap.targetPath}
                          onClick={() => setSelectedId(snap.id)}
                          className="block w-full cursor-pointer rounded-[6px] py-[7px] pr-7 pl-[9px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <ClientAvatar
                              name={clientLabel}
                              clientKind={snap.client}
                              isDark={isDark}
                              size="xs"
                            />
                            <span className="truncate text-[0.75rem] font-semibold text-foreground">
                              {clientLabel}
                            </span>
                            <span
                              className={cn(
                                'inline-flex h-[17px] shrink-0 items-center rounded-[5px] border px-1.5 text-[0.65625rem] font-medium leading-none',
                                badge.className,
                              )}
                            >
                              {badge.label}
                            </span>
                          </div>

                          <div className="mt-1 flex items-center justify-between gap-1.5 pl-6 text-[0.6875rem] tabular-nums text-ink-3">
                            <span className="truncate">
                              {formatTime(Math.floor(snap.createdAt / 1000))}
                            </span>
                            {matched ? (
                              <span className="inline-flex shrink-0 items-center gap-1 text-[0.65625rem] font-medium text-emerald-700 dark:text-emerald-400">
                                <span className="size-[5px] shrink-0 rounded-full bg-current" />
                                当前一致
                              </span>
                            ) : snap.archivedUpstreams.length > 0 ? (
                              <span className="shrink-0 text-[0.65625rem] text-ink-2">
                                归档 {snap.archivedUpstreams.length} 项
                              </span>
                            ) : null}
                          </div>
                        </button>

                        <button
                          type="button"
                          title="删除此快照"
                          aria-label={`删除 ${clientLabel} 快照`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmAction({ kind: 'delete', snapshot: snap });
                          }}
                          className={cn(
                            "absolute top-1/2 right-1.5 grid size-[22px] -translate-y-1/2 cursor-pointer place-items-center rounded-[5px] text-ink-3 transition-[opacity,background-color,color] hover:bg-destructive/12 hover:text-destructive hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 after:content-[''] after:absolute after:-inset-[5px]",
                            selected ? 'opacity-75' : 'opacity-0 group-hover:opacity-75',
                          )}
                        >
                          <Trash className="size-3.5" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>

            {/* 右栏：差异对比与快照原文 */}
            <section className="flex min-h-[16rem] min-w-0 flex-1 flex-col overflow-hidden bg-card">
              {!selectedSnapshot ? (
                <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
                  <div className="text-[0.8125rem] font-medium text-ink-2">未选择快照</div>
                  <div className="mt-1 text-[0.75rem] text-ink-3">
                    从左侧列表点击任意快照查看配置内容与差异
                  </div>
                </div>
              ) : (
                <>
                  {/* 右栏顶部信息与操作条 */}
                  <div className="space-y-2 border-b border-border px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        title={selectedSnapshot.targetPath}
                        className="max-w-full truncate rounded-[6px] border border-border bg-card-subtle px-2 py-0.5 font-mono text-[0.71875rem] text-ink-2"
                      >
                        {selectedSnapshot.targetPath}
                      </span>
                      <div className="flex items-center gap-1.5 font-mono text-[0.71875rem] tabular-nums">
                        <span className="font-sans text-[0.6875rem] text-ink-3">
                          当前文件 → 回退后快照
                        </span>
                        <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                          +{diffResult.added}
                        </span>
                        <span className="font-semibold text-destructive">
                          -{diffResult.removed}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {/* 差异对比与原文分段切换 */}
                        <div
                          role="tablist"
                          aria-label="预览模式"
                          className="inline-flex items-center gap-0.5 rounded-[7px] border border-border bg-card-subtle p-0.5"
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'diff'}
                            onClick={() => setViewMode('diff')}
                            className={cn(
                              'cursor-pointer rounded-[5px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                              viewMode === 'diff'
                                ? 'bg-card text-foreground shadow-xs'
                                : 'text-ink-2 hover:text-foreground',
                            )}
                          >
                            差异对比
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'raw'}
                            onClick={() => setViewMode('raw')}
                            className={cn(
                              'cursor-pointer rounded-[5px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                              viewMode === 'raw'
                                ? 'bg-card text-foreground shadow-xs'
                                : 'text-ink-2 hover:text-foreground',
                            )}
                          >
                            快照原文
                          </button>
                        </div>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => setMaskSecrets((prev) => !prev)}
                          className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
                        >
                          {maskSecrets ? (
                            <>
                              <EyeSlash className="size-3.5" />
                              已脱敏
                            </>
                          ) : (
                            <>
                              <Eye className="size-3.5" />
                              明文预览
                            </>
                          )}
                        </Button>
                      </div>

                      <Button
                        type="button"
                        variant="default"
                        size="xs"
                        disabled={activeMatchesCurrent || confirmBusy}
                        onClick={() =>
                          setConfirmAction({ kind: 'restore', snapshot: selectedSnapshot })
                        }
                        className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
                      >
                        <ArrowCounterClockwise className="size-3.5" />
                        {activeMatchesCurrent ? '已是当前配置' : '回退此快照'}
                      </Button>
                    </div>
                  </div>

                  {/* 状态场景提示条 */}
                  {content && (
                    <div className="space-y-1.5 px-3.5 pt-2.5 empty:hidden">
                      {activeMatchesCurrent ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[7px] border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[0.75rem] text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/14 dark:text-emerald-300">
                          <span className="inline-flex items-center gap-1.5">
                            <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                            与本机当前配置文件内容完全一致（0 处差异），无需重复回退。
                          </span>
                          {viewMode === 'diff' && (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => setViewMode('raw')}
                              className="h-6 rounded-[6px] border-emerald-500/35 bg-card/80 px-2 text-[0.6875rem]"
                            >
                              查看快照原文
                            </Button>
                          )}
                        </div>
                      ) : !content.existedBefore ? (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.75rem] text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            原配置文件在接入前不存在；回退将仅移除 zevan
                            条目，若无其他配置则删除该新建文件。
                          </span>
                        </div>
                      ) : null}

                      {content.truncated && (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.71875rem] text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            文件内容超过 512 KiB，预览区已安全截断，实际回退仍按完整备份文件执行。
                          </span>
                        </div>
                      )}

                      {content.binary && (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[0.71875rem] text-destructive">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            检测到非 UTF-8 或二进制内容，无法文本预览，仍可按原始字节安全回退。
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 代码与差异滚动查看区 */}
                  <div className="mt-2.5 min-h-0 flex-1 overflow-auto border-t border-border bg-card-subtle/60 font-mono text-[0.75rem] leading-[1.55]">
                    {contentLoading ? (
                      <div className="space-y-2 p-4">
                        <div className="h-4 w-2/3 animate-pulse rounded-[5px] bg-secondary" />
                        <div className="h-4 w-4/5 animate-pulse rounded-[5px] bg-secondary" />
                        <div className="h-4 w-1/2 animate-pulse rounded-[5px] bg-secondary" />
                      </div>
                    ) : contentError ? (
                      <div className="flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center">
                        <div className="flex items-center gap-1.5 font-sans text-[0.78125rem] text-destructive">
                          <WarningCircle weight="fill" className="size-4 shrink-0" />
                          <span>{contentError}</span>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => setContentReloadSeq((n) => n + 1)}
                        >
                          <ArrowsClockwise className="size-3.5" />
                          重新加载
                        </Button>
                      </div>
                    ) : !content || content.binary ? (
                      <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans text-[0.75rem] text-ink-3">
                        {content?.binary ? '二进制文件不支持文本差异渲染' : '暂无可展示内容'}
                      </div>
                    ) : viewMode === 'diff' ? (
                      diffBlocks.length === 0 ? (
                        <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans text-[0.75rem] text-ink-3">
                          目标文件与快照均为空内容
                        </div>
                      ) : (
                        <table className="min-w-full w-max border-collapse">
                          <colgroup>
                            <col className="w-[42px] min-w-[42px]" />
                            <col className="w-[42px] min-w-[42px]" />
                            <col className="w-[22px] min-w-[22px]" />
                            <col />
                          </colgroup>
                          <tbody>
                            {diffBlocks.map((block) => {
                              if (block.kind === 'fold') {
                                const isExpanded = Boolean(expandedFolds[block.id]);
                                return (
                                  <Fragment key={block.id}>
                                    {isExpanded &&
                                      block.lines.map((row) => (
                                        <tr
                                          key={`${block.id}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}`}
                                        >
                                          <td className="select-none border-r border-border bg-secondary/45 px-1.5 text-right text-[0.6875rem] tabular-nums text-ink-3">
                                            {row.oldLine ?? ''}
                                          </td>
                                          <td className="select-none border-r border-border bg-secondary/45 px-1.5 text-right text-[0.6875rem] tabular-nums text-ink-3">
                                            {row.newLine ?? ''}
                                          </td>
                                          <td className="select-none text-center text-ink-3" />
                                          <td className="px-2 pr-4 whitespace-pre text-foreground/90">
                                            {row.text}
                                          </td>
                                        </tr>
                                      ))}
                                    <tr>
                                      <td
                                        colSpan={4}
                                        className="border-y border-dashed border-border bg-secondary/65 p-0"
                                      >
                                        <button
                                          type="button"
                                          onClick={() => toggleFold(block.id)}
                                          className="sticky left-0 block w-fit cursor-pointer px-4 py-1 font-sans text-[0.71875rem] text-ink-2 transition-colors hover:text-blue-600 dark:hover:text-blue-400"
                                        >
                                          {isExpanded
                                            ? `收起 ${block.lines.length} 行未变更上下文`
                                            : `⋯ 已折叠 ${block.lines.length} 行未变更内容（点击展开） ⋯`}
                                        </button>
                                      </td>
                                    </tr>
                                  </Fragment>
                                );
                              }

                              const { row } = block;
                              const isAdd = row.type === 'add';
                              const isDel = row.type === 'del';
                              const sign = isAdd ? '+' : isDel ? '-' : '';
                              return (
                                <tr key={`${row.type}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}`}>
                                  <td
                                    className={cn(
                                      'select-none border-r border-border px-1.5 text-right text-[0.6875rem] tabular-nums',
                                      isAdd
                                        ? 'bg-emerald-500/18 text-emerald-800 dark:bg-emerald-500/22 dark:text-emerald-300'
                                        : isDel
                                          ? 'bg-red-500/16 text-red-800 dark:bg-red-500/22 dark:text-red-300'
                                          : 'bg-secondary/45 text-ink-3',
                                    )}
                                  >
                                    {row.oldLine ?? ''}
                                  </td>
                                  <td
                                    className={cn(
                                      'select-none border-r border-border px-1.5 text-right text-[0.6875rem] tabular-nums',
                                      isAdd
                                        ? 'bg-emerald-500/18 text-emerald-800 dark:bg-emerald-500/22 dark:text-emerald-300'
                                        : isDel
                                          ? 'bg-red-500/16 text-red-800 dark:bg-red-500/22 dark:text-red-300'
                                          : 'bg-secondary/45 text-ink-3',
                                    )}
                                  >
                                    {row.newLine ?? ''}
                                  </td>
                                  <td
                                    className={cn(
                                      'select-none text-center font-bold',
                                      isAdd
                                        ? 'bg-emerald-500/11 text-emerald-800 dark:bg-emerald-500/13 dark:text-emerald-300'
                                        : isDel
                                          ? 'bg-red-500/9 text-red-800 dark:bg-red-500/13 dark:text-red-300'
                                          : 'text-ink-3',
                                    )}
                                  >
                                    {sign}
                                  </td>
                                  <td
                                    className={cn(
                                      'px-2 pr-4 whitespace-pre',
                                      isAdd
                                        ? 'bg-emerald-500/11 text-emerald-900 dark:bg-emerald-500/13 dark:text-emerald-200'
                                        : isDel
                                          ? 'bg-red-500/9 text-red-900 dark:bg-red-500/13 dark:text-red-200'
                                          : 'text-foreground/90',
                                    )}
                                  >
                                    {row.text}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )
                    ) : !content.existedBefore && rawLines.length === 0 ? (
                      <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans">
                        <div className="text-[0.8125rem] font-medium text-ink-2">
                          接入前该文件不存在
                        </div>
                        <div className="mt-1 text-[0.75rem] text-ink-3">
                          此快照记录了“首次创建前”状态，不含原始文件内容
                        </div>
                      </div>
                    ) : (
                      <table className="min-w-full w-max border-collapse">
                        <colgroup>
                          <col className="w-[46px] min-w-[46px]" />
                          <col />
                        </colgroup>
                        <tbody>
                          {rawLines.map((item) => (
                            <tr key={`raw-${item.no}`}>
                              <td className="select-none border-r border-border bg-secondary/45 px-2 text-right text-[0.6875rem] tabular-nums text-ink-3">
                                {item.no}
                              </td>
                              <td className="px-3 pr-4 whitespace-pre text-foreground/90">
                                {item.text}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              )}
            </section>
          </div>

          {/* 弹窗底栏：清理操作与关闭 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-card-subtle px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={visibleSnapshots.length === 0 || confirmBusy}
                onClick={() =>
                  setConfirmAction({
                    kind: 'clear',
                    client: filterClient,
                    count: visibleSnapshots.length,
                  })
                }
                className="h-7 rounded-[7px] border-destructive/30 px-2.5 text-[0.75rem] text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash className="size-3.5" />
                <span>{clearScopeLabel}</span>
              </Button>
              <span className="text-[0.71875rem] text-ink-3">
                清理快照仅删除历史备份，不影响当前生效配置
              </span>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              className="h-7.5 rounded-[7px] px-3 text-[0.75rem]"
            >
              关闭
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 快照回退 / 删除 / 清空二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(confirmAction)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmAction(null);
        }}
        title={
          confirmAction?.kind === 'restore'
            ? `确认回退 ${formatVisibilityClientLabel(confirmAction.snapshot.client)} 配置？`
            : confirmAction?.kind === 'delete'
              ? '删除此条配置快照？'
              : confirmAction?.kind === 'clear'
                ? `清空${
                    confirmAction.client
                      ? formatVisibilityClientLabel(confirmAction.client)
                      : '全部客户端'
                  }的配置快照？`
                : '确认操作'
        }
        description={
          confirmAction?.kind === 'restore'
            ? confirmAction.snapshot.existedBefore
              ? `将把 ${confirmAction.snapshot.targetPath} 恢复至 ${formatTime(Math.floor(confirmAction.snapshot.createdAt / 1000))} 的快照状态。若当前文件尚未保存过相同内容，会自动留存一份「回退前」保护快照；若已有相同内容快照则直接复用。`
              : `将从 ${confirmAction.snapshot.targetPath} 移除 zevan 条目（若无其他配置则删除该新建文件）。若当前文件尚未保存过相同内容，会自动留存一份「回退前」保护快照。`
            : confirmAction?.kind === 'delete'
              ? `将永久移除 ${formatVisibilityClientLabel(confirmAction.snapshot.client)}（${formatTime(Math.floor(confirmAction.snapshot.createdAt / 1000))}）的备份记录与 .bak 文件，不会修改本机当前生效的配置文件。`
              : confirmAction?.kind === 'clear'
                ? `将删除 ${confirmAction.count} 份历史备份文件与索引记录。此操作仅清理备份目录，不会影响任何客户端当前生效的配置文件。`
                : ''
        }
        confirmText={
          confirmAction?.kind === 'restore'
            ? '确认回退'
            : confirmAction?.kind === 'delete'
              ? '删除快照'
              : '确认清空'
        }
        busy={confirmBusy}
        destructive={confirmAction?.kind !== 'restore'}
        onConfirm={handleConfirmExecute}
      />
    </>
  );
}
