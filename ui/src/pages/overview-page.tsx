import {
  ArrowRight,
  ArrowsClockwise,
  Check,
  Copy,
  Key,
  Lightning,
  PencilSimple,
  Plus,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { Tooltip } from '@/components/motion/tooltip';
import { ProjectRootInput } from '@/components/project-root-input';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import { RouteTopology } from '@/components/route-topology';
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
import { UpstreamIcon } from '@/components/upstream-icon';
import { UpstreamSheet } from '@/components/upstream-sheet';
import { UpstreamFailureTooltipContent } from '@/components/upstream-status-badge';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  apiRequest,
  type GatewayEvent,
  type OverviewResponse,
  recheckOfflineUpstreams,
  type TestConnectionResult,
  type UpstreamDetail,
  type UpstreamStatus,
  type UpstreamSummary,
} from '@/lib/api';
import {
  formatConnectionError,
  formatTime,
  formatUpstreamEndpoint,
  getErrorMessage,
  getUpstreamStatusMeta,
} from '@/lib/format';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveProjectTagStyle,
} from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import {
  countActiveOfflineRemoteUpstreams,
  filterActiveOverviewPending,
} from '@/lib/upstream-alerts';
import { groupUpstreamsByScope } from '@/lib/upstream-groups';
import { cn } from '@/lib/utils';

const DISMISSED_PENDING_STORAGE_KEY = 'zevan_overview_dismissed_pending';
const MAX_DISMISSED_PENDING_KEYS = 200;

function getReloadErrorKey(err: string): string {
  return `reload:${err}`;
}

function getUnregisteredProjectKey(detail: string): string {
  return `unregistered:${detail}`;
}

function getUnprobedUpstreamKey(scope: string, name: string): string {
  return `unprobed:${scope}:${name}`;
}

function getFailedInstanceKey(scope: string, name: string): string {
  return `failed:${scope}:${name}`;
}

/** 读取已关闭的总览提醒集合，存储异常时返空集 */
function readDismissedPendingKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_PENDING_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === 'string' && item.length > 0),
    );
  } catch {
    return new Set();
  }
}

/** 持久化已关闭的总览提醒标识，仅保留最近条目 */
function writeDismissedPendingKeys(keys: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const list = Array.from(keys).slice(-MAX_DISMISSED_PENDING_KEYS);
    window.localStorage.setItem(DISMISSED_PENDING_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 隐私模式或存储受限时降级为内存态
  }
}

