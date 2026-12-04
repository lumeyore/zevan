import {
  ArrowLeft,
  ArrowRight,
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  Check,
  Code,
  Copy,
  Folders,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  Trash,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { CodeSnippet } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { CopyButton } from '@/components/motion/copy-button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { ProjectRootInput } from '@/components/project-root-input';
import {
  type ProjectCanvasServerItem,
  type ProjectLiveFlightSignal,
  ProjectRouteCanvas,
} from '@/components/project-route-canvas';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
  IconPickerDialog,
  resolveUpstreamIconMeta,
  UpstreamIcon,
  UpstreamIconButton,
} from '@/components/upstream-icon';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import {
  UpstreamFailureTooltipContent,
  UpstreamVisibilityBadge,
} from '@/components/upstream-status-badge';
import {
  apiRequest,
  type GatewayEvent,
  type OverviewClientItem,
  type OverviewResponse,
  type ProjectDetail,
  type ProjectSummary,
  type RecentCallSummary,
  recheckOfflineUpstreams,
  subscribeGatewayEvents,
  type TestConnectionResult,
  type TokensResponse,
  type UpstreamDetail,
  type UpstreamStatus,
  type UpstreamSummary,
  type ViewPreview,
} from '@/lib/api';
import {
  buildMcpConfigSnippets,
  formatConnectionError,
  formatDuration,
  formatTime,
  formatUpstreamEndpoint,
  formatVisibilityClientLabel,
  getErrorMessage,
  getUpstreamStatusMeta,
  isOfflineRemoteUpstream,
  normalizeVisibilityClientId,
  resolveTokenVisibilityId,
  validateProjectId,
} from '@/lib/format';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveProjectTagStyle,
} from '@/lib/palette';
import { deriveProjectDefaultsFromPath } from '@/lib/project-path';
import { extractClientScopeProject } from '@/lib/route-ripples';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

interface ProjectsPageProps {
  selectedProjectId: string | null;
  onSelectProject: (id: string | null) => void;
  refreshTrigger: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onChanged?: () => void;
}

export function ProjectsPage({
  selectedProjectId,
  onSelectProject,
  refreshTrigger,
  onSubscribeGatewayEvent,
  onChanged,
}: ProjectsPageProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [upstreams, setUpstreams] = useState<UpstreamSummary[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newRoot, setNewRoot] = useState('');
  const [newNote, setNewNote] = useState('');
  const [newColor, setNewColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [newColorDirty, setNewColorDirty] = useState(false);
  const [createIdSubmitError, setCreateIdSubmitError] = useState<string | null>(null);
  const [createRootSubmitError, setCreateRootSubmitError] = useState<string | null>(null);
  const [createState, setCreateState] = useState<ButtonState>('idle');
  const [quickSnippetProject, setQuickSnippetProject] = useState<ProjectSummary | null>(null);
  const [editingSummary, setEditingSummary] = useState<ProjectSummary | null>(null);
  const listMountedRef = useRef(true);
  const listSeqRef = useRef(0);

  useEffect(() => {
    listMountedRef.current = true;
    return () => {
      listMountedRef.current = false;
    };
  }, []);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    try {
      const [projRes, upRes] = await Promise.all([
        apiRequest<{ items: ProjectSummary[] }>('/projects'),
        apiRequest<{ items: UpstreamSummary[] }>('/upstreams').catch(() => ({
          items: [] as UpstreamSummary[],
        })),
      ]);
      if (!listMountedRef.current || seq !== listSeqRef.current) return;
      setProjects(projRes.items || []);
      setUpstreams(upRes.items || []);
      setListError(null);
      setListLoaded(true);
    } catch (err: unknown) {
      if (!listMountedRef.current || seq !== listSeqRef.current) return;
      const msg = getErrorMessage(err);
      setListError(msg);
      appToast.error('加载项目列表失败', msg);
    }
  }, []);

  const upstreamsByProject = useMemo(() => {
    const map = new Map<string, UpstreamSummary[]>();
    for (const u of upstreams) {
      if (u.scope === 'global') continue;
      const list = map.get(u.scope);
      if (list) {
        list.push(u);
      } else {
        map.set(u.scope, [u]);
      }
    }
    return map;
  }, [upstreams]);

  useEffect(() => {
    void refreshTrigger;
    if (!selectedProjectId) {
      void loadList();
    }
  }, [selectedProjectId, refreshTrigger, loadList]);

  // 自动为新建项目预选未占用的首行主色
  useEffect(() => {
    if (!createOpen || newColorDirty) return;
    setNewColor(nextAvailableRouteColor(projects.map((p) => p.color)));
  }, [createOpen, newColorDirty, projects]);

  const openCreateDialog = () => {
    setCreateIdSubmitError(null);
    setCreateRootSubmitError(null);
    setNewColorDirty(false);
    setNewColor(nextAvailableRouteColor(projects.map((p) => p.color)));
    setCreateOpen(true);
  };

  if (selectedProjectId) {
    return (
      <ProjectDetailSection
        projectId={selectedProjectId}
        onBack={() => onSelectProject(null)}
        onRenamed={(nextId) => onSelectProject(nextId)}
        refreshTrigger={refreshTrigger}
        onSubscribeGatewayEvent={onSubscribeGatewayEvent}
        onChanged={onChanged}
      />
    );
  }

  const newIdError = newId.trim() ? validateProjectId(newId) : null;
  const effectiveCreateIdError = newIdError || createIdSubmitError;

  const handleCreate = async () => {
    const id = newId.trim();
    const idValidationErr = validateProjectId(id);
    const rootErr = !newRoot.trim() ? '请填写项目根目录' : null;
    if (idValidationErr || rootErr) {
      setCreateIdSubmitError(idValidationErr);
      setCreateRootSubmitError(rootErr);
      return;
    }
    setCreateState('loading');
    try {
      await apiRequest('/projects', {
        method: 'POST',
        body: JSON.stringify({
          id,
          name: newName.trim(),
          root: newRoot.trim(),
          note: newNote.trim() || null,
          color: newColor,
        }),
      });
      setCreateState('success');
      appToast.success(`已添加项目 ${id}`);
      onChanged?.();
      setTimeout(() => {
        setCreateState('idle');
        setCreateOpen(false);
        setNewId('');
        setNewName('');
        setNewRoot('');
        setNewNote('');
        setCreateIdSubmitError(null);
        setCreateRootSubmitError(null);
        setNewColorDirty(false);
        onSelectProject(id);
      }, 420);
    } catch (err: unknown) {
      setCreateState('error');
      appToast.error('创建项目失败', getErrorMessage(err));
      setTimeout(() => setCreateState('idle'), 1600);
    }
  };

  return (
    <div className="min-w-0 space-y-3">
      {/* 顶部简洁单行栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[0.8125rem] font-semibold text-foreground">已添加项目</span>
          <span className="inline-flex items-center rounded-[6px] border border-border bg-card-subtle px-1.5 py-0.5 text-[0.6875rem] font-medium tabular-nums text-ink-2">
            {projects.length}
          </span>
        </div>
        <Button size="xs" onClick={openCreateDialog}>
          <Plus weight="bold" className="size-3" />
          添加项目
        </Button>
      </div>

      {listError && !listLoaded ? (
        <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
          <p className="text-[0.8125rem] font-medium text-foreground">加载项目列表失败</p>
          <p className="text-[0.75rem] text-ink-3">{listError}</p>
          <Button size="sm" variant="outline" onClick={() => void loadList()}>
            重试
          </Button>
        </section>
      ) : projects.length === 0 ? (
        <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
          <p className="text-[0.78125rem] text-ink-2">暂无已添加项目</p>
          <Button size="sm" onClick={openCreateDialog}>
            <Plus weight="bold" className="size-3.5" />
            添加项目
          </Button>
        </section>
      ) : (
        <div className="space-y-2.5">
          {projects.map((p) => {
            const tagStyle = resolveProjectTagStyle(p.color, isDark);
            const trimmedNote = p.note?.trim() || '';
            const exclusiveUpstreams = upstreamsByProject.get(p.id) || [];
            const exclusiveServiceCount = exclusiveUpstreams.length || p.projectUpstreamCount;
            const exclusiveToolCount = exclusiveUpstreams.reduce(
              (sum, u) => sum + (u.enabled ? u.exposedTools : 0),
              0,
            );

            return (
              <ContextMenu key={p.id}>
                <ContextMenuTrigger>
                  <div
                    onClick={() => onSelectProject(p.id)}
                    className="flex flex-wrap items-center justify-between gap-4 rounded-[11px] border border-border bg-card px-4 py-3.5 transition-colors hover:border-border-strong hover:bg-card-subtle/45 cursor-pointer"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      {/* 标题行 */}
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          className="size-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: tagStyle.hex }}
                        />
                        <span className="truncate text-[0.875rem] font-semibold text-foreground">
                          {p.name}
                        </span>
                        <span
                          className="shrink-0 rounded-[5px] border px-1.5 py-[1px] font-mono text-[0.65625rem] font-medium"
                          style={{
                            backgroundColor: tagStyle.backgroundColor,
                            borderColor: tagStyle.borderColor,
                            color: tagStyle.color,
                          }}
                        >
                          {p.id}
                        </span>
                        {p.onlineSessions > 0 && (
                          <Badge variant="success" dot className="tabular-nums">
                            {p.onlineSessions} 会话在线
                          </Badge>
                        )}
                      </div>

                      {/* 工作区根目录与可选备注行 */}
                      <div className="flex min-w-0 items-center gap-2 text-[0.71875rem]">
                        <span title={p.root} className="min-w-0 truncate font-mono text-ink-2">
                          {p.root}
                        </span>
                        {trimmedNote && (
                          <>
                            <span className="shrink-0 text-ink-3/70">·</span>
                            <span
                              title={trimmedNote}
                              className="min-w-0 max-w-[18rem] truncate text-ink-3"
                            >
                              {trimmedNote}
                            </span>
                          </>
                        )}
                      </div>

                      {/* 专属服务中性单色标签行 */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {exclusiveUpstreams.length > 0 ? (
                          exclusiveUpstreams.map((u) => (
                            <span
                              key={u.name}
                              className={cn(
                                'inline-flex items-center gap-1 rounded-[6px] border border-border bg-card-subtle px-2 py-[2px] text-[0.6875rem] font-medium tabular-nums text-ink-2',
                                !u.enabled && 'opacity-50',
                              )}
                            >
                              <span className="font-mono text-foreground/85">
                                {u.title || u.name}
                              </span>
                              <span className="text-ink-3">·</span>
                              <span>{u.exposedTools} 工具</span>
                            </span>
                          ))
                        ) : (
                          <span className="text-[0.6875rem] text-ink-3">暂无专属服务</span>
                        )}
                      </div>
                    </div>

                    {/* 右侧中性统计与操作区 */}
                    <div className="flex shrink-0 items-center gap-4">
                      <div className="text-right tabular-nums">
                        <div className="text-[0.875rem] font-semibold leading-tight text-foreground">
                          {exclusiveToolCount} 工具
                        </div>
                        <div className="mt-0.5 text-[0.6875rem] text-ink-3">
                          {exclusiveServiceCount} 项专属服务
                        </div>
                      </div>

                      <div
                        className="flex items-center gap-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => setQuickSnippetProject(p)}
                        >
                          <Code className="size-3.5" />
                          独立接入
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => onSelectProject(p.id)}>
                          进入详情
                          <ArrowRight className="size-3" />
                        </Button>
                      </div>
                    </div>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuLabel>{p.name}</ContextMenuLabel>
                  <ContextMenuItem onSelect={() => onSelectProject(p.id)}>
                    <Folders className="size-3.5" />
                    打开项目详情与工具预览
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => setEditingSummary(p)}>
                    <PencilSimple className="size-3.5" />
                    编辑项目信息
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => setQuickSnippetProject(p)}>
                    <Code className="size-3.5" />
                    查看独立接入配置
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    onSelect={() => void copyWithToast(p.entryUrl, `已复制 ${p.id} 独立接入地址`)}
                  >
                    <Copy className="size-3.5" />
                    复制独立接入 URL
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
      )}

      {/* 独立接入配置弹窗 */}
      <ProjectIsolatedAccessDialog
        open={Boolean(quickSnippetProject)}
        onOpenChange={(o) => !o && setQuickSnippetProject(null)}
        projectId={quickSnippetProject?.id || ''}
        projectName={quickSnippetProject?.name || ''}
        entryUrl={quickSnippetProject?.entryUrl || ''}
      />

      {/* 新建项目弹窗 */}
      <Dialog
        open={createOpen}
        onOpenChange={(nextOpen) => {
          setCreateOpen(nextOpen);
          if (!nextOpen) {
            setCreateIdSubmitError(null);
            setCreateRootSubmitError(null);
          }
        }}
      >
        <DialogContent className="w-[min(92vw,468px)] max-w-[468px] overflow-visible rounded-[10px]">
          <DialogHeader>
            <DialogTitle>添加项目</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="space-y-1.5">
              <Label required>项目 ID</Label>
              <Input
                value={newId}
                error={Boolean(effectiveCreateIdError)}
                onChange={(e) => {
                  setNewId(e.target.value);
                  setCreateIdSubmitError(null);
                }}
                placeholder="英文字母（不限大小写）、数字、- 或 _，如 my-app、demo-api"
                className="font-mono"
              />
              {effectiveCreateIdError ? (
                <FieldError message={effectiveCreateIdError} />
              ) : (
                <p className="text-[0.6875rem] leading-snug text-ink-3">
                  支持大小写英文字母、数字、- 和 _
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>显示名称</Label>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={`选填，留空默认使用 ${newId.trim() || '项目 ID'}`}
              />
            </div>
            <div className="space-y-1.5">
              <Label required>根目录</Label>
              <ProjectRootInput
                value={newRoot}
                error={Boolean(createRootSubmitError)}
                onChange={(nextRoot) => {
                  setNewRoot(nextRoot);
                  setCreateRootSubmitError(null);
                }}
                onPicked={(pickedRoot) => {
                  const { suggestedId, suggestedName } = deriveProjectDefaultsFromPath(pickedRoot);
                  if (suggestedId) {
                    if (!newId.trim()) {
                      setCreateIdSubmitError(null);
                    }
                    setNewId((prev) => (prev.trim() ? prev : suggestedId));
                  }
                  if (suggestedName) {
                    setNewName((prev) => (prev.trim() ? prev : suggestedName));
                  }
                }}
                placeholder="D:/Projects/my-app"
              />
              <FieldError message={createRootSubmitError} />
            </div>
            <div className="space-y-1.5">
              <Label>备注</Label>
              <Input
                value={newNote}
                onChange={(e) => setNewNote(e.target.value)}
                placeholder="选填，仅在界面展示，不会下发给 Agent"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label>路由色标</Label>
                <RouteColorPreviewTag
                  color={newColor}
                  label={`项目 · ${newName.trim() || newId.trim() || '示例'}`}
                />
              </div>
              <RouteColorPicker
                value={newColor}
                onChange={(hex) => {
                  setNewColor(hex);
                  setNewColorDirty(true);
                }}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <StatefulButton
              size="sm"
              state={createState}
              loadingText="添加中"
              successText="已添加"
              errorText="重试"
              onClick={() => void handleCreate()}
            >
              添加项目
            </StatefulButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 列表快速编辑项目弹窗 */}
      <ProjectEditDialog
        open={Boolean(editingSummary)}
        onOpenChange={(o) => !o && setEditingSummary(null)}
        projectId={editingSummary?.id || ''}
        revision={editingSummary?.revision || ''}
        initialName={editingSummary ? (editingSummary.rawName ?? editingSummary.name) : ''}
        initialRoot={editingSummary?.root || ''}
        initialNote={editingSummary?.note}
        initialColor={editingSummary?.color}
        onSaved={() => {
          void loadList();
          onChanged?.();
        }}
      />
    </div>
  );
}

