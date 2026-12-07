import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label, Textarea } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  ApiError,
  deleteToolOverride,
  fetchTokens,
  fetchToolOverrides,
  type OverrideScopeType,
  type PreviewToolOverrideResponse,
  previewToolOverride,
  type TokensResponse,
  type ToolOverrideRecord,
  type ToolOverridesDetailResponse,
  type UpstreamToolItem,
  upsertToolOverride,
} from '@/lib/api';
import { CACHE_PROTECTION_FOOTER_HINT, useCacheProtectionState } from '@/lib/cache-protection';
import {
  formatTokensK,
  formatTokensTooltip,
  formatVisibilityClientLabel,
  getErrorMessage,
  PRESET_CLIENT_OPTIONS,
  resolveTokenVisibilityId,
  validateToolAliasSuffix,
} from '@/lib/format';
import { appToast } from '@/lib/toast';
import { extractFirstSentence } from '@/lib/tool-trim';
import { cn } from '@/lib/utils';

export type ToolOverrideTarget = Pick<
  UpstreamToolItem,
  'originalName' | 'description' | 'estimatedTokens' | 'originalEstimatedTokens'
>;

interface ToolOverrideDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: string;
  upstreamName: string;
  tool: ToolOverrideTarget | null;
  onSaved: () => void;
}

/** 将作用域类型与标识编码为下拉值 */
function encodeScopeKey(scopeType: OverrideScopeType, scopeId?: string | null): string {
  if (scopeType === 'default') return 'default:';
  return `${scopeType}:${scopeId || ''}`;
}

/** 将下拉值解码为作用域类型与标识 */
function decodeScopeKey(raw: string): { scopeType: OverrideScopeType; scopeId?: string } {
  if (raw.startsWith('client:')) {
    return { scopeType: 'client', scopeId: raw.slice('client:'.length) };
  }
  return { scopeType: 'default' };
}

/** 查找指定作用域的已保存自定义记录 */
function findScopeRecord(
  detail: ToolOverridesDetailResponse | null,
  scopeType: OverrideScopeType,
  scopeId?: string,
): ToolOverrideRecord | null {
  if (!detail) return null;
  if (scopeType === 'default') return detail.scopes.default ?? null;
  return detail.scopes.clients.find((r) => r.scopeId === scopeId) ?? null;
}