interface OverviewPageProps {
  data: OverviewResponse | null;
  upstreams: UpstreamSummary[];
  onRefresh: () => void;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onNavigateTab: (tab: NavTab, projectId?: string) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

export function OverviewPage({
  data,
  upstreams,
  onRefresh,
  onSubscribeGatewayEvent,
  onNavigateTab,
  onOpenUpstream,
}: OverviewPageProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [probeStates, setProbeStates] = useState<Record<string, ButtonState>>({});
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [togglingKeys, setTogglingKeys] = useState<Record<string, boolean>>({});
  const [ignoringProjectId, setIgnoringProjectId] = useState<string | null>(null);
  const [addSheetOpen, setAddSheetOpen] = useState(false);

  const [regModalId, setRegModalId] = useState<string | null>(null);
  const [regName, setRegName] = useState('');
  const [regRoot, setRegRoot] = useState('');
  const [regRootError, setRegRootError] = useState<string | null>(null);
  const [regNote, setRegNote] = useState('');
  const [regColor, setRegColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [regState, setRegState] = useState<ButtonState>('idle');

  const mountedRef = useRef(true);
  const probeTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const regTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const registeringRef = useRef(false);
  const togglingKeysRef = useRef<Record<string, boolean>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      registeringRef.current = false;
      for (const timer of Object.values(probeTimersRef.current)) {
        clearTimeout(timer);
      }
      probeTimersRef.current = {};
      if (regTimerRef.current) {
        clearTimeout(regTimerRef.current);
        regTimerRef.current = null;
      }
    };
  }, []);

  const { copied: entryCopied, copy: handleCopyEntry } = useCopyFeedback();
  const [dismissedPendingKeys, setDismissedPendingKeys] = useState<Set<string>>(() =>
    readDismissedPendingKeys(),
  );

  // 异常上游恢复正常且非 standby 过渡态时
  // 从已忽略集合剔除旧键
  useEffect(() => {
    if (!data) return;
    const activeFailedKeys = new Set(
      (data.pending.failedInstances || []).map((f) => getFailedInstanceKey(f.scope, f.name)),
    );
    const activeUnprobedKeys = new Set(
      (data.pending.unprobedUpstreams || []).map((u) => getUnprobedUpstreamKey(u.scope, u.name)),
    );
    const transientRemoteStandbyKeys = new Set<string>();
    for (const s of data.servers || []) {
      if (
        s.enabled &&
        (s.transport === 'http' || s.transport === 'sse') &&
        s.status === 'standby'
      ) {
        transientRemoteStandbyKeys.add(getFailedInstanceKey(s.scope, s.rawName));
      }
    }
    for (const u of upstreams) {
      if (
        u.enabled &&
        (u.transport === 'http' || u.transport === 'sse') &&
        u.status === 'standby'
      ) {
        transientRemoteStandbyKeys.add(getFailedInstanceKey(u.scope, u.name));
      }
    }

    setDismissedPendingKeys((prev) => {
      if (prev.size === 0) return prev;
      let mutated = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (key.startsWith('failed:')) {
          if (activeFailedKeys.has(key) || transientRemoteStandbyKeys.has(key)) {
            next.add(key);
          } else {
            mutated = true;
          }
        } else if (key.startsWith('unprobed:')) {
          if (activeUnprobedKeys.has(key)) {
            next.add(key);
          } else {
            mutated = true;
          }
        } else {
          next.add(key);
        }
      }
      if (!mutated) return prev;
      writeDismissedPendingKeys(next);
      return next;
    });
  }, [data, upstreams]);

  const offlineRemoteCount = useMemo(() => {
    const source = upstreams.length > 0 ? upstreams : (data?.servers ?? []);
    return countActiveOfflineRemoteUpstreams(source, data?.activeProjectIds);
  }, [upstreams, data?.servers, data?.activeProjectIds]);

  const handleRecheckOffline = async () => {
    if (recheckingOffline) return;
    setRecheckingOffline(true);
    try {
      const res = await recheckOfflineUpstreams({ activeOnly: true });
      onRefresh();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      appToast.error('重检离线服务失败', getErrorMessage(err));
    } finally {
      setRecheckingOffline(false);
    }
  };

  const handleDismissPending = (pendingKey: string) => {
    setDismissedPendingKeys((prev) => {
      if (prev.has(pendingKey)) return prev;
      const next = new Set(prev);
      next.add(pendingKey);
      writeDismissedPendingKeys(next);
      return next;
    });
  };

  const projectIds = useMemo(() => (data?.projects || []).map((p) => p.id), [data]);
  const projectMetaMap = useMemo(() => {
    const map = new Map<string, { name: string; color?: string | null }>();
    for (const p of data?.projects || []) {
      map.set(p.id, { name: p.name, color: p.color });
    }
    return map;
  }, [data?.projects]);

  const groupedUpstreams = useMemo(
    () => groupUpstreamsByScope(upstreams, 'all', projectMetaMap, projectIds),
    [upstreams, projectMetaMap, projectIds],
  );

  const activePending = useMemo(
    () => filterActiveOverviewPending(data?.pending, data?.activeProjectIds),
    [data?.pending, data?.activeProjectIds],
  );

  // 按稳定标识过滤已静音提醒，仅展示新异常
  const visibleReloadErrors = useMemo(
    () =>
      activePending.reloadErrors.filter((err) => !dismissedPendingKeys.has(getReloadErrorKey(err))),
    [activePending.reloadErrors, dismissedPendingKeys],
  );
  const visibleUnregisteredProjects = useMemo(
    () =>
      activePending.unregisteredProjects.filter(
        (item) => !dismissedPendingKeys.has(getUnregisteredProjectKey(item.detail)),
      ),
    [activePending.unregisteredProjects, dismissedPendingKeys],
  );
  const visibleUnprobedUpstreams = useMemo(
    () =>
      activePending.unprobedUpstreams.filter(
        (u) => !dismissedPendingKeys.has(getUnprobedUpstreamKey(u.scope, u.name)),
      ),
    [activePending.unprobedUpstreams, dismissedPendingKeys],
  );
  const visibleFailedInstances = useMemo(
    () =>
      activePending.failedInstances.filter(
        (f) => !dismissedPendingKeys.has(getFailedInstanceKey(f.scope, f.name)),
      ),
    [activePending.failedInstances, dismissedPendingKeys],
  );
  const visiblePendingCount =
    visibleReloadErrors.length +
    visibleUnregisteredProjects.length +
    visibleUnprobedUpstreams.length +
    visibleFailedInstances.length;

  if (!data) {
    return (
      <div className="space-y-4">
        <div className="h-[46px] animate-pulse rounded-[11px] border border-border bg-card-subtle" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.35fr_1fr]">
          <div className="h-56 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
          <div className="h-56 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
        </div>
      </div>
    );
  }

  const pending = data.pending;

  const handleQuickProbe = async (scope: string, name: string) => {
    const key = `${scope}/${name}`;
    if (probeTimersRef.current[key]) {
      clearTimeout(probeTimersRef.current[key]);
      delete probeTimersRef.current[key];
    }
    setProbeStates((prev) => ({ ...prev, [key]: 'loading' }));
    try {
      const res = await apiRequest<TestConnectionResult>('/upstreams/test', {
        method: 'POST',
        body: JSON.stringify({ scope, name }),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setProbeStates((prev) => ({ ...prev, [key]: 'success' }));
        appToast.success(`${name} 探测通过`, `已缓存 ${res.tools.length} 项工具`);
        probeTimersRef.current[key] = setTimeout(() => {
          delete probeTimersRef.current[key];
          if (!mountedRef.current) return;
          setProbeStates((prev) => ({ ...prev, [key]: 'idle' }));
          onRefresh();
        }, 600);
      } else {
        setProbeStates((prev) => ({ ...prev, [key]: 'error' }));
        appToast.error(`${name} 探测失败`, formatConnectionError(res.error).summary);
        probeTimersRef.current[key] = setTimeout(() => {
          delete probeTimersRef.current[key];
          if (!mountedRef.current) return;
          setProbeStates((prev) => ({ ...prev, [key]: 'idle' }));
        }, 1800);
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setProbeStates((prev) => ({ ...prev, [key]: 'error' }));
      appToast.error('探测请求异常', getErrorMessage(err));
      probeTimersRef.current[key] = setTimeout(() => {
        delete probeTimersRef.current[key];
        if (!mountedRef.current) return;
        setProbeStates((prev) => ({ ...prev, [key]: 'idle' }));
      }, 1800);
    }
  };

  const handleToggleUpstream = async (u: UpstreamSummary, nextEnabled: boolean) => {
    const key = `${u.scope}/${u.name}`;
    if (togglingKeysRef.current[key]) return;
    togglingKeysRef.current[key] = true;
    setTogglingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      const detail = await apiRequest<UpstreamDetail>(
        `/upstreams/${encodeURIComponent(u.scope)}/${encodeURIComponent(u.name)}`,
      );
      await apiRequest(`/upstreams/${encodeURIComponent(u.scope)}/${encodeURIComponent(u.name)}`, {
        method: 'PUT',
        body: JSON.stringify({
          revision: detail.revision,
          definition: {
            ...detail.definition,
            enabled: nextEnabled,
          },
        }),
      });
      if (!mountedRef.current) return;
      appToast.success(nextEnabled ? `已启用 ${u.title || u.name}` : `已停用 ${u.title || u.name}`);
      onRefresh();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('切换服务状态失败', getErrorMessage(err));
      }
    } finally {
      delete togglingKeysRef.current[key];
      if (mountedRef.current) {
        setTogglingKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const handleQuickRegisterProject = async () => {
    if (!regModalId || registeringRef.current || regState === 'loading' || regState === 'success') {
      return;
    }
    if (!regRoot.trim()) {
      setRegRootError('请填写项目根目录路径');
      return;
    }
    if (regTimerRef.current) {
      clearTimeout(regTimerRef.current);
      regTimerRef.current = null;
    }
    registeringRef.current = true;
    setRegRootError(null);
    setRegState('loading');
    const targetId = regModalId;
    try {
      await apiRequest('/projects', {
        method: 'POST',
        body: JSON.stringify({
          id: targetId,
          name: regName.trim(),
          root: regRoot.trim(),
          note: regNote.trim() || null,
          color: regColor,
        }),
      });
      if (!mountedRef.current) return;
      setRegState('success');
      appToast.success(`已添加项目 ${targetId}`);
      regTimerRef.current = setTimeout(() => {
        regTimerRef.current = null;
        registeringRef.current = false;
        if (!mountedRef.current) return;
        setRegState('idle');
        setRegModalId(null);
        setRegNote('');
        onRefresh();
        onNavigateTab('projects', targetId);
      }, 450);
    } catch (err: unknown) {
      registeringRef.current = false;
      if (!mountedRef.current) return;
      setRegState('error');
      appToast.error('登记失败', getErrorMessage(err));
      regTimerRef.current = setTimeout(() => {
        regTimerRef.current = null;
        if (mountedRef.current) setRegState('idle');
      }, 1500);
    }
  };

  const projectToolTotal = (toolsByAgent: Record<string, number>) => {
    const vals = Object.values(toolsByAgent || {});
    return vals.length > 0 ? Math.max(...vals) : 0;
  };

  // 首次空态：0 上游居中展示并附 3 步指引条
  if (upstreams.length === 0) {
    return (
      <div className="flex flex-1 flex-col">
        {visiblePendingCount > 0 && <div className="mb-4">{renderPendingStrip()}</div>}

        <div className="flex flex-1 flex-col items-center justify-center">
          <div className="w-full max-w-[36rem] space-y-4">
            <div className="rounded-[16px] border border-border bg-card-subtle px-7 py-8 text-center">
              <div className="mx-auto mb-4 grid size-[3.25rem] place-items-center rounded-[12px] bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] shadow-[0_10px_24px_-6px_rgba(17,18,20,0.24),inset_0_0_0_1px_rgba(255,255,255,0.12),inset_0_1px_0_rgba(255,255,255,0.18)] dark:bg-none dark:bg-[#ffffff] dark:shadow-[0_8px_22px_-6px_rgba(0,0,0,0.45)]">
                <ZevanGlyph variant="adaptive" className="size-full" />
              </div>
              <h2 className="text-balance text-[1rem] font-semibold text-foreground">
                接入你的第一个 MCP 服务
              </h2>
              <p className="mx-auto mt-2 mb-5 text-pretty text-[0.8125rem] leading-relaxed text-ink-2">
                统一入口{' '}
                <button
                  type="button"
                  onClick={() => void copyWithToast(data.mcpBaseUrl, '已复制统一 MCP 网关地址')}
                  className="mx-0.5 inline-flex items-center rounded-[6px] border border-border bg-card px-2 py-0.5 font-mono text-[0.71875rem] text-foreground transition-colors hover:border-border-strong cursor-pointer"
                >
                  {data.mcpBaseUrl}
                </button>
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <Button size="default" onClick={() => onNavigateTab('import')}>
                  扫描本机配置
                </Button>
                <Button size="default" variant="outline" onClick={() => setAddSheetOpen(true)}>
                  添加 MCP 服务
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {[
                { step: '01', title: '扫描配置', desc: '只读导入现有清单' },
                { step: '02', title: '按项目分配', desc: '项目独立隔离，专属入口互不干扰' },
                { step: '03', title: '统一接入', desc: '单一入口自动管理' },
              ].map((item) => (
                <div
                  key={item.step}
                  className="rounded-[11px] border border-border bg-card px-3.5 py-3 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex size-5 items-center justify-center rounded-[6px] bg-secondary text-[0.6875rem] font-semibold tabular-nums text-foreground">
                      {item.step}
                    </span>
                    <span className="text-[0.78125rem] font-semibold text-foreground">
                      {item.title}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.71875rem] leading-snug text-ink-2">{item.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        <UpstreamSheet
          open={addSheetOpen}
          onOpenChange={setAddSheetOpen}
          detail={null}
          defaultScope="global"
          projects={projectIds}
          onSaved={onRefresh}
        />
        {renderRegisterDialog()}
      </div>
    );
  }

  const enabledUpstreams = upstreams.filter((u) => u.enabled);
  const totalExposedTools = enabledUpstreams.reduce((acc, u) => acc + u.exposedTools, 0);
  const entryUrlButtonClass = (copied: boolean) =>
    cn(
      'group inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-[3px] font-mono text-[0.71875rem] transition-colors cursor-pointer',
      copied
        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
        : 'border-border bg-card text-foreground hover:border-border-strong',
    );

  return (
    <div className="space-y-4">
      {/* 顶部一体化总览摘要条 */}
      <section className="flex min-h-[46px] flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[11px] border border-border bg-card-subtle px-3.5 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <h2 className="shrink-0 text-[0.8125rem] font-semibold tabular-nums text-foreground">
            {enabledUpstreams.length} 服务已启用 · {totalExposedTools} 工具
          </h2>
          <span
            aria-hidden="true"
            className="hidden h-3.5 w-px shrink-0 bg-border sm:inline-block"
          />
          <div className="inline-flex min-w-0 items-center gap-1.5 text-[0.75rem] text-ink-2">
            <span className="inline-flex shrink-0 items-center gap-1">
              <span>网关地址</span>
              <InfoTooltip
                ariaLabel="网关地址自动路由说明"
                side="bottom"
                content="默认支持自动项目路由：全局配置此入口即可按当前打开的项目目录按需加载项目专属 MCP。"
              />
            </span>
            <button
              type="button"
              onClick={() => void handleCopyEntry(data.mcpBaseUrl, '已复制统一 MCP 网关地址')}
              className={entryUrlButtonClass(entryCopied)}
            >
              <span className="truncate">{data.mcpBaseUrl}</span>
              {entryCopied ? (
                <Check
                  weight="bold"
                  className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400"
                />
              ) : (
                <Copy className="size-3 shrink-0 text-ink-3 transition-colors group-hover:text-foreground" />
              )}
            </button>
          </div>
          {data.onlineSessions > 0 && (
            <>
              <span
                aria-hidden="true"
                className="hidden h-3.5 w-px shrink-0 bg-border sm:inline-block"
              />
              <span className="shrink-0 text-[0.75rem] tabular-nums text-ink-3">
                {data.onlineSessions} 活跃会话
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {(offlineRemoteCount > 0 || recheckingOffline) && (
            <Button
              size="xs"
              variant="outline"
              disabled={recheckingOffline}
              onClick={() => void handleRecheckOffline()}
            >
              <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
              <span className="tabular-nums">
                {recheckingOffline ? '重检中…' : `重检离线服务 (${offlineRemoteCount})`}
              </span>
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => onNavigateTab('tokens')}>
            <Key className="size-3" />
            访问令牌
          </Button>
          <Button size="xs" variant="outline" onClick={() => onNavigateTab('import')}>
            导入配置
          </Button>
          <Button size="xs" onClick={() => setAddSheetOpen(true)}>
            <Plus weight="bold" className="size-3" />
            添加服务
          </Button>
        </div>
      </section>

      {/* 存在未关闭异常或未登记项目时显示待处理条 */}
      {visiblePendingCount > 0 && renderPendingStrip()}

      {/* 实时路由画布 */}
      <RouteTopology
        clients={data.activeClients || []}
        servers={data.servers || []}
        upstreams={upstreams}
        projects={data.projects || []}
        entryTokens={data.entryTokens || []}
        recentCall={data.recentCall}
        onRefresh={onRefresh}
        onSubscribeGatewayEvent={onSubscribeGatewayEvent}
        onNavigateTab={onNavigateTab}
        onOpenUpstream={onOpenUpstream}
      />

      {/* 非对称双栏桌面 Bento */}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[1.35fr_1fr]">
        {/* 左栏：托管服务 */}
        <section className="overflow-hidden rounded-[11px] border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-[15px] py-3">
            <span className="text-[0.78125rem] font-semibold text-foreground">托管服务</span>
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              {enabledUpstreams.length} / {upstreams.length} 启用
            </span>
          </div>

          <div>
            {groupedUpstreams.map((group, groupIndex) => (
              <div
                key={group.key}
                data-scope-group={group.scope}
                className={cn(groupIndex > 0 && 'border-t border-border/70')}
              >
                {group.showHeader && (
                  <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1 select-none">
                    <span
                      className={cn(
                        'inline-flex min-w-0 items-center gap-1.5 text-[0.6875rem] font-semibold',
                        group.isProject ? 'text-ink-2' : 'text-ink-3',
                      )}
                    >
                      {group.isProject && (
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: group.colorHex }}
                        />
                      )}
                      <span className="truncate">{group.label}</span>
                    </span>
                    <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                      {group.items.length}
                    </span>
                  </div>
                )}

                {group.items.map((u, itemIndex) => {
                  const key = `${u.scope}/${u.name}`;
                  const endpoint = formatUpstreamEndpoint({
                    transport: u.transport,
                    command: u.definition.command,
                    args: u.definition.args,
                    url: u.definition.url,
                  });
                  const failureItem = pending.failedInstances?.find(
                    (f) => f.scope === u.scope && f.name === u.name,
                  );
                  const isOnline = u.enabled && (u.status === 'running' || u.status === 'ready');
                  const isErrorState =
                    u.enabled && (u.status === 'failed' || u.status === 'exited');
                  const isRemote = u.transport === 'http' || u.transport === 'sse';
                  const errorTip = failureItem ? (
                    <UpstreamFailureTooltipContent failure={failureItem} />
                  ) : (
                    getUpstreamStatusMeta(u.status, u.transport).tip
                  );

                  return (
                    <ContextMenu key={key}>
                      <ContextMenuTrigger>
                        <div
                          onClick={() => onOpenUpstream(u.scope, u.name)}
                          className={cn(
                            'flex items-center justify-between gap-3 px-4 py-[7px] transition-colors hover:bg-card-subtle cursor-pointer',
                            itemIndex > 0 && 'border-t border-border/50',
                            !u.enabled && 'opacity-55',
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <UpstreamIcon
                              icon={u.icon ?? u.definition.icon}
                              size="xs"
                              className="size-6 rounded-[6px]"
                            />
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[0.8125rem] font-semibold leading-snug text-foreground">
                                {u.title || u.name}
                              </span>
                              {isOnline && (
                                <span
                                  role="img"
                                  title="在线"
                                  aria-label="在线"
                                  className="size-[6px] shrink-0 rounded-full bg-status"
                                />
                              )}
                              {isErrorState && (
                                <Tooltip content={errorTip} side="top" sideOffset={6}>
                                  <span
                                    onClick={(e) => e.stopPropagation()}
                                    className="shrink-0 rounded-[5px] border border-destructive/25 bg-destructive/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-destructive cursor-help"
                                  >
                                    {isRemote ? '离线' : '异常'}
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-3">
                            <span className="text-[0.71875rem] tabular-nums text-ink-3">
                              {u.exposedTools} 工具
                            </span>
                            <div className="flex items-center" onClick={(e) => e.stopPropagation()}>
                              <DesktopSwitch
                                checked={u.enabled}
                                disabled={Boolean(togglingKeys[key])}
                                onCheckedChange={(checked) => void handleToggleUpstream(u, checked)}
                                ariaLabel={`切换 ${u.title || u.name}`}
                              />
                            </div>
                          </div>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuLabel>{u.title || u.name}</ContextMenuLabel>
                        <ContextMenuItem onSelect={() => onOpenUpstream(u.scope, u.name)}>
                          <PencilSimple className="size-3.5" />
                          查看详情与工具列表
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => void handleQuickProbe(u.scope, u.name)}>
                          <Lightning weight="regular" className="size-3.5" />
                          立即测试连接
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          disabled={!endpoint}
                          onSelect={() => void copyWithToast(endpoint, '已复制服务连接端点')}
                        >
                          <Copy className="size-3.5" />
                          复制连接端点
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
              </div>
            ))}
          </div>
        </section>

        {/* 右栏：项目视图 */}
        <section className="overflow-hidden rounded-[11px] border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-[15px] py-3">
            <span className="text-[0.78125rem] font-semibold text-foreground">项目视图</span>
            <button
              type="button"
              onClick={() => onNavigateTab('projects')}
              className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-3 transition-colors hover:text-foreground cursor-pointer"
            >
              <span>管理</span>
              <ArrowRight className="size-3" />
            </button>
          </div>

          <div className="divide-y divide-border">
            {data.projects.map((proj) => {
              const trimmedNote = proj.note?.trim() || '';
              const tagStyle = resolveProjectTagStyle(proj.color, isDark);
              return (
                <div
                  key={proj.id}
                  onClick={() => onNavigateTab('projects', proj.id)}
                  className="flex items-center justify-between gap-3 px-[15px] py-[11px] transition-colors hover:bg-card-subtle cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: tagStyle.hex }}
                      />
                      <span
                        className={cn(
                          'truncate text-[0.8125rem] font-semibold text-foreground',
                          trimmedNote && 'shrink-0 max-w-[45%]',
                        )}
                      >
                        {proj.name}
                      </span>
                      <span
                        className="shrink-0 rounded-[5px] border px-1.5 py-[1px] text-[0.65625rem] font-medium"
                        style={{
                          backgroundColor: tagStyle.backgroundColor,
                          borderColor: tagStyle.borderColor,
                          color: tagStyle.color,
                        }}
                      >
                        {proj.id}
                      </span>
                      {trimmedNote && (
                        <>
                          <span className="shrink-0 text-[0.6875rem] text-ink-3/70">·</span>
                          <span
                            title={trimmedNote}
                            className="min-w-0 truncate text-[0.71875rem] text-ink-2"
                          >
                            <span className="text-ink-3">备注：</span>
                            {trimmedNote}
                          </span>
                        </>
                      )}
                    </div>
                    <div
                      title={proj.root}
                      className="mt-0.5 truncate font-mono text-[0.6875rem] text-ink-3"
                    >
                      {proj.root}
                    </div>
                  </div>
                  <span className="shrink-0 text-[0.75rem] font-medium tabular-nums text-ink-2">
                    {proj.toolCount ?? projectToolTotal(proj.toolsByAgent)} 工具
                  </span>
                </div>
              );
            })}

            {data.projects.length === 0 && (
              <div className="flex items-center justify-between px-[15px] py-3.5 text-[0.75rem] text-ink-3">
                <span>暂未添加独立项目</span>
                <Button size="xs" variant="outline" onClick={() => onNavigateTab('projects')}>
                  添加项目
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>

      <UpstreamSheet
        open={addSheetOpen}
        onOpenChange={setAddSheetOpen}
        detail={null}
        defaultScope="global"
        projects={projectIds}
        onSaved={onRefresh}
      />
      {renderRegisterDialog()}
    </div>
  );

  function renderDismissButton(pendingKey: string, tone: 'default' | 'destructive' = 'default') {
    return (
      <Tooltip content="关闭提醒" side="top" sideOffset={6}>
        <button
          type="button"
          aria-label="关闭提醒"
          onClick={() => handleDismissPending(pendingKey)}
          className={cn(
            'press inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
            tone === 'destructive'
              ? 'text-destructive/75 hover:bg-destructive/12 hover:text-destructive'
              : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
          )}
        >
          <X className="size-3.5" />
        </button>
      </Tooltip>
    );
  }

  function renderPendingStrip() {
    return (
      <section className="divide-y divide-border overflow-hidden rounded-[11px] border border-amber-500/25 bg-card">
        {visibleReloadErrors.map((err) => (
          <div
            key={`re-${err}`}
            className="flex items-center justify-between gap-3 bg-destructive/5 px-4 py-2.5 text-[0.75rem] text-destructive"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <XCircle weight="fill" className="size-4 shrink-0" />
              <Tooltip
                content={
                  <div className="break-all font-mono text-[0.6875rem]">
                    配置热加载校验失败（已保留旧配置运行）：{err}
                  </div>
                }
                side="bottom"
                align="start"
                sideOffset={6}
              >
                <span className="min-w-0 truncate cursor-help">
                  配置热加载校验失败（已保留旧配置运行）：{err}
                </span>
              </Tooltip>
            </div>
            {renderDismissButton(getReloadErrorKey(err), 'destructive')}
          </div>
        ))}

        {visibleUnregisteredProjects.map((item) => (
          <div
            key={`up-${item.detail}`}
            className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant="warning" dot className="shrink-0">
                未登记项目
              </Badge>
              <span className="truncate font-semibold text-foreground">{item.detail}</span>
              <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                拦截 {item.count} 次 · {formatTime(item.lastTs)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                onClick={() => {
                  setRegModalId(item.detail);
                  setRegName('');
                  setRegRoot('');
                  setRegRootError(null);
                  setRegNote('');
                  setRegColor(nextAvailableRouteColor((data?.projects || []).map((p) => p.color)));
                }}
              >
                <Plus weight="bold" className="size-3" />
                一键添加
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={ignoringProjectId === item.detail}
                onClick={async () => {
                  if (ignoringProjectId) return;
                  setIgnoringProjectId(item.detail);
                  try {
                    await apiRequest('/rejected/clear', {
                      method: 'POST',
                      body: JSON.stringify({ kind: 'unregistered_project', detail: item.detail }),
                    });
                    appToast.neutral(`已忽略未登记项目 ${item.detail}`);
                    onRefresh();
                  } catch (err: unknown) {
                    appToast.error('忽略未登记项目失败', getErrorMessage(err));
                  } finally {
                    setIgnoringProjectId(null);
                  }
                }}
              >
                忽略
              </Button>
              {renderDismissButton(getUnregisteredProjectKey(item.detail))}
            </div>
          </div>
        ))}

        {visibleUnprobedUpstreams.map((u) => {
          const k = `${u.scope}/${u.name}`;
          const unprobedMeta = getUpstreamStatusMeta('unprobed');
          return (
            <div
              key={`pr-${k}`}
              className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Badge variant={unprobedMeta.variant} dot className="shrink-0">
                  {unprobedMeta.label}
                </Badge>
                <span className="truncate font-semibold text-foreground">{u.name}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <StatefulButton
                  variant="outline"
                  size="sm"
                  state={probeStates[k] || 'idle'}
                  loadingText="探测中"
                  successText="已就绪"
                  errorText="失败"
                  icon={<Lightning weight="regular" className="size-3.5" />}
                  onClick={() => void handleQuickProbe(u.scope, u.name)}
                  className="h-6.5 rounded-[7px] px-2.5 text-[0.71875rem]"
                >
                  立即测试
                </StatefulButton>
                {renderDismissButton(getUnprobedUpstreamKey(u.scope, u.name))}
              </div>
            </div>
          );
        })}

        {visibleFailedInstances.map((f) => {
          const statusKey: UpstreamStatus = f.kind === 'exited' ? 'exited' : 'failed';
          const transport =
            f.transport ??
            upstreams.find((u) => u.scope === f.scope && u.name === f.name)?.transport;
          const failMeta = getUpstreamStatusMeta(statusKey, transport);
          const failInfo = formatConnectionError(f.message);
          return (
            <div
              key={`fl-${f.scope}-${f.name}`}
              className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Badge variant={failMeta.variant} dot className="shrink-0">
                  {failMeta.label}
                </Badge>
                <span className="shrink-0 font-semibold text-foreground">{f.name}</span>
                <Tooltip
                  content={<UpstreamFailureTooltipContent failure={f} />}
                  side="bottom"
                  align="start"
                  sideOffset={6}
                >
                  <span className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-3 cursor-help">
                    {failInfo.summary}
                  </span>
                </Tooltip>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="xs" onClick={() => onOpenUpstream(f.scope, f.name)}>
                  排查详情 <ArrowRight className="size-3" />
                </Button>
                {renderDismissButton(getFailedInstanceKey(f.scope, f.name))}
              </div>
            </div>
          );
        })}
      </section>
    );
  }

  function renderRegisterDialog() {
    return (
      <Dialog
        open={Boolean(regModalId)}
        onOpenChange={(o) => {
          if (!o) {
            if (regTimerRef.current) {
              clearTimeout(regTimerRef.current);
              regTimerRef.current = null;
            }
            registeringRef.current = false;
            setRegState('idle');
            setRegModalId(null);
          }
        }}
      >
        <DialogContent className="w-[min(92vw,468px)] max-w-[468px] overflow-visible rounded-[10px]">
          <DialogHeader>
            <DialogTitle>添加项目 · {regModalId}</DialogTitle>
            <DialogDescription>
              保存至 <code className="font-mono">projects/{regModalId}.json</code>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="space-y-1.5">
              <Label>显示名称</Label>
              <Input
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                placeholder={`选填，留空默认使用 ${regModalId || '项目 ID'}`}
              />
            </div>
            <div className="space-y-1.5">
              <Label required>项目根目录</Label>
              <ProjectRootInput
                value={regRoot}
                error={Boolean(regRootError)}
                onChange={(nextRoot) => {
                  setRegRoot(nextRoot);
                  if (regRootError) setRegRootError(null);
                }}
                placeholder="如 D:/Projects/my-app"
              />
              <FieldError message={regRootError} />
            </div>
            <div className="space-y-1.5">
              <Label>备注</Label>
              <Input
                value={regNote}
                onChange={(e) => setRegNote(e.target.value)}
                placeholder="选填，仅在界面展示，不会下发给 Agent"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label>路由色标</Label>
                <RouteColorPreviewTag
                  color={regColor}
                  label={`项目 · ${regName.trim() || regModalId || '示例'}`}
                />
              </div>
              <RouteColorPicker value={regColor} onChange={setRegColor} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRegModalId(null)}>
              取消
            </Button>
            <StatefulButton
              size="sm"
              state={regState}
              loadingText="添加中"
              successText="已添加"
              errorText="重试"
              onClick={() => void handleQuickRegisterProject()}
            >
              保存并进入项目
            </StatefulButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
}