function ProjectDetailSection({
  projectId,
  onBack,
  onRenamed,
  refreshTrigger,
  onSubscribeGatewayEvent,
  onChanged,
}: {
  projectId: string;
  onBack: () => void;
  onRenamed: (nextId: string) => void;
  refreshTrigger: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onChanged?: () => void;
}) {
  const reduce = useReducedMotion();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [editId, setEditId] = useState('');
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [note, setNote] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [colorDirty, setColorDirty] = useState(false);
  const [inlineIdSubmitError, setInlineIdSubmitError] = useState<string | null>(null);
  const [inlineRootSubmitError, setInlineRootSubmitError] = useState<string | null>(null);
  const [disabledTools, setDisabledTools] = useState<string[]>([]);
  const [togglingToolKeys, setTogglingToolKeys] = useState<Record<string, boolean>>({});
  const [saveState, setSaveState] = useState<ButtonState>('idle');
  const [detailError, setDetailError] = useState<string | null>(null);

  const [preview, setPreview] = useState<ViewPreview | null>(null);
  const [previewAgent, setPreviewAgent] = useState('all');
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);
  const [previewSearch, setPreviewSearch] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [searchCollapsedGroups, setSearchCollapsedGroups] = useState<Record<string, boolean>>({});

  const [snippetOpen, setSnippetOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingUpstream, setEditingUpstream] = useState<UpstreamDetail | null>(null);
  const [iconPickerTarget, setIconPickerTarget] = useState<{
    name: string;
    icon?: string | null;
  } | null>(null);
  const [savingUpstreamIcon, setSavingUpstreamIcon] = useState(false);

  const [upstreamStatusMap, setUpstreamStatusMap] = useState<Record<string, UpstreamSummary>>({});
  const [allUpstreamIconMap, setAllUpstreamIconMap] = useState<Record<string, string | null>>({});
  const [overviewSnapshot, setOverviewSnapshot] = useState<OverviewResponse | null>(null);
  const [upstreamFailures, setUpstreamFailures] = useState<
    Record<string, { kind: string; ts: number; message: string }>
  >({});
  const [testStates, setTestStates] = useState<Record<string, ButtonState>>({});
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [canvasExpanded, setCanvasExpanded] = useState(true);
  const [infoExpanded, setInfoExpanded] = useState(false);
  const [liveFlightSignal, setLiveFlightSignal] = useState<ProjectLiveFlightSignal | null>(null);
  const [liveProjectCall, setLiveProjectCall] = useState<RecentCallSummary | null>(null);

  const mountedRef = useRef(true);
  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const previewAgentRef = useRef('all');
  const detailSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const upstreamEditSeqRef = useRef(0);
  const flightSignalSeqRef = useRef(0);
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const infoCollapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testResetTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const autoProbeTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const latestDetailRef = useRef<ProjectDetail | null>(null);
  const disabledToolsRef = useRef<string[]>([]);
  disabledToolsRef.current = disabledTools;
  const metaDraftRef = useRef({
    editId: '',
    name: '',
    rootPath: '',
    note: '',
    color: null as string | null,
    colorDirty: false,
  });
  metaDraftRef.current = { editId, name, rootPath, note, color, colorDirty };
  const pendingToolWritesByProjectRef = useRef<Map<string, number>>(new Map());
  const savingMetaRef = useRef(false);

  const enqueueProjectWrite = useMemo(
    () => createSerialWriteQueue(() => latestDetailRef.current),
    [],
  );

  const clearAutoProbeTimers = useCallback(() => {
    for (const timer of autoProbeTimersRef.current) {
      clearTimeout(timer);
    }
    autoProbeTimersRef.current = [];
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of Object.values(testResetTimersRef.current)) {
        clearTimeout(timer);
      }
      testResetTimersRef.current = {};
      if (sseRefreshTimerRef.current) {
        clearTimeout(sseRefreshTimerRef.current);
        sseRefreshTimerRef.current = null;
      }
      if (infoCollapseTimerRef.current) {
        clearTimeout(infoCollapseTimerRef.current);
        infoCollapseTimerRef.current = null;
      }
      if (saveResetTimerRef.current) {
        clearTimeout(saveResetTimerRef.current);
        saveResetTimerRef.current = null;
      }
      clearAutoProbeTimers();
    };
  }, [clearAutoProbeTimers]);

  useEffect(() => {
    void projectId;
    for (const timer of Object.values(testResetTimersRef.current)) {
      clearTimeout(timer);
    }
    testResetTimersRef.current = {};
    if (sseRefreshTimerRef.current) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
    if (infoCollapseTimerRef.current) {
      clearTimeout(infoCollapseTimerRef.current);
      infoCollapseTimerRef.current = null;
    }
    if (saveResetTimerRef.current) {
      clearTimeout(saveResetTimerRef.current);
      saveResetTimerRef.current = null;
    }
    clearAutoProbeTimers();
    latestDetailRef.current = null;
    savingMetaRef.current = false;
    previewAgentRef.current = 'all';
    setDetail(null);
    setDetailError(null);
    setTogglingToolKeys({});
    setSaveState('idle');
    setPreviewAgent('all');
    setInlineIdSubmitError(null);
    setInlineRootSubmitError(null);
    setTestStates({});
    setRecheckingOffline(false);
    setUpstreamStatusMap({});
    setUpstreamFailures({});
    setIconPickerTarget(null);
    setCanvasExpanded(true);
    setInfoExpanded(false);
    setLiveFlightSignal(null);
    setLiveProjectCall(null);
  }, [projectId, clearAutoProbeTimers]);

  const loadDetail = useCallback(
    async (targetId = projectId, options?: { forceResetDrafts?: boolean }) => {
      const seq = ++detailSeqRef.current;
      const pSeq = ++previewSeqRef.current;
      const currentAgent = previewAgentRef.current || 'all';
      try {
        const [d, pv, upRes, tokRes, ovRes] = await Promise.all([
          apiRequest<ProjectDetail>(`/projects/${encodeURIComponent(targetId)}`),
          apiRequest<ViewPreview>(
            `/projects/${encodeURIComponent(targetId)}/preview?agent=${encodeURIComponent(currentAgent)}`,
          ),
          apiRequest<{ items: UpstreamSummary[] }>('/upstreams').catch(() => ({
            items: [] as UpstreamSummary[],
          })),
          apiRequest<TokensResponse>('/tokens').catch(() => ({
            entryTokens: [] as TokensResponse['entryTokens'],
          })),
          apiRequest<OverviewResponse>('/overview').catch(() => null),
        ]);
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }

        const statusMap: Record<string, UpstreamSummary> = {};
        const iconMap: Record<string, string | null> = {};
        const failedNames: string[] = [];
        for (const item of upRes.items || []) {
          iconMap[`${item.scope}/${item.name}`] = item.icon ?? item.definition?.icon ?? null;
          if (item.scope !== targetId) continue;
          statusMap[item.name] = item;
          if (item.status === 'failed' || item.status === 'exited') {
            failedNames.push(item.name);
          }
        }

        const prevDetail = latestDetailRef.current;
        const curDraft = metaDraftRef.current;
        const hasDirtyMeta =
          !options?.forceResetDrafts &&
          prevDetail !== null &&
          prevDetail.id === d.id &&
          (curDraft.editId.trim() !== prevDetail.id ||
            curDraft.name.trim() !== (prevDetail.manifest.name || '').trim() ||
            curDraft.rootPath.trim() !== (prevDetail.manifest.root || '').trim() ||
            curDraft.note.trim() !== (prevDetail.manifest.note || '').trim() ||
            (curDraft.colorDirty &&
              (curDraft.color ?? null) !== (prevDetail.manifest.color ?? null)));

        latestDetailRef.current = d;
        setDetailError(null);
        setDetail(d);
        if (!hasDirtyMeta) {
          setEditId(d.id);
          setName(d.manifest.name);
          setRootPath(d.manifest.root);
          setNote(d.manifest.note || '');
          setColor(d.manifest.color ?? null);
          setColorDirty(false);
          setInlineIdSubmitError(null);
          setInlineRootSubmitError(null);
        }
        if ((pendingToolWritesByProjectRef.current.get(targetId) ?? 0) === 0) {
          const nextDisabled = d.manifest.disabledTools || [];
          disabledToolsRef.current = nextDisabled;
          setDisabledTools(nextDisabled);
        }
        if (pSeq === previewSeqRef.current) {
          setPreview(pv);
        }
        setRegisteredTokens(tokRes.entryTokens || []);
        setUpstreamStatusMap(statusMap);
        setAllUpstreamIconMap(iconMap);
        setOverviewSnapshot(ovRes);

        if (failedNames.length === 0) {
          setUpstreamFailures({});
          return;
        }

        // 仅对异常项目上游按需补齐失败原因
        const detailResults = await Promise.all(
          failedNames.map((uname) =>
            apiRequest<UpstreamDetail>(
              `/upstreams/${encodeURIComponent(targetId)}/${encodeURIComponent(uname)}`,
            ).catch(() => null),
          ),
        );
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }

        const nextFailures: Record<string, { kind: string; ts: number; message: string }> = {};
        for (const upDetail of detailResults) {
          if (upDetail?.failure) {
            nextFailures[upDetail.name] = {
              kind: upDetail.failure.kind,
              ts: upDetail.failure.ts,
              message: upDetail.failure.message,
            };
          }
        }
        setUpstreamFailures(nextFailures);
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetId ||
          seq !== detailSeqRef.current
        ) {
          return;
        }
        const msg = getErrorMessage(err);
        setDetailError(msg);
        appToast.error('加载项目详情失败', msg);
      }
    },
    [projectId],
  );

  // 切换客户端视角并刷新预览
  const handlePreviewAgentChange = useCallback(
    async (nextAgent: string) => {
      previewAgentRef.current = nextAgent;
      setPreviewAgent(nextAgent);
      const targetId = projectId;
      const pSeq = ++previewSeqRef.current;
      try {
        const pv = await apiRequest<ViewPreview>(
          `/projects/${encodeURIComponent(targetId)}/preview?agent=${encodeURIComponent(nextAgent)}`,
        );
        if (
          mountedRef.current &&
          activeProjectRef.current === targetId &&
          pSeq === previewSeqRef.current
        ) {
          setPreview(pv);
        }
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          activeProjectRef.current === targetId &&
          pSeq === previewSeqRef.current
        ) {
          appToast.error('切换工具预览视角失败', getErrorMessage(err));
        }
      }
    },
    [projectId],
  );

  // 汇总客户端视角下拉选项
  const previewAgentOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ value: string; label: string }> = [];

    for (const tok of registeredTokens) {
      if (tok.id === 'default') continue;
      const visId = resolveTokenVisibilityId(tok);
      if (!visId || seen.has(visId)) continue;
      seen.add(visId);
      const baseLabel = formatVisibilityClientLabel(visId);
      const cleanName = tok.name.trim();
      const label =
        cleanName && cleanName.toLowerCase() !== baseLabel.toLowerCase()
          ? `${cleanName} (${baseLabel})`
          : baseLabel;
      options.push({ value: visId, label });
    }

    const referencedIds: string[] = [];
    for (const udef of Object.values(detail?.manifest.upstreams || {})) {
      for (const raw of udef.agents?.only || []) {
        referencedIds.push(raw);
      }
    }
    for (const sess of detail?.onlineSessions || []) {
      if (sess.clientKind) referencedIds.push(sess.clientKind);
      else if (sess.agent) referencedIds.push(sess.agent);
    }

    for (const raw of referencedIds) {
      const clean = normalizeVisibilityClientId(raw);
      if (!clean || clean === 'default' || clean === 'unknown' || seen.has(clean)) continue;
      seen.add(clean);
      options.push({ value: clean, label: formatVisibilityClientLabel(clean) });
    }

    return options;
  }, [registeredTokens, detail?.manifest.upstreams, detail?.onlineSessions]);

  const handleTestProjectUpstream = async (uname: string, displayName: string) => {
    const targetProjectId = projectId;
    if (testResetTimersRef.current[uname]) {
      clearTimeout(testResetTimersRef.current[uname]);
      delete testResetTimersRef.current[uname];
    }
    setTestStates((prev) => ({ ...prev, [uname]: 'loading' }));

    try {
      const res = await apiRequest<TestConnectionResult>('/upstreams/test', {
        method: 'POST',
        body: JSON.stringify({ scope: targetProjectId, name: uname }),
      });
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;

      if (res.ok) {
        setTestStates((prev) => ({ ...prev, [uname]: 'success' }));
        appToast.success(
          `${displayName} 握手通过 (${formatDuration(res.durationMs)})`,
          `已缓存 ${res.tools.length} 项工具`,
        );
      } else {
        setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
        appToast.error(`${displayName} 连接失败`, formatConnectionError(res.error).summary);
      }

      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      setTestStates((prev) => ({ ...prev, [uname]: 'error' }));
      appToast.error('测试连接异常', getErrorMessage(err));
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        testResetTimersRef.current[uname] = setTimeout(() => {
          delete testResetTimersRef.current[uname];
          if (mountedRef.current && activeProjectRef.current === targetProjectId) {
            setTestStates((prev) => ({ ...prev, [uname]: 'idle' }));
          }
        }, 1600);
      }
    }
  };

  // 读取未脱敏详情后打开编辑抽屉
  const handleOpenEditUpstream = useCallback(
    async (uname: string) => {
      const targetProjectId = projectId;
      const reqSeq = ++upstreamEditSeqRef.current;
      try {
        const upDetail = await apiRequest<UpstreamDetail>(
          `/upstreams/${encodeURIComponent(targetProjectId)}/${encodeURIComponent(uname)}`,
        );
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetProjectId ||
          reqSeq !== upstreamEditSeqRef.current
        ) {
          return;
        }
        setEditingUpstream(upDetail);
        setSheetOpen(true);
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          activeProjectRef.current !== targetProjectId ||
          reqSeq !== upstreamEditSeqRef.current
        ) {
          return;
        }
        appToast.error('读取服务详情失败', getErrorMessage(err));
      }
    },
    [projectId],
  );

  // 读取未脱敏明文与最新 revision 后持久化更新服务图标
  const handleSaveProjectUpstreamIcon = async (nextIcon: string | undefined) => {
    if (!iconPickerTarget || savingUpstreamIcon) return;
    const targetProjectId = projectId;
    const targetName = iconPickerTarget.name;
    setSavingUpstreamIcon(true);
    try {
      const upDetail = await apiRequest<UpstreamDetail>(
        `/upstreams/${encodeURIComponent(targetProjectId)}/${encodeURIComponent(targetName)}`,
      );
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      const nextDefinition = {
        ...upDetail.definition,
        icon: nextIcon,
      };
      if (!nextIcon) {
        delete nextDefinition.icon;
      }
      await apiRequest<{ ok?: boolean; revision?: string }>(
        `/upstreams/${encodeURIComponent(targetProjectId)}/${encodeURIComponent(targetName)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            revision: upDetail.revision,
            definition: nextDefinition,
          }),
        },
      );
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      setIconPickerTarget(null);
      const meta = resolveUpstreamIconMeta(nextIcon);
      appToast.success(
        nextIcon
          ? `已将 ${targetName} 图标更新为「${meta.name}」`
          : `已将 ${targetName} 恢复为默认图标`,
      );
      await loadDetail(targetProjectId);
      onChanged?.();
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        appToast.error('更新服务图标失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setSavingUpstreamIcon(false);
      }
    }
  };

  useEffect(() => {
    void projectId;
    setPreviewSearch('');
    setExpandedGroups({});
    setSearchCollapsedGroups({});
  }, [projectId]);

  useEffect(() => {
    void refreshTrigger;
    void loadDetail(projectId);
  }, [projectId, refreshTrigger, loadDetail]);

  // 订阅实时 SSE 事件以同步当前项目绑定状态与路由波纹
  useEffect(() => {
    const scheduleDetailRefresh = (immediate = false) => {
      if (immediate) {
        if (sseRefreshTimerRef.current) {
          clearTimeout(sseRefreshTimerRef.current);
          sseRefreshTimerRef.current = null;
        }
        void loadDetail(activeProjectRef.current);
        return;
      }
      if (sseRefreshTimerRef.current) return;
      sseRefreshTimerRef.current = setTimeout(() => {
        sseRefreshTimerRef.current = null;
        if (mountedRef.current) {
          void loadDetail(activeProjectRef.current);
        }
      }, 450);
    };

    const handleGatewayEvent = (ev: GatewayEvent) => {
      const curPid = activeProjectRef.current;
      if (ev.type === 'session_connected' || ev.type === 'session_disconnected') {
        scheduleDetailRefresh(true);
        return;
      }
      if (ev.type === 'upstream_status_changed') {
        if (ev.scope === curPid) {
          scheduleDetailRefresh(false);
        }
        return;
      }
      if (ev.type === 'call_started') {
        const evPid = ev.projectId ?? extractClientScopeProject(ev.clientId);
        const isDirectHit = evPid === curPid;
        const isUseProject = ev.toolName === 'zevan__use_project';
        if (!isDirectHit && !isUseProject) return;
        if (isDirectHit) {
          const sigSeq = ++flightSignalSeqRef.current;
          setLiveFlightSignal({
            seq: sigSeq,
            callId: ev.callId,
            clientId: ev.clientId,
            clientName: ev.clientName,
            serverName: ev.serverId === 'zevan' ? null : ev.serverId,
            toolName: ev.toolName,
            finished: false,
            ok: true,
            durationMs: 0,
          });
        }
        if (isUseProject) {
          scheduleDetailRefresh(false);
        }
        return;
      }
      if (ev.type === 'call_finished') {
        const evPid = extractClientScopeProject(ev.clientId);
        const isDirectHit = evPid === curPid;
        const isUseProject = ev.toolName === 'zevan__use_project';
        if (!isDirectHit && !isUseProject) return;
        if (isDirectHit) {
          setLiveProjectCall({
            clientId: ev.clientId,
            clientName: ev.clientName,
            serverId: ev.serverId,
            toolName: ev.toolName,
            durationMs: ev.durationMs,
            ok: ev.ok,
            ts: Math.floor(ev.ts / 1000),
            projectId: curPid,
          });
          const sigSeq = ++flightSignalSeqRef.current;
          setLiveFlightSignal({
            seq: sigSeq,
            callId: ev.callId,
            clientId: ev.clientId,
            clientName: ev.clientName,
            serverName: ev.serverId === 'zevan' ? null : ev.serverId,
            toolName: ev.toolName,
            finished: true,
            ok: ev.ok,
            durationMs: ev.durationMs,
          });
        }
        scheduleDetailRefresh(isUseProject);
        return;
      }
      if (ev.type === 'call_blocked') {
        const evPid = extractClientScopeProject(ev.clientId);
        if (evPid !== curPid) return;
        const sigSeq = ++flightSignalSeqRef.current;
        setLiveFlightSignal({
          seq: sigSeq,
          callId: `blk-${ev.ts}`,
          clientId: ev.clientId,
          clientName: ev.clientName,
          serverName: ev.serverId || null,
          toolName: ev.toolName,
          finished: true,
          ok: false,
          durationMs: 0,
          blocked: true,
        });
      }
    };

    const unsubscribe = onSubscribeGatewayEvent
      ? onSubscribeGatewayEvent(handleGatewayEvent)
      : subscribeGatewayEvents(handleGatewayEvent);
    return () => {
      unsubscribe();
    };
  }, [loadDetail, onSubscribeGatewayEvent]);

  const trimmedEditId = editId.trim();
  const editIdError = trimmedEditId ? validateProjectId(trimmedEditId) : '请输入项目 ID';
  const effectiveInlineIdErr = inlineIdSubmitError || editIdError;
  const isIdChanged = Boolean(detail && trimmedEditId !== detail.id);
  const isMetaDirty = useMemo(() => {
    if (!detail) return false;
    return (
      trimmedEditId !== detail.id ||
      name.trim() !== (detail.manifest.name || '').trim() ||
      rootPath.trim() !== (detail.manifest.root || '').trim() ||
      note.trim() !== (detail.manifest.note || '').trim() ||
      (colorDirty && (color ?? null) !== (detail.manifest.color ?? null))
    );
  }, [detail, trimmedEditId, name, rootPath, note, colorDirty, color]);

  const saveProjectMeta = async (): Promise<boolean> => {
    if (!detail || savingMetaRef.current || saveState === 'loading') return false;
    const targetId = trimmedEditId;
    const idErr = validateProjectId(targetId);
    const rootErr = !rootPath.trim() ? '请填写项目根目录' : null;
    if (idErr || rootErr) {
      setInlineIdSubmitError(idErr);
      setInlineRootSubmitError(rootErr);
      return false;
    }

    const nextName = name.trim();
    const nextRoot = rootPath.trim();
    const nextNote = note.trim() || null;
    const includeColor = colorDirty;
    const nextColor = color;
    const currentId = projectId;

    if (saveResetTimerRef.current) {
      clearTimeout(saveResetTimerRef.current);
      saveResetTimerRef.current = null;
    }
    savingMetaRef.current = true;
    setSaveState('loading');
    try {
      const resp = await enqueueProjectWrite(async (latest) => {
        if (latest.id !== currentId) return undefined;
        const latestDisabled = latest.manifest.disabledTools || [];
        const res = await apiRequest<{ ok: boolean; id?: string; revision: string }>(
          `/projects/${encodeURIComponent(latest.id)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: latest.revision,
              newId: targetId,
              name: nextName,
              root: nextRoot,
              note: nextNote,
              ...(includeColor ? { color: nextColor } : {}),
              disabledTools: latestDisabled,
            }),
          },
        );
        const finalId = res.id || targetId;
        const updated: ProjectDetail = {
          ...latest,
          id: finalId,
          revision: res.revision,
          manifest: {
            ...latest.manifest,
            name: nextName,
            root: nextRoot,
            note: nextNote,
            ...(includeColor ? { color: nextColor } : {}),
            disabledTools: latestDisabled,
          },
        };
        if (mountedRef.current && activeProjectRef.current === currentId) {
          latestDetailRef.current = updated;
        }
        return res;
      });
      if (!mountedRef.current || !resp) return false;
      const finalId = resp.id || targetId;
      const renamed = finalId !== currentId;
      if (activeProjectRef.current !== currentId) {
        onChanged?.();
        return true;
      }
      setSaveState('success');
      appToast.success(renamed ? `项目 ID 已更新为 ${finalId}` : '项目配置已更新');
      if (renamed) {
        onRenamed(finalId);
        onChanged?.();
      } else {
        await loadDetail(finalId, { forceResetDrafts: true });
        onChanged?.();
        if (infoCollapseTimerRef.current) {
          clearTimeout(infoCollapseTimerRef.current);
        }
        infoCollapseTimerRef.current = setTimeout(() => {
          infoCollapseTimerRef.current = null;
          if (mountedRef.current && activeProjectRef.current === finalId) {
            setInfoExpanded(false);
          }
        }, 420);
      }
      return true;
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === currentId) {
        setSaveState('error');
        appToast.error('保存失败', getErrorMessage(err));
      }
      return false;
    } finally {
      savingMetaRef.current = false;
      if (mountedRef.current && activeProjectRef.current === currentId) {
        saveResetTimerRef.current = setTimeout(() => {
          saveResetTimerRef.current = null;
          if (mountedRef.current && activeProjectRef.current === currentId) {
            setSaveState('idle');
          }
        }, 1400);
      }
    }
  };

  const toggleProjectTool = async (toolKey: string, exposedName: string, nextEnabled: boolean) => {
    const targetId = activeProjectRef.current;
    const prevDisabledSnapshot = disabledToolsRef.current;
    const wasDisabledByExposed = prevDisabledSnapshot.includes(exposedName);
    const optimisticDisabled = nextEnabled
      ? prevDisabledSnapshot.filter((x) => x !== toolKey && x !== exposedName)
      : Array.from(new Set([...prevDisabledSnapshot, toolKey]));
    disabledToolsRef.current = optimisticDisabled;
    setDisabledTools(optimisticDisabled);
    setTogglingToolKeys((prev) => ({ ...prev, [toolKey]: true }));
    pendingToolWritesByProjectRef.current.set(
      targetId,
      (pendingToolWritesByProjectRef.current.get(targetId) ?? 0) + 1,
    );
    try {
      await enqueueProjectWrite(async (latest) => {
        if (latest.id !== targetId) return;
        const baseDisabled = latest.manifest.disabledTools || [];
        const computedDisabled = nextEnabled
          ? baseDisabled.filter((x) => x !== toolKey && x !== exposedName)
          : Array.from(new Set([...baseDisabled, toolKey]));
        const resp = await apiRequest<{ ok: boolean; id?: string; revision: string }>(
          `/projects/${encodeURIComponent(latest.id)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: latest.revision,
              newId: latest.id,
              name: latest.manifest.name,
              root: latest.manifest.root,
              note: latest.manifest.note ?? null,
              disabledTools: computedDisabled,
            }),
          },
        );
        const updated: ProjectDetail = {
          ...latest,
          revision: resp.revision,
          manifest: {
            ...latest.manifest,
            disabledTools: computedDisabled,
          },
        };
        if (mountedRef.current && activeProjectRef.current === targetId) {
          latestDetailRef.current = updated;
          setDetail(updated);
        }
      });
    } catch (err: unknown) {
      if (mountedRef.current && activeProjectRef.current === targetId) {
        const rolledBack = nextEnabled
          ? Array.from(
              new Set([
                ...disabledToolsRef.current,
                ...(wasDisabledByExposed ? [exposedName] : [toolKey]),
              ]),
            )
          : disabledToolsRef.current.filter((x) => x !== toolKey);
        disabledToolsRef.current = rolledBack;
        setDisabledTools(rolledBack);
        appToast.error('保存失败', getErrorMessage(err));
      }
    } finally {
      const nextPending = Math.max(
        0,
        (pendingToolWritesByProjectRef.current.get(targetId) ?? 0) - 1,
      );
      if (nextPending === 0) {
        pendingToolWritesByProjectRef.current.delete(targetId);
      } else {
        pendingToolWritesByProjectRef.current.set(targetId, nextPending);
      }
      if (mountedRef.current && activeProjectRef.current === targetId) {
        setTogglingToolKeys((prev) => {
          if (!prev[toolKey]) return prev;
          const next = { ...prev };
          delete next[toolKey];
          return next;
        });
        if (nextPending === 0) {
          void loadDetail(targetId);
          onChangedRef.current?.();
        }
      }
    }
  };

  const groupedPreviewTools = useMemo(() => {
    const list = preview?.tools || [];
    const q = previewSearch.trim().toLowerCase();
    const map = new Map<
      string,
      {
        upstream: string;
        definedIn: string;
        icon: string | null;
        tools: typeof list;
        enabledCount: number;
        totalCount: number;
      }
    >();

    for (const t of list) {
      const toolKey = t.toolKey || `${t.upstream}::${t.originalName}`;
      const isEnabled = !disabledTools.includes(toolKey) && !disabledTools.includes(t.exposedName);
      let grp = map.get(t.upstream);
      if (!grp) {
        const resolvedIcon =
          (t.definedIn === projectId
            ? detail?.manifest.upstreams?.[t.upstream]?.icon
            : undefined) ??
          allUpstreamIconMap[`${t.definedIn}/${t.upstream}`] ??
          allUpstreamIconMap[`global/${t.upstream}`] ??
          null;
        grp = {
          upstream: t.upstream,
          definedIn: t.definedIn,
          icon: resolvedIcon,
          tools: [],
          enabledCount: 0,
          totalCount: 0,
        };
        map.set(t.upstream, grp);
      }
      grp.totalCount += 1;
      if (isEnabled) grp.enabledCount += 1;

      const matches =
        !q ||
        t.originalName.toLowerCase().includes(q) ||
        t.exposedName.toLowerCase().includes(q) ||
        t.upstream.toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q);
      if (matches) {
        grp.tools.push({ ...t, toolKey, enabled: isEnabled });
      }
    }

    return Array.from(map.values()).filter((g) => g.tools.length > 0);
  }, [
    preview,
    previewSearch,
    disabledTools,
    detail?.manifest.upstreams,
    allUpstreamIconMap,
    projectId,
  ]);

  // 合并总览在线客户端与当前项目活跃会话
  const { mergedOnlineClients, boundClientIds } = useMemo(() => {
    const online = (overviewSnapshot?.activeClients || []).filter((c) => c.online);
    const byId = new Map<string, OverviewClientItem>();
    for (const cli of online) {
      byId.set(cli.id, cli);
    }
    const bound = new Set<string>();
    for (const cli of online) {
      if (cli.scopes.some((sc) => sc.scope === projectId || sc.projectId === projectId)) {
        bound.add(cli.id);
      }
    }
    for (const sess of detail?.onlineSessions || []) {
      const rawToken = sess.tokenName?.trim() || '';
      const isNamedToken = Boolean(rawToken && rawToken.toLowerCase() !== 'default');
      const tokenLower = rawToken.toLowerCase();
      const agentLower = sess.agent?.trim().toLowerCase() || '';
      const clientNameLower = sess.clientName?.trim().toLowerCase() || '';
      const baseName =
        (isNamedToken ? rawToken : '') ||
        sess.clientName?.trim() ||
        sess.agent?.trim() ||
        'MCP Client';
      const matched = online.find((c) => {
        const cId = c.id.toLowerCase();
        const cName = c.name.toLowerCase();
        const cToken = c.tokenId?.trim().toLowerCase() || '';
        if (isNamedToken) {
          return cToken === tokenLower || cId === tokenLower || cName === tokenLower;
        }
        return (
          (agentLower !== '' && (cId === agentLower || cName === agentLower)) ||
          (clientNameLower !== '' && (cId === clientNameLower || cName === clientNameLower))
        );
      });
      if (matched) {
        bound.add(matched.id);
      } else {
        const syntheticId = `session-${sess.id}`;
        if (!byId.has(syntheticId)) {
          byId.set(syntheticId, {
            id: syntheticId,
            name: baseName,
            clientKind: sess.clientKind ?? sess.agent,
            tokenId: sess.tokenName ?? null,
            color: detail?.manifest.color || DEFAULT_ROUTE_COLOR_HEX,
            scopes: [{ scope: projectId, label: detail?.manifest.name || projectId, projectId }],
            status: 'online',
            online: true,
            lastSeenAt: sess.lastActiveTs,
            accessibleServerKeys: [],
          });
        }
        bound.add(syntheticId);
      }
    }
    return {
      mergedOnlineClients: Array.from(byId.values()),
      boundClientIds: bound,
    };
  }, [
    overviewSnapshot?.activeClients,
    detail?.onlineSessions,
    detail?.manifest.color,
    detail?.manifest.name,
    projectId,
  ]);

  const projectCanvasServers = useMemo<ProjectCanvasServerItem[]>(() => {
    if (!detail) return [];
    const overviewServerMap = new Map(
      (overviewSnapshot?.servers || [])
        .filter((s) => s.scope === projectId)
        .map((s) => [s.rawName || s.id, s]),
    );
    const previewToolByUpstream = new Map<string, string>();
    for (const t of preview?.tools || []) {
      if (t.definedIn === projectId && !previewToolByUpstream.has(t.upstream)) {
        previewToolByUpstream.set(t.upstream, t.originalName);
      }
    }
    return Object.entries(detail.manifest.upstreams || {}).map(([uname, udef]) => {
      const ovSrv = overviewServerMap.get(uname);
      const summary = upstreamStatusMap[uname];
      return {
        rawName: uname,
        name: udef.title || uname,
        icon: udef.icon ?? summary?.icon ?? ovSrv?.icon ?? null,
        transport: udef.transport,
        enabled: udef.enabled !== false,
        toolCount: summary?.exposedTools ?? ovSrv?.toolCount ?? 0,
        sampleTool: ovSrv?.lastTool ?? previewToolByUpstream.get(uname) ?? null,
        lastLatencyMs: ovSrv?.lastLatencyMs ?? null,
        status:
          summary?.status ?? ovSrv?.status ?? (udef.enabled === false ? 'disabled' : 'unprobed'),
      };
    });
  }, [detail, overviewSnapshot?.servers, preview?.tools, upstreamStatusMap, projectId]);

  const { otherProjectsCount, otherUpstreamsCount } = useMemo(() => {
    const others = (overviewSnapshot?.projects || []).filter((p) => p.id !== projectId);
    return {
      otherProjectsCount: others.length,
      otherUpstreamsCount: others.reduce((sum, p) => sum + p.upstreamCount, 0),
    };
  }, [overviewSnapshot?.projects, projectId]);

  const effectiveLatestProjectCall = useMemo(() => {
    if (liveProjectCall && liveProjectCall.projectId === projectId) {
      return liveProjectCall;
    }
    if (
      detail?.recentCall &&
      (!detail.recentCall.projectId || detail.recentCall.projectId === projectId)
    ) {
      return detail.recentCall;
    }
    if (overviewSnapshot?.recentCall && overviewSnapshot.recentCall.projectId === projectId) {
      return overviewSnapshot.recentCall;
    }
    return null;
  }, [liveProjectCall, detail?.recentCall, overviewSnapshot?.recentCall, projectId]);

  const knownProjectUpstreams = useMemo(() => {
    const names = new Set<string>(Object.keys(detail?.manifest.upstreams || {}));
    for (const tool of preview?.tools || []) {
      if (tool.upstream) {
        names.add(tool.upstream);
      }
    }
    return names;
  }, [detail, preview]);

  const totalEnabledTools = useMemo(
    () =>
      (preview?.tools || []).filter((t) => {
        const key = t.toolKey || `${t.upstream}::${t.originalName}`;
        return !disabledTools.includes(key) && !disabledTools.includes(t.exposedName);
      }).length,
    [preview, disabledTools],
  );

  const offlineProjectRemoteCount = useMemo(() => {
    if (!detail) return 0;
    let count = 0;
    for (const [uname, udef] of Object.entries(detail.manifest.upstreams || {})) {
      const runtimeStatus: UpstreamStatus =
        upstreamStatusMap[uname]?.status ?? (udef.enabled === false ? 'disabled' : 'unprobed');
      if (
        isOfflineRemoteUpstream({
          enabled: udef.enabled,
          transport: udef.transport,
          status: runtimeStatus,
        })
      ) {
        count += 1;
      }
    }
    return count;
  }, [detail, upstreamStatusMap]);

  const handleRecheckProjectOffline = async () => {
    if (recheckingOffline) return;
    const targetProjectId = projectId;
    setRecheckingOffline(true);
    try {
      const res = await recheckOfflineUpstreams(targetProjectId);
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      await loadDetail(targetProjectId);
      onChanged?.();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectRef.current !== targetProjectId) return;
      appToast.error('重检离线服务失败', getErrorMessage(err));
    } finally {
      if (mountedRef.current && activeProjectRef.current === targetProjectId) {
        setRecheckingOffline(false);
      }
    }
  };

  if (!detail) {
    if (detailError) {
      return (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" onClick={onBack}>
              <ArrowLeft className="size-3.5" />
              返回列表
            </Button>
          </div>
          <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
            <p className="text-[0.8125rem] font-medium text-foreground">加载项目详情失败</p>
            <p className="text-[0.75rem] text-ink-3">{detailError}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void loadDetail(projectId, { forceResetDrafts: true })}
            >
              重试
            </Button>
          </section>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <div className="h-28 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
        <div className="h-56 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
      </div>
    );
  }

  const projectUpstreamEntries = Object.entries(detail.manifest.upstreams || {});
  const projectTagStyle = resolveProjectTagStyle(color, isDark);
  const effectivePickerColor = color || DEFAULT_ROUTE_COLOR_HEX;
  const displayProjectName = detail.manifest.name.trim() || detail.id;

  return (
    <div className="min-w-0 space-y-5">
      {/* 顶部返回与操作条 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Tooltip content="返回列表" side="bottom" sideOffset={6}>
            <Button
              variant="outline"
              size="icon"
              aria-label="返回列表"
              onClick={onBack}
              className="size-7 shrink-0 rounded-[7px]"
            >
              <ArrowLeft className="size-3.5" />
            </Button>
          </Tooltip>
          <span
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: projectTagStyle.hex }}
          />
          <span className="text-[0.90625rem] font-semibold text-foreground">
            {displayProjectName}
          </span>
          <span
            className="rounded-[5px] border px-1.5 py-[1px] text-[0.6875rem] font-medium"
            style={{
              backgroundColor: projectTagStyle.backgroundColor,
              borderColor: projectTagStyle.borderColor,
              color: projectTagStyle.color,
            }}
          >
            {detail.id}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={() => setSnippetOpen(true)}>
            <Code className="size-3.5" />
            独立接入
          </Button>
          <Button variant="destructive" size="xs" onClick={() => setDeleteOpen(true)}>
            <Trash className="size-3.5" />
            删除项目
          </Button>
        </div>
      </div>

      {/* 项目路由视图（紧跟顶部操作栏下方、项目信息上方，默认展开） */}
      <ProjectRouteCanvas
        key={detail.id}
        projectId={detail.id}
        projectColor={color ?? detail.manifest.color}
        onlineClients={mergedOnlineClients}
        boundClientIds={boundClientIds}
        projectServers={projectCanvasServers}
        otherProjectsCount={otherProjectsCount}
        otherUpstreamsCount={otherUpstreamsCount}
        latestProjectCall={effectiveLatestProjectCall}
        liveFlightSignal={liveFlightSignal}
        expanded={canvasExpanded}
        onToggleExpanded={() => setCanvasExpanded((prev) => !prev)}
        onOpenUpstream={(uname) => void handleOpenEditUpstream(uname)}
      />

      {/* 项目信息折叠摘要条与原地编辑表单 */}
      <section className="min-w-0 rounded-[11px] border border-border bg-card-subtle">
        {!infoExpanded ? (
          <div className="flex min-h-[44px] items-center justify-between gap-3 px-[15px] py-2">
            <div
              onClick={() => setInfoExpanded(true)}
              className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden cursor-pointer"
            >
              <span className="shrink-0 text-[0.78125rem] font-semibold text-foreground">
                项目信息
              </span>
              <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
              <span
                title={detail.manifest.root}
                className="inline-flex min-w-0 items-center gap-1.5 text-[0.75rem]"
              >
                <span className="shrink-0 text-ink-3">根目录</span>
                <code className="min-w-0 truncate font-mono text-ink-2">
                  {detail.manifest.root}
                </code>
              </span>
              {detail.manifest.note?.trim() && (
                <>
                  <span
                    aria-hidden="true"
                    className="hidden h-3.5 w-px shrink-0 bg-border sm:inline-block"
                  />
                  <span
                    title={detail.manifest.note.trim()}
                    className="hidden min-w-0 max-w-[14rem] truncate text-[0.71875rem] text-ink-3 sm:inline"
                  >
                    {detail.manifest.note.trim()}
                  </span>
                </>
              )}
              <span
                title={`路由色标 ${projectTagStyle.hex}`}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.65625rem] uppercase text-ink-2"
              >
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: projectTagStyle.hex }}
                />
                <span>{projectTagStyle.hex}</span>
              </span>
              {isMetaDirty && (
                <span className="shrink-0 rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-amber-700 dark:text-amber-300">
                  未保存修改
                </span>
              )}
            </div>

            <button
              type="button"
              aria-expanded={false}
              onClick={() => setInfoExpanded(true)}
              className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[7px] border border-border-strong bg-card px-2.5 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <span>编辑信息</span>
              <CaretDown weight="bold" className="size-3" />
            </button>
          </div>
        ) : (
          <>
            <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border px-[15px] py-2">
              <div className="flex items-center gap-2">
                <span className="text-[0.78125rem] font-semibold text-foreground">项目信息</span>
                {isMetaDirty && (
                  <span className="rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-amber-700 dark:text-amber-300">
                    有未保存修改
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-expanded={true}
                  onClick={() => setInfoExpanded(false)}
                  className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[7px] border border-border-strong bg-card px-2.5 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                >
                  <span>收起</span>
                  <CaretDown weight="bold" className="size-3 rotate-180" />
                </button>
                <StatefulButton
                  size="sm"
                  state={saveState}
                  loadingText="保存中"
                  successText="已保存"
                  errorText="失败"
                  onClick={() => void saveProjectMeta()}
                  className="h-6.5 rounded-[7px] px-2.5 text-[0.71875rem]"
                >
                  保存修改
                </StatefulButton>
              </div>
            </div>

            <div className="space-y-3 p-4">
              <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-12">
                <div className="flex min-w-0 flex-col gap-1 md:col-span-3">
                  <Label required>项目 ID</Label>
                  <Input
                    value={editId}
                    error={Boolean(effectiveInlineIdErr)}
                    onChange={(e) => {
                      setEditId(e.target.value);
                      setInlineIdSubmitError(null);
                    }}
                    placeholder="如 my-app、demo-api"
                    className="bg-card font-mono"
                  />
                  <FieldError message={effectiveInlineIdErr} />
                </div>
                <div className="flex min-w-0 flex-col gap-1 md:col-span-3">
                  <Label>显示名称</Label>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={`选填，留空默认使用 ${trimmedEditId || detail.id}`}
                    className="bg-card"
                  />
                </div>
                <div className="flex min-w-0 flex-col gap-1 md:col-span-6">
                  <Label required>根目录</Label>
                  <ProjectRootInput
                    value={rootPath}
                    error={Boolean(inlineRootSubmitError)}
                    onChange={(nextRoot) => {
                      setRootPath(nextRoot);
                      setInlineRootSubmitError(null);
                    }}
                    placeholder="D:/Projects/my-app"
                    inputClassName="bg-card"
                  />
                  <FieldError message={inlineRootSubmitError} />
                </div>
              </div>

              <div className="grid grid-cols-1 items-start gap-3 min-[1140px]:grid-cols-12">
                <div className="flex min-w-0 flex-col gap-1 min-[1140px]:col-span-6">
                  <Label>备注</Label>
                  <Input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="选填，仅在界面展示，不会下发给 Agent"
                    className="bg-card"
                  />
                </div>
                <div className="flex min-w-0 flex-col gap-1 min-[1140px]:col-span-6">
                  <div className="flex max-w-[432px] items-center justify-between gap-2">
                    <Label>路由色标</Label>
                    <RouteColorPreviewTag
                      color={effectivePickerColor}
                      label={`项目 · ${name.trim() || trimmedEditId || detail.id}`}
                    />
                  </div>
                  <div className="flex min-h-8 w-fit max-w-full flex-col justify-center rounded-[8px] border border-border bg-card px-2.5 py-1.5">
                    <RouteColorPicker
                      value={effectivePickerColor}
                      onChange={(hex) => {
                        setColor(hex);
                        setColorDirty(true);
                      }}
                    />
                  </div>
                </div>
              </div>

              {!effectiveInlineIdErr && isIdChanged && (
                <p className="text-[0.6875rem] leading-snug text-amber-700 dark:text-amber-300">
                  修改项目 ID 后独立接入地址会同步变更，若使用了项目独立接入配置请相应更新
                </p>
              )}
            </div>
          </>
        )}
      </section>

      {/* 本项目专属 MCP */}
      <section className="overflow-hidden rounded-[11px] border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-[15px] py-3">
          <div className="flex items-center gap-1.5">
            <span className="text-[0.78125rem] font-semibold tabular-nums text-foreground">
              项目专属 MCP ({projectUpstreamEntries.length})
            </span>
            <InfoTooltip
              ariaLabel="项目专属 MCP 说明"
              side="top"
              content="通过默认 /gateway 按项目目录自动挂载，或通过右上角「独立接入」专属入口单独暴露，与其他项目隔离"
            />
          </div>
          <div className="flex items-center gap-1.5">
            {(offlineProjectRemoteCount > 0 || recheckingOffline) && (
              <Button
                variant="ghost"
                size="xs"
                disabled={recheckingOffline}
                onClick={() => void handleRecheckProjectOffline()}
                className="text-ink-2 hover:text-foreground"
              >
                <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
                <span className="tabular-nums">
                  {recheckingOffline ? '重检中…' : `重检离线 (${offlineProjectRemoteCount})`}
                </span>
              </Button>
            )}
            <Button
              size="xs"
              onClick={() => {
                setEditingUpstream(null);
                setSheetOpen(true);
              }}
            >
              <Plus weight="bold" className="size-3" />
              添加服务
            </Button>
          </div>
        </div>

        <div className="divide-y divide-border">
          {projectUpstreamEntries.length === 0 ? (
            <div className="py-6 text-center text-[0.75rem] text-ink-3">暂无项目专属 MCP</div>
          ) : (
            projectUpstreamEntries.map(([uname, udef]) => {
              const summary = formatUpstreamEndpoint(udef);
              const upstreamSummary = upstreamStatusMap[uname];
              const isEnabled = udef.enabled !== false;
              const runtimeStatus: UpstreamStatus =
                upstreamSummary?.status ?? (isEnabled ? 'unprobed' : 'disabled');
              const failure = upstreamFailures[uname];
              const statusMeta = getUpstreamStatusMeta(
                isEnabled ? runtimeStatus : 'disabled',
                udef.transport,
              );
              const isOnline =
                isEnabled && (runtimeStatus === 'running' || runtimeStatus === 'ready');
              const isErrorState =
                isEnabled && (runtimeStatus === 'failed' || runtimeStatus === 'exited');
              const isRemote = udef.transport === 'http' || udef.transport === 'sse';
              const errorTip = failure ? (
                <UpstreamFailureTooltipContent failure={failure} />
              ) : (
                statusMeta.tip
              );
              const overviewServer = overviewSnapshot?.servers?.find(
                (s) => s.scope === projectId && (s.rawName || s.id) === uname,
              );
              const toolCount = upstreamSummary?.exposedTools ?? overviewServer?.toolCount ?? 0;

              return (
                <div
                  key={uname}
                  className={cn(
                    'flex items-center justify-between gap-3 px-[15px] py-2.5 text-[0.78125rem] transition-colors hover:bg-card-subtle',
                    !isEnabled && 'opacity-55',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <UpstreamIconButton
                      icon={udef.icon}
                      size="sm"
                      ariaLabel={`更换 ${udef.title || uname} 图标`}
                      onClick={() => setIconPickerTarget({ name: uname, icon: udef.icon })}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-semibold text-foreground">
                          {udef.title || uname}
                        </span>
                        {isErrorState ? (
                          <Tooltip content={errorTip} side="top" sideOffset={6}>
                            <span className="shrink-0 rounded-[5px] border border-destructive/25 bg-destructive/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-destructive cursor-help">
                              {isRemote ? '离线' : '异常'}
                            </span>
                          </Tooltip>
                        ) : (
                          <span
                            role="img"
                            title={statusMeta.label}
                            aria-label={statusMeta.label}
                            className={cn(
                              'size-[6px] shrink-0 rounded-full',
                              isOnline ? 'bg-status' : statusMeta.dotClass,
                            )}
                          />
                        )}
                        <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                          {udef.transport.toUpperCase()} · {toolCount} 工具
                        </span>
                        <UpstreamVisibilityBadge agents={udef.agents} compact />
                      </div>
                      <div title={summary} className="mt-0.5 truncate font-mono text-xs text-ink-3">
                        {summary}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <StatefulButton
                      variant="outline"
                      size="sm"
                      state={testStates[uname] || 'idle'}
                      loadingText="测试中"
                      successText="通过"
                      errorText="失败"
                      icon={<Lightning weight="regular" className="size-3.5" />}
                      onClick={() => void handleTestProjectUpstream(uname, udef.title || uname)}
                      className="h-6.5 rounded-[7px] border-border px-2 text-[0.71875rem] text-ink-2 hover:border-border-strong hover:text-foreground"
                    >
                      测试
                    </StatefulButton>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="shrink-0"
                      onClick={() => void handleOpenEditUpstream(uname)}
                    >
                      <PencilSimple className="size-3.5" />
                      编辑
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 工具预览：按 MCP 分组折叠，含单工具开关 */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[0.8125rem] font-semibold text-foreground">工具预览</h3>
            {preview && (
              <span className="rounded-[5px] bg-secondary px-2 py-0.5 text-[0.71875rem] font-medium tabular-nums text-ink-2">
                {totalEnabledTools} / {preview.tools.length} 启用
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={previewAgent}
              onValueChange={(nextVal) => void handlePreviewAgentChange(nextVal)}
            >
              <SelectTrigger
                aria-label="切换客户端预览视角"
                className="h-8 min-w-[11.5rem] rounded-[8px] bg-card px-2.5 text-[0.75rem]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72 overflow-y-auto">
                <SelectItem value="all">全部（不限客户端）</SelectItem>
                {previewAgentOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="relative">
              <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
              <Input
                value={previewSearch}
                onChange={(e) => {
                  setPreviewSearch(e.target.value);
                  setSearchCollapsedGroups({});
                }}
                placeholder="搜索工具或 MCP…"
                className="w-56 pl-8"
              />
            </div>
          </div>
        </div>

        {preview?.instructions?.trim() && (
          <ProjectInstructionsCard
            key={projectId}
            instructions={preview.instructions}
            knownUpstreams={knownProjectUpstreams}
          />
        )}

        {groupedPreviewTools.length === 0 ? (
          <div className="rounded-[11px] border border-border bg-card py-8 text-center text-[0.75rem] text-ink-3">
            暂无暴露工具
          </div>
        ) : (
          <div className="space-y-2.5">
            {groupedPreviewTools.map((group) => {
              const searching = previewSearch.trim().length > 0;
              // 默认收起，搜索自动展开命中组，清空后还原
              const isOpen = searching
                ? !searchCollapsedGroups[group.upstream]
                : Boolean(expandedGroups[group.upstream]);
              return (
                <div
                  key={group.upstream}
                  className="overflow-hidden rounded-[11px] border border-border bg-card"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (searching) {
                        setSearchCollapsedGroups((prev) => ({
                          ...prev,
                          [group.upstream]: !prev[group.upstream],
                        }));
                      } else {
                        setExpandedGroups((prev) => ({
                          ...prev,
                          [group.upstream]: !prev[group.upstream],
                        }));
                      }
                    }}
                    className="flex w-full items-center justify-between gap-3 px-[14px] py-2.5 text-left transition-colors hover:bg-card-subtle/75 cursor-pointer select-none"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <CaretRight
                        weight="bold"
                        className={cn(
                          'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
                          isOpen && 'rotate-90 text-foreground',
                        )}
                      />
                      <UpstreamIcon icon={group.icon} size="xs" />
                      <span className="truncate text-[0.8125rem] font-semibold text-foreground">
                        {group.upstream}
                      </span>
                    </div>

                    <span className="shrink-0 rounded-[5px] bg-secondary/80 px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-ink-2">
                      {group.enabledCount} / {group.totalCount}
                    </span>
                  </button>

                  <AnimatePresence initial={false}>
                    {isOpen && (
                      <motion.div
                        initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
                        transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
                        className="overflow-hidden border-t border-border"
                      >
                        <div className="divide-y divide-border">
                          {group.tools.map((t) => {
                            const toolKey = t.toolKey || `${t.upstream}::${t.originalName}`;
                            const isEnabled = t.enabled !== false;
                            return (
                              <div
                                key={t.exposedName}
                                className={cn(
                                  'flex items-center justify-between gap-4 px-[15px] py-2.5 transition-colors hover:bg-card-subtle/70',
                                  !isEnabled && 'bg-card-subtle/40',
                                )}
                              >
                                <div className={cn('min-w-0 flex-1', !isEnabled && 'opacity-50')}>
                                  <div className="truncate font-mono text-[0.75rem] font-medium text-foreground">
                                    {t.originalName}
                                  </div>
                                  {t.description && (
                                    <div className="mt-0.5 line-clamp-1 text-[0.71875rem] text-ink-3">
                                      {t.description}
                                    </div>
                                  )}
                                </div>
                                <div className="shrink-0">
                                  <DesktopSwitch
                                    checked={isEnabled}
                                    disabled={Boolean(togglingToolKeys[toolKey])}
                                    onCheckedChange={(checked) =>
                                      void toggleProjectTool(toolKey, t.exposedName, checked)
                                    }
                                    ariaLabel={`切换项目工具 ${t.originalName}`}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 本项目活跃会话列表，只读展示握手客户端名 */}
      {detail.onlineSessions.length > 0 && (
        <section className="overflow-hidden rounded-[11px] border border-border bg-card">
          <div className="border-b border-border px-[15px] py-3 text-[0.78125rem] font-semibold tabular-nums text-foreground">
            活跃会话 ({detail.onlineSessions.length})
          </div>
          <div className="divide-y divide-border">
            {detail.onlineSessions.map((s) => (
              <div
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-2 px-[15px] py-2.5 text-[0.75rem]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <ClientAvatar
                    name={s.agent || s.clientName || 'MCP Client'}
                    clientKind={s.clientKind}
                    isDark={isDark}
                    size="xs"
                  />
                  <span className="font-medium text-foreground">
                    {s.clientName || s.agent || 'MCP Client'}
                  </span>
                  {s.clientVersion && (
                    <span className="text-[0.6875rem] text-ink-3">{s.clientVersion}</span>
                  )}
                  <span className="truncate font-mono text-[0.6875rem] text-ink-3">{s.id}</span>
                </div>
                <span className="text-[0.71875rem] tabular-nums text-ink-3">
                  最近活跃 {formatTime(s.lastActiveTs)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 独立接入配置弹窗 */}
      <ProjectIsolatedAccessDialog
        open={snippetOpen}
        onOpenChange={setSnippetOpen}
        projectId={detail.id}
        projectName={displayProjectName}
        entryUrl={detail.entryUrl}
      />

      {/* 删除项目确认弹窗 */}
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`确认删除项目 ${detail.id}`}
        description="删除后将关闭关联实例，旧配置自动备份。"
        confirmText="确认删除"
        busyText="删除中…"
        busy={deletingProject}
        onConfirm={async () => {
          if (deletingProject) return;
          setDeletingProject(true);
          try {
            await apiRequest(
              `/projects/${encodeURIComponent(detail.id)}?revision=${encodeURIComponent(detail.revision)}`,
              { method: 'DELETE' },
            );
            appToast.success(`已删除项目 ${detail.id}`);
            setDeleteOpen(false);
            onChanged?.();
            onBack();
          } catch (err: unknown) {
            appToast.error('删除项目失败', getErrorMessage(err));
          } finally {
            setDeletingProject(false);
          }
        }}
      />

      <IconPickerDialog
        open={iconPickerTarget !== null}
        onOpenChange={(open) => {
          if (!open && !savingUpstreamIcon) {
            setIconPickerTarget(null);
          }
        }}
        serviceName={iconPickerTarget?.name}
        value={iconPickerTarget?.icon}
        saving={savingUpstreamIcon}
        onSave={handleSaveProjectUpstreamIcon}
      />

      <UpstreamSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        detail={editingUpstream}
        defaultScope={projectId}
        projects={[projectId]}
        onSaved={(saved: UpstreamSavedContext | undefined) => {
          void loadDetail();
          onChanged?.();
          if (saved?.autoProbing) {
            clearAutoProbeTimers();
            const targetId = projectId;
            for (const delayMs of [900, 2600]) {
              const timer = setTimeout(() => {
                if (!mountedRef.current || activeProjectRef.current !== targetId) return;
                void loadDetail(targetId);
                onChangedRef.current?.();
              }, delayMs);
              autoProbeTimersRef.current.push(timer);
            }
          }
        }}
      />
    </div>
  );
}

/**
 * 统计聚合后的服务说明摘要
 * 按 `## <upstream>` 与已知上游名计数，不匹配时回退字符数
 */
function formatInstructionsSummary(
  instructions: string,
  knownUpstreams: ReadonlySet<string>,
): string {
  const trimmed = instructions.trim();
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const matchedUpstreams = new Set<string>();

  if (knownUpstreams.size > 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const isSectionStart = i === 0 || lines[i - 1].trim() === '';
      if (!isSectionStart || !lines[i].startsWith('## ')) continue;
      const heading = lines[i].slice(3).trim();
      if (knownUpstreams.has(heading)) {
        matchedUpstreams.add(heading);
      }
    }
  }

  if (matchedUpstreams.size > 0) {
    return `${matchedUpstreams.size} 个服务`;
  }

  return `${Array.from(trimmed).length.toLocaleString()} 字符`;
}

/** 工具预览区服务说明折叠卡片，默认收起可复制 */
function ProjectInstructionsCard({
  instructions,
  knownUpstreams,
}: {
  instructions: string;
  knownUpstreams: ReadonlySet<string>;
}) {
  const reduce = useReducedMotion();
  const [isOpen, setIsOpen] = useState(false);
  const summaryLabel = useMemo(
    () => formatInstructionsSummary(instructions, knownUpstreams),
    [instructions, knownUpstreams],
  );

  const toggleOpen = () => setIsOpen((prev) => !prev);

  return (
    <div className="overflow-hidden rounded-[10px] border border-border bg-card">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleOpen();
          }
        }}
        className="flex min-h-[3rem] w-full items-center justify-between gap-3 px-[14px] py-2.5 text-left transition-colors hover:bg-card-subtle/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer select-none"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CaretRight
            weight="bold"
            className={cn(
              'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
              isOpen && 'rotate-90 text-foreground',
            )}
          />
          <span className="truncate text-[0.8125rem] font-semibold text-foreground">
            注入给 AI 的服务说明
          </span>
          <InfoTooltip
            ariaLabel="注入给 AI 的服务说明介绍"
            side="top"
            stopPropagation
            content="对应 MCP 协议握手返回的 Server Instructions，客户端连接该项目时自动下发给模型作为使用说明。"
          />
          <span className="shrink-0 rounded-[6px] bg-secondary/80 px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-ink-2">
            {summaryLabel}
          </span>
        </div>

        <CopyButton
          value={instructions}
          showLabel
          labels={{ copy: '复制', copied: '已复制' }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onCopy={() => appToast.success('已复制注入给 AI 的服务说明')}
          className="h-6 shrink-0 rounded-[6px] border-border px-2 text-[0.6875rem]"
        />
      </div>

      <AnimatePresence initial={false}>
        {isOpen && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
            className="overflow-hidden border-t border-border bg-card-subtle"
          >
            <pre className="max-h-80 w-full max-w-full overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words px-[14px] pt-3 pb-4 font-mono text-[0.71875rem] leading-relaxed text-foreground/90 select-text">
              {instructions}
            </pre>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** 项目编辑弹窗，编辑项目元信息、根目录与色标 */
function ProjectEditDialog({
  open,
  onOpenChange,
  projectId,
  revision,
  initialName,
  initialRoot,
  initialNote,
  initialColor,
  disabledTools,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  revision: string;
  initialName: string;
  initialRoot: string;
  initialNote?: string | null;
  initialColor?: string | null;
  disabledTools?: string[];
  onSaved: (finalId: string) => void;
}) {
  const [draftId, setDraftId] = useState(projectId);
  const [draftName, setDraftName] = useState(initialName);
  const [draftRoot, setDraftRoot] = useState(initialRoot);
  const [draftNote, setDraftNote] = useState(initialNote || '');
  const [draftColor, setDraftColor] = useState<string | null>(initialColor ?? null);
  const [draftColorDirty, setDraftColorDirty] = useState(false);
  const [idSubmitError, setIdSubmitError] = useState<string | null>(null);
  const [rootSubmitError, setRootSubmitError] = useState<string | null>(null);
  const [btnState, setBtnState] = useState<ButtonState>('idle');

  useEffect(() => {
    if (!open) return;
    setDraftId(projectId);
    setDraftName(initialName);
    setDraftRoot(initialRoot);
    setDraftNote(initialNote || '');
    setDraftColor(initialColor ?? null);
    setDraftColorDirty(false);
    setIdSubmitError(null);
    setRootSubmitError(null);
    setBtnState('idle');
  }, [open, projectId, initialName, initialRoot, initialNote, initialColor]);

  const trimmedId = draftId.trim();
  const idError = trimmedId ? validateProjectId(trimmedId) : '请输入项目 ID';
  const effectiveIdError = idSubmitError || idError;

  const handleSubmit = async () => {
    const err = validateProjectId(trimmedId);
    const rootErr = !draftRoot.trim() ? '请填写项目根目录' : null;
    if (err || rootErr) {
      setIdSubmitError(err);
      setRootSubmitError(rootErr);
      return;
    }
    setBtnState('loading');
    try {
      const resp = await apiRequest<{ ok: boolean; id?: string; revision: string }>(
        `/projects/${encodeURIComponent(projectId)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            revision,
            newId: trimmedId,
            name: draftName.trim(),
            root: draftRoot.trim(),
            note: draftNote.trim() || null,
            ...(draftColorDirty ? { color: draftColor } : {}),
            ...(disabledTools !== undefined ? { disabledTools } : {}),
          }),
        },
      );
      const finalId = resp.id || trimmedId;
      setBtnState('success');
      appToast.success(finalId !== projectId ? `项目 ID 已更新为 ${finalId}` : '项目信息已更新');
      setTimeout(() => {
        setBtnState('idle');
        onOpenChange(false);
        onSaved(finalId);
      }, 240);
    } catch (e: unknown) {
      setBtnState('error');
      appToast.error('保存失败', getErrorMessage(e));
      setTimeout(() => setBtnState('idle'), 1500);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,468px)] max-w-[468px] overflow-visible rounded-[10px]">
        <DialogHeader>
          <DialogTitle>编辑项目 · {projectId}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="space-y-1.5">
            <Label required>项目 ID</Label>
            <Input
              value={draftId}
              error={Boolean(effectiveIdError)}
              onChange={(e) => {
                setDraftId(e.target.value);
                setIdSubmitError(null);
              }}
              placeholder="英文字母（不限大小写）、数字、- 或 _，如 my-app、demo-api"
              className="font-mono"
            />
            <FieldError message={effectiveIdError} />
          </div>
          <div className="space-y-1.5">
            <Label>显示名称</Label>
            <Input
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder={`选填，留空默认使用 ${trimmedId || projectId}`}
            />
          </div>
          <div className="space-y-1.5">
            <Label required>根目录</Label>
            <ProjectRootInput
              value={draftRoot}
              error={Boolean(rootSubmitError)}
              onChange={(nextRoot) => {
                setDraftRoot(nextRoot);
                setRootSubmitError(null);
              }}
              placeholder="D:/Projects/my-app"
            />
            <FieldError message={rootSubmitError} />
          </div>
          <div className="space-y-1.5">
            <Label>备注</Label>
            <Input
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              placeholder="选填，仅在界面展示，不会下发给 Agent"
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>路由色标</Label>
              <RouteColorPreviewTag
                color={draftColor || DEFAULT_ROUTE_COLOR_HEX}
                label={`项目 · ${draftName.trim() || trimmedId || projectId || '示例'}`}
              />
            </div>
            <RouteColorPicker
              value={draftColor || DEFAULT_ROUTE_COLOR_HEX}
              onChange={(hex) => {
                setDraftColor(hex);
                setDraftColorDirty(true);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <StatefulButton
            size="sm"
            state={btnState}
            loadingText="保存中"
            successText="已保存"
            errorText="重试"
            onClick={() => void handleSubmit()}
          >
            保存修改
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 项目独立接入弹窗，提供专属入口与客户端片段 */
function ProjectIsolatedAccessDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  entryUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  entryUrl: string;
}) {
  const { copied, copy, reset } = useCopyFeedback();

  useEffect(() => {
    void entryUrl;
    if (!open) {
      reset();
    }
  }, [open, entryUrl, reset]);

  const handleCopy = () => copy(entryUrl, '已复制项目独立接入地址');

  const { mcpJson: claudeJson, codexToml } = useMemo(
    () =>
      entryUrl && projectId
        ? // biome-ignore lint/suspicious/noTemplateCurlyInString: 向客户端配置片段输出环境变量占位符语法
          buildMcpConfigSnippets(entryUrl, '${ZEVAN_TOKEN}', 'env', `zevan-${projectId}`)
        : { mcpJson: '', codexToml: '' },
    [entryUrl, projectId],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,42rem)] max-w-[42rem] overflow-hidden">
        <DialogHeader>
          <DialogTitle>独立接入 · {projectName}</DialogTitle>
          <DialogDescription>
            此入口仅暴露本项目专属
            MCP（不含全局服务，也不含自动路由工具），适合需要强隔离或单独绑定本项目的客户端/脚本；常规客户端直接全局配置默认{' '}
            <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
              /gateway
            </code>{' '}
            即可自动按目录加载本项目。
          </DialogDescription>
        </DialogHeader>
        {entryUrl && (
          <div className="min-w-0 max-w-full space-y-3">
            <div
              role="button"
              tabIndex={0}
              aria-label="点击复制项目独立接入地址"
              onClick={() => void handleCopy()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handleCopy();
                }
              }}
              className="group/ep flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-[8px] border border-border bg-card-subtle px-2.5 py-1.5 transition-colors hover:border-border-strong hover:bg-surface-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
            >
              <code
                title={entryUrl}
                className="block min-w-0 flex-1 truncate font-mono text-[0.71875rem] font-medium text-foreground"
              >
                {entryUrl}
              </code>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopy();
                }}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border px-2 text-[0.6875rem] font-medium transition-colors cursor-pointer',
                  copied
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-border bg-card text-ink-2 group-hover/ep:border-border-strong hover:text-foreground',
                )}
              >
                {copied ? <Check weight="bold" className="size-3" /> : <Copy className="size-3" />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>

            <CodeSnippet
              title="Claude Code (.mcp.json)"
              language="json"
              code={claudeJson}
              copyNotice="已复制 .mcp.json 配置片段"
            />
            <CodeSnippet
              title="Codex (.codex/config.toml)"
              language="toml"
              code={codexToml}
              copyNotice="已复制 config.toml 配置片段"
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