export function ToolOverrideDialog({
  open,
  onOpenChange,
  scope,
  upstreamName,
  tool,
  onSaved,
}: ToolOverrideDialogProps) {
  const { freezeSessionTools } = useCacheProtectionState();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [detail, setDetail] = useState<ToolOverridesDetailResponse | null>(null);
  const [tokens, setTokens] = useState<TokensResponse['entryTokens']>([]);

  const [scopeKey, setScopeKey] = useState('default:');
  const [aliasSuffix, setAliasSuffix] = useState('');
  const [description, setDescription] = useState('');
  const [upstreamExpanded, setUpstreamExpanded] = useState(false);

  const [preview, setPreview] = useState<PreviewToolOverrideResponse | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saveState, setSaveState] = useState<ButtonState>('idle');
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearConflictError, setClearConflictError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  const syncFormForScope = useCallback(
    (nextDetail: ToolOverridesDetailResponse | null, nextKey: string) => {
      const { scopeType, scopeId } = decodeScopeKey(nextKey);
      const rec = findScopeRecord(nextDetail, scopeType, scopeId);
      setAliasSuffix(rec?.aliasSuffix || '');
      setDescription(rec?.description || '');
    },
    [],
  );

  // 打开或切换工具时清空旧工具草稿并拉取详情与作用域备选清单
  useEffect(() => {
    void retrySeq;
    const defaultKey = encodeScopeKey('default');
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!open || !tool) {
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      return;
    }
    const seq = ++loadSeqRef.current;
    previewSeqRef.current += 1;
    setLoading(true);
    setLoadError(null);
    setDetail(null);
    setScopeKey(defaultKey);
    setAliasSuffix('');
    setDescription('');
    setUpstreamExpanded(false);
    setConfirmClearOpen(false);
    setClearConflictError(null);
    setSaveState('idle');
    setPreview(null);
    setPreviewPending(false);
    setPreviewLoading(false);

    void Promise.all([
      fetchToolOverrides(scope, upstreamName, tool.originalName),
      fetchTokens().catch(() => ({
        entryTokens: [] as TokensResponse['entryTokens'],
      })),
    ])
      .then(([ovDetail, tokRes]) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setDetail(ovDetail);
        setLoadError(null);
        setTokens(tokRes.entryTokens || []);
        setScopeKey(defaultKey);
        syncFormForScope(ovDetail, defaultKey);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const msg = getErrorMessage(err);
        setLoadError(msg);
        appToast.error('加载自定义工具配置失败', msg);
      })
      .finally(() => {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      });
  }, [open, scope, upstreamName, tool, retrySeq, syncFormForScope]);

  const { scopeType, scopeId } = useMemo(() => decodeScopeKey(scopeKey), [scopeKey]);
  const currentRecord = useMemo(
    () => findScopeRecord(detail, scopeType, scopeId),
    [detail, scopeType, scopeId],
  );

  // 计算下层继承占位文案
  const inheritedPlaceholder = useMemo(() => {
    const upstreamDesc = detail?.upstream.description ?? tool?.description ?? '';
    const upstreamNameOnly = tool?.originalName || '';
    const defaultRec = detail?.scopes.default ?? null;

    if (scopeType === 'default') {
      return {
        alias: upstreamNameOnly,
        description: upstreamDesc || '留空沿用上游原始描述',
      };
    }

    return {
      alias: defaultRec?.aliasSuffix || upstreamNameOnly,
      description: defaultRec?.description || upstreamDesc || '留空沿用下层继承描述',
    };
  }, [detail, tool, scopeType]);

  // 合并所有可选客户端列表
  const clientOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string }>();
    const configuredIds = new Set((detail?.scopes.clients || []).map((r) => r.scopeId || ''));

    for (const tok of tokens) {
      if (tok.id === 'default') continue;
      const cid = resolveTokenVisibilityId(tok);
      if (!cid || map.has(cid)) continue;
      const base = formatVisibilityClientLabel(cid);
      map.set(cid, {
        id: cid,
        label: configuredIds.has(cid) ? `${base} · 已自定义` : base,
      });
    }
    for (const preset of PRESET_CLIENT_OPTIONS) {
      if (!map.has(preset.id)) {
        map.set(preset.id, {
          id: preset.id,
          label: configuredIds.has(preset.id) ? `${preset.name} · 已自定义` : preset.name,
        });
      }
    }
    for (const rec of detail?.scopes.clients || []) {
      const id = rec.scopeId || '';
      if (id && !map.has(id)) {
        map.set(id, {
          id,
          label: `${formatVisibilityClientLabel(id)} · 已自定义`,
        });
      }
    }
    return Array.from(map.values());
  }, [tokens, detail?.scopes.clients]);

  const localAliasError = useMemo(() => validateToolAliasSuffix(aliasSuffix), [aliasSuffix]);
  const isDraftChanged = useMemo(() => {
    const savedAlias = (currentRecord?.aliasSuffix || '').trim();
    const savedDesc = (currentRecord?.description || '').trim();
    return aliasSuffix.trim() !== savedAlias || description.trim() !== savedDesc;
  }, [currentRecord, aliasSuffix, description]);

  // 仅在草稿相较已存记录发生变化时触发后端防抖预估，避免首次打开闪烁锁定
  useEffect(() => {
    if (!open || !tool || loading || !detail || !isDraftChanged) {
      setPreview(null);
      setPreviewPending(false);
      setPreviewLoading(false);
      return;
    }
    if (localAliasError) {
      setPreview(null);
      setPreviewPending(false);
      setPreviewLoading(false);
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewPending(true);
    const timer = setTimeout(() => {
      setPreviewLoading(true);
      void previewToolOverride(scope, upstreamName, tool.originalName, {
        scopeType,
        scopeId,
        aliasSuffix: aliasSuffix.trim() ? aliasSuffix.trim() : null,
        description: description.trim() ? description.trim() : null,
      })
        .then((res) => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreview(res);
        })
        .catch(() => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreview(null);
        })
        .finally(() => {
          if (mountedRef.current && seq === previewSeqRef.current) {
            setPreviewLoading(false);
            setPreviewPending(false);
          }
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [
    open,
    tool,
    loading,
    detail,
    isDraftChanged,
    scope,
    upstreamName,
    scopeType,
    scopeId,
    aliasSuffix,
    description,
    localAliasError,
  ]);

  const handleScopeChange = (nextKey: string) => {
    setScopeKey(nextKey);
    setClearConflictError(null);
    syncFormForScope(detail, nextKey);
  };

  const aliasBlockingError =
    localAliasError ||
    (preview && (!preview.valid || preview.conflict) ? preview.error || '工具别名冲突' : null);
  const isPreviewChecking = previewPending || previewLoading;

  const handleSave = async () => {
    if (!tool || !detail || saveState === 'loading' || isPreviewChecking || aliasBlockingError) {
      return;
    }
    setClearConflictError(null);
    setSaveState('loading');
    try {
      await upsertToolOverride(scope, upstreamName, tool.originalName, {
        revision: detail?.revision,
        scopeType,
        scopeId,
        aliasSuffix: aliasSuffix.trim() ? aliasSuffix.trim() : null,
        description: description.trim() ? description.trim() : null,
      });
      if (!mountedRef.current) return;
      setSaveState('success');
      appToast.toolMutationSuccess(
        aliasSuffix.trim() || description.trim() ? '已保存自定义工具' : '已清除该作用域自定义',
      );
      onSaved();
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (!mountedRef.current) return;
        onOpenChange(false);
      }, 240);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSaveState('error');
      appToast.error('保存自定义工具失败', getErrorMessage(err));
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (mountedRef.current) setSaveState('idle');
      }, 1500);
    }
  };

  const handleClearScope = async () => {
    if (!tool || !detail || clearing) return;
    setClearConflictError(null);
    setClearing(true);
    try {
      await deleteToolOverride(scope, upstreamName, tool.originalName, {
        revision: detail?.revision,
        scopeType,
        scopeId,
      });
      if (!mountedRef.current) return;
      setConfirmClearOpen(false);
      appToast.toolMutationSuccess('已清除当前作用域自定义');
      onSaved();
      onOpenChange(false);
    } catch (err: unknown) {
      if (mountedRef.current) {
        const msg = getErrorMessage(err);
        if (err instanceof ApiError && err.status === 409) {
          setConfirmClearOpen(false);
          setClearConflictError(msg);
          appToast.error('无法清除该自定义配置（命名冲突）', msg);
        } else {
          appToast.error('清除自定义配置失败', msg);
        }
      }
    } finally {
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  };

  const origTokens =
    detail?.upstream.estimatedTokens ?? tool?.originalEstimatedTokens ?? tool?.estimatedTokens ?? 0;
  const nextTokens =
    preview?.effective.estimatedTokens ?? detail?.effective.estimatedTokens ?? origTokens;
  const savedTokens = origTokens - nextTokens;
  const defaultConfigured = Boolean(detail?.scopes.default);
  const scopeDotClass = scopeType === 'default' ? 'bg-blue-500' : 'bg-violet-500';
  const upstreamOriginalDescription = detail?.upstream.description || tool?.description || '';

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[85vh] w-[min(92vw,496px)] max-w-[496px] flex-col gap-0 overflow-visible p-0">
          <DialogHeader className="shrink-0 gap-0.5 border-b border-border px-5 py-4 pr-10">
            <DialogTitle className="truncate text-[0.9375rem] font-semibold leading-snug text-foreground">
              自定义工具
            </DialogTitle>
            {tool && (
              <p className="truncate font-mono text-[0.71875rem] leading-snug text-ink-3">
                {upstreamName}__{tool.originalName}
              </p>
            )}
            <DialogDescription className="sr-only">
              自定义暴露给模型的工具别名或触发描述，不改变上游原始入参 Schema。
            </DialogDescription>
          </DialogHeader>

          {loading ? (
            <div className="space-y-3 px-5 py-4">
              <div className="h-9 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-9 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-28 animate-pulse rounded-[8px] bg-card-subtle" />
            </div>
          ) : !detail ? (
            <div
              role="alert"
              className="flex flex-col items-center justify-center gap-3 px-5 py-10 text-center"
            >
              <p className="text-[0.8125rem] font-medium text-foreground">加载自定义工具配置失败</p>
              {loadError && (
                <p className="max-w-sm break-words text-[0.75rem] leading-relaxed text-ink-3">
                  {loadError}
                </p>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setRetrySeq((seq) => seq + 1)}
              >
                重试
              </Button>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 py-4">
              {/* 字段 1：生效范围，置于滚动区外确保下拉面板不被裁切 */}
              <div className="relative z-20 shrink-0 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Label className="text-foreground">生效范围</Label>
                  <InfoTooltip
                    ariaLabel="自定义生效范围优先级说明"
                    side="top"
                    content="优先级：客户端 > 全部默认 > 上游原始。留空的字段自动继承下层配置。"
                  />
                </div>
                <Select value={scopeKey} onValueChange={handleScopeChange}>
                  <SelectTrigger className="h-9 rounded-[8px] border-border-strong bg-card px-2.5 text-[0.78125rem]">
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn('size-[6px] shrink-0 rounded-full', scopeDotClass)}
                      />
                      <SelectValue />
                    </span>
                  </SelectTrigger>
                  <SelectContent className="max-h-64 overflow-y-auto">
                    <SelectItem value="default:">
                      {defaultConfigured ? '全部默认 · 已自定义' : '全部默认'}
                    </SelectItem>
                    <div className="px-2 pt-2 pb-1 text-[0.65625rem] font-semibold text-ink-3 select-none">
                      客户端
                    </div>
                    {clientOptions.map((c) => (
                      <SelectItem key={`client:${c.id}`} value={`client:${c.id}`}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* 中间可滚表单区：文本框与按需展开原描述垂直排布，彻底避免裁切与挤出底栏 */}
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-0.5 pb-0.5">
                {clearConflictError && (
                  <div
                    role="alert"
                    className="rounded-[8px] border border-destructive/35 bg-destructive/[0.08] px-3 py-2 text-[0.71875rem] leading-relaxed text-destructive"
                  >
                    无法恢复默认：{clearConflictError}
                  </div>
                )}

                {/* 字段 2：工具别名（锁定前缀 + 后缀输入） */}
                <div className="space-y-1.5">
                  <Label className="text-foreground">工具别名（选填）</Label>
                  <div
                    className={cn(
                      'flex h-9 w-full items-center overflow-hidden rounded-[8px] border bg-card transition-colors focus-within:ring-2 focus-within:ring-ring/20',
                      aliasBlockingError
                        ? 'border-destructive focus-within:border-destructive'
                        : 'border-border-strong focus-within:border-ring/50',
                    )}
                  >
                    <span
                      title="服务前缀固定锁定，防止跨服务命名冲突"
                      className="flex h-full shrink-0 items-center border-r border-border bg-card-subtle px-2.5 font-mono text-[0.75rem] text-ink-2 select-none"
                    >
                      {upstreamName}__
                    </span>
                    <Input
                      value={aliasSuffix}
                      onChange={(e) => {
                        setAliasSuffix(e.target.value);
                        setClearConflictError(null);
                      }}
                      placeholder={`留空保持 ${inheritedPlaceholder.alias}`}
                      className="h-full border-0 bg-transparent font-mono text-[0.78125rem] shadow-none placeholder:font-mono focus-visible:bg-transparent focus-visible:ring-0"
                    />
                  </div>
                  {aliasBlockingError && <FieldError message={aliasBlockingError} />}
                </div>

                {/* 字段 3：触发描述 + 右侧估算对比与纯本地精简动作 */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label className="text-foreground">触发描述</Label>
                    <div className="flex shrink-0 items-center gap-2 text-[0.71875rem]">
                      <span
                        title={`${formatTokensTooltip(origTokens, '原始约')}；${formatTokensTooltip(nextTokens, '当前约')}`}
                        className={cn(
                          'inline-flex items-center gap-1 font-mono tabular-nums',
                          savedTokens > 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : savedTokens < 0
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-ink-3',
                        )}
                      >
                        <span>{formatTokensK(origTokens)}</span>
                        <span>→</span>
                        <span className={cn(savedTokens !== 0 && 'font-medium')}>
                          {formatTokensK(nextTokens)}
                        </span>
                      </span>
                      {upstreamOriginalDescription && (
                        <button
                          type="button"
                          onClick={() => {
                            const firstSentence = extractFirstSentence(
                              description.trim() || upstreamOriginalDescription,
                            );
                            if (firstSentence) {
                              setDescription(firstSentence);
                              setClearConflictError(null);
                            }
                          }}
                          className="rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                        >
                          仅保留首句
                        </button>
                      )}
                      {description.trim().length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDescription('');
                            setClearConflictError(null);
                          }}
                          className="rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                        >
                          恢复原文
                        </button>
                      )}
                      <button
                        type="button"
                        aria-expanded={upstreamExpanded}
                        onClick={() => setUpstreamExpanded((v) => !v)}
                        className="text-[0.6875rem] font-medium text-ink-2 underline decoration-border-strong underline-offset-2 transition-colors hover:text-foreground cursor-pointer"
                      >
                        {upstreamExpanded ? '收起原描述' : '查看原描述'}
                      </button>
                    </div>
                  </div>
                  <Textarea
                    rows={10}
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      setClearConflictError(null);
                    }}
                    placeholder={inheritedPlaceholder.description}
                    className="block min-h-[12.5rem] w-full resize-y bg-card font-sans text-[0.8125rem] leading-relaxed"
                  />
                  <p className="text-[0.6875rem] text-ink-3">留空即恢复上游原文</p>

                  {upstreamExpanded && (
                    <div className="mt-1 space-y-2 rounded-[8px] border border-border bg-card-subtle/75 p-2.5 text-[0.71875rem]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink-2">上游原始描述</span>
                        <div className="flex items-center gap-2">
                          <span
                            title={formatTokensTooltip(origTokens, '原始约')}
                            className="font-mono text-[0.6875rem] tabular-nums text-ink-3"
                          >
                            {formatTokensK(origTokens)}
                          </span>
                          {upstreamOriginalDescription && (
                            <button
                              type="button"
                              onClick={() => setDescription(upstreamOriginalDescription)}
                              className="text-[0.6875rem] font-medium text-foreground underline underline-offset-2 transition-opacity hover:opacity-80 cursor-pointer"
                            >
                              填入编辑
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-[6px] border border-border bg-card px-2.5 py-2 leading-relaxed text-ink-2">
                        {upstreamOriginalDescription || '(上游未提供描述)'}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="shrink-0 border-t border-border px-5 py-3.5">
            {freezeSessionTools && (
              <p className="mb-2 text-[0.6875rem] text-ink-3">{CACHE_PROTECTION_FOOTER_HINT}</p>
            )}
            <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
              <button
                type="button"
                disabled={loading || clearing || !currentRecord}
                onClick={() => setConfirmClearOpen(true)}
                className="text-[0.75rem] font-medium text-ink-3 transition-colors hover:text-destructive disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
              >
                恢复默认
              </button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                >
                  取消
                </Button>
                <StatefulButton
                  size="sm"
                  disabled={loading || !detail || isPreviewChecking || Boolean(aliasBlockingError)}
                  state={saveState}
                  loadingText="保存中"
                  successText="已保存"
                  errorText="重试"
                  onClick={() => void handleSave()}
                >
                  保存
                </StatefulButton>
              </div>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        title="确认恢复默认定义"
        description="清除当前作用域自定义后，将自动回退至下层自定义或上游原始定义。"
        confirmText="恢复默认"
        busyText="清除中…"
        busy={clearing}
        onConfirm={handleClearScope}
      />
    </>
  );
}
