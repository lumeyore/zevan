import type { TransportKind, UpstreamHealth, UpstreamStatus } from '@/lib/api';

/** 前后端统一的严格五态健康模型 */
export type UpstreamHealthState = UpstreamHealth;

/** 健康状态统计计数 */
export interface UpstreamHealthCounts {
  running: number;
  ready: number;
  unprobed: number;
  offline: number;
  disabled: number;
}

/** 参与健康态判定的最小服务形状 */
export interface UpstreamHealthLike {
  enabled?: boolean;
  status?: UpstreamStatus | string | null;
  health?: UpstreamHealthState | string | null;
  transport?: string | null;
  managed?: boolean | null;
}

export interface UpstreamHealthMeta {
  // 五态简洁中文标签
  label: string;
  // 五态圆点样式类
  dotClass: string;
}

export interface UpstreamStatusMeta {
  // 状态徽章展示文案
  label: string;
  // 徽章语义变体
  variant: 'success' | 'warning' | 'danger' | 'secondary' | 'info';
  // 紧凑列表状态圆点配色类
  dotClass: string;
  // 悬停说明文案
  tip?: string;
}

interface UpstreamStatusSpec {
  label: string;
  variant: UpstreamStatusMeta['variant'];
  dotClass: string;
  health: UpstreamHealth;
  tip: string | ((isUnmanagedRemote: boolean) => string);
}

const SLEEPING_TIP = '进程未运行、不占内存，工具目录已就绪，调用或启动时自动唤醒';
const REMOTE_READY_TIP = '远程地址已连通并同步工具目录，不占本机进程，随时可调用';
const REMOTE_CACHED_TIP = '已缓存工具目录，不占本机进程，调用时按需连接';

/** 严格五态健康穷尽映射表 */
export const UPSTREAM_HEALTH_META: Record<UpstreamHealth, UpstreamHealthMeta> = {
  running: {
    label: '运行中',
    dotClass: 'bg-emerald-500',
  },
  ready: {
    label: '已就绪',
    dotClass: 'border-[1.8px] border-emerald-500 bg-card dark:border-emerald-400',
  },
  unprobed: {
    label: '待连接',
    dotClass: 'bg-zinc-400/75 dark:bg-zinc-500',
  },
  offline: {
    label: '离线',
    dotClass: 'bg-[#ea580c] dark:bg-orange-500',
  },
  disabled: {
    label: '已停用',
    dotClass: 'bg-zinc-300 dark:bg-zinc-600',
  },
};

/** 十一态上游展示状态穷尽映射表 */
export const UPSTREAM_STATUS_META: Record<UpstreamStatus, UpstreamStatusSpec> = {
  running: {
    label: '运行中',
    variant: 'success',
    dotClass: UPSTREAM_HEALTH_META.running.dotClass,
    health: 'running',
    tip: '进程运行中，占用内存，可直接响应调用',
  },
  ready: {
    label: '已就绪',
    variant: 'success',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    tip: REMOTE_READY_TIP,
  },
  standby: {
    label: '已休眠',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    tip: SLEEPING_TIP,
  },
  unprobed: {
    label: '待连接',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.unprobed.dotClass,
    health: 'unprobed',
    tip: '尚未连接此服务，点击「测试连接」获取工具列表',
  },
  starting: {
    label: '启动中…',
    variant: 'warning',
    dotClass: 'bg-amber-500 animate-pulse',
    health: 'ready',
    tip: '正在启动进程并等待服务就绪',
  },
  sleeping: {
    label: '已休眠',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    tip: SLEEPING_TIP,
  },
  stopping: {
    label: '停止中…',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    tip: '正在优雅停止运行实例',
  },
  stopped: {
    label: '已休眠',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    tip: SLEEPING_TIP,
  },
  failed: {
    label: '离线',
    variant: 'danger',
    dotClass: UPSTREAM_HEALTH_META.offline.dotClass,
    health: 'offline',
    tip: (isUnmanagedRemote) =>
      isUnmanagedRemote
        ? '无法连接到远程服务，请确认地址与认证配置正确'
        : '进程启动或握手失败，请检查命令、参数与环境变量配置',
  },
  exited: {
    label: '离线',
    variant: 'danger',
    dotClass: UPSTREAM_HEALTH_META.offline.dotClass,
    health: 'offline',
    tip: (isUnmanagedRemote) =>
      isUnmanagedRemote
        ? '远程连接意外断开，重新测试连接或下次调用时将尝试重连'
        : '进程异常退出，下次调用或测试连接时将重新拉起',
  },
  disabled: {
    label: '已停用',
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.disabled.dotClass,
    health: 'disabled',
    tip: '服务已停用，不会对客户端暴露工具',
  },
};

/** 校验是否为合法五态健康枚举值 */
function isUpstreamHealthState(value: unknown): value is UpstreamHealthState {
  return typeof value === 'string' && Object.hasOwn(UPSTREAM_HEALTH_META, value);
}

/** 校验是否为合法十一态展示状态枚举值 */
function isUpstreamStatus(value: unknown): value is UpstreamStatus {
  return typeof value === 'string' && Object.hasOwn(UPSTREAM_STATUS_META, value);
}

/** 按运行状态、传输协议与托管标记返回状态徽章元数据 */
export function getUpstreamStatusMeta(
  status: UpstreamStatus,
  transport?: TransportKind,
  managed?: boolean,
): UpstreamStatusMeta {
  const isUnmanagedRemote = (transport === 'http' || transport === 'sse') && !managed;
  const isStandbyRemote = status === 'standby' && isUnmanagedRemote;
  const spec =
    status === 'ready' && (transport === 'stdio' || Boolean(managed))
      ? UPSTREAM_STATUS_META.sleeping
      : isStandbyRemote
        ? UPSTREAM_STATUS_META.ready
        : UPSTREAM_STATUS_META[status];
  const tip = isStandbyRemote
    ? REMOTE_CACHED_TIP
    : typeof spec.tip === 'function'
      ? spec.tip(isUnmanagedRemote)
      : spec.tip;
  return { label: spec.label, variant: spec.variant, dotClass: spec.dotClass, tip };
}

/** 返回托管与本地进程运行时精准状态短标签 */
export function resolveRuntimeStatusLabel(status: UpstreamStatus, isDisabled: boolean): string {
  return getUpstreamStatusMeta(isDisabled ? 'disabled' : status, 'stdio', true).label;
}

/** 将服务启用状态与运行态归一化为严格互斥的五态健康模型 */
export function resolveUpstreamHealth(item: UpstreamHealthLike): UpstreamHealthState {
  if (item.enabled === false || item.status === 'disabled' || item.health === 'disabled') {
    return 'disabled';
  }
  if (isUpstreamHealthState(item.health)) {
    return item.health;
  }
  if (isUpstreamStatus(item.status)) {
    return UPSTREAM_STATUS_META[item.status].health;
  }
  return 'unprobed';
}

/** 判断服务是否处于真实离线故障态 */
export function isTrueOfflineUpstream(item: UpstreamHealthLike): boolean {
  return resolveUpstreamHealth(item) === 'offline';
}

/** 判断非托管远程服务是否处于真实离线故障态 */
export function isTrueOfflineRemoteUpstream(item: UpstreamHealthLike): boolean {
  if (item.managed) return false;
  if (item.transport !== 'http' && item.transport !== 'sse') return false;
  return isTrueOfflineUpstream(item);
}

export interface ScopedOfflineSummary {
  // 当前筛选作用域内全部离线服务数
  offlineCount: number;
  // 当前筛选作用域内可重检的非托管远程离线服务数
  recheckableRemoteCount: number;
  // 需要重检的目标作用域列表，undefined 表示全量作用域
  recheckScopes: Array<string | undefined>;
}

/** 汇总指定作用域筛选下的离线总数、可重检远程数与目标重检作用域 */
export function summarizeScopedOfflineUpstreams(
  items: ReadonlyArray<UpstreamHealthLike & { scope: string }>,
  scopeFilter: string,
): ScopedOfflineSummary {
  let offlineCount = 0;
  let recheckableRemoteCount = 0;
  const projectRemoteScopes = new Set<string>();

  for (const item of items) {
    const inScope =
      scopeFilter === 'all'
        ? true
        : scopeFilter === 'global'
          ? item.scope === 'global'
          : scopeFilter === 'project'
            ? item.scope !== 'global'
            : item.scope === scopeFilter;
    if (!inScope) continue;
    if (isTrueOfflineUpstream(item)) {
      offlineCount += 1;
    }
    if (isTrueOfflineRemoteUpstream(item)) {
      recheckableRemoteCount += 1;
      if (item.scope !== 'global') {
        projectRemoteScopes.add(item.scope);
      }
    }
  }

  let recheckScopes: Array<string | undefined> = [];
  if (recheckableRemoteCount > 0) {
    if (scopeFilter === 'all') {
      recheckScopes = [undefined];
    } else if (scopeFilter === 'project') {
      recheckScopes = Array.from(projectRemoteScopes);
    } else {
      recheckScopes = [scopeFilter];
    }
  }

  return { offlineCount, recheckableRemoteCount, recheckScopes };
}

/** 合并多次按作用域重检的返回统计 */
export function aggregateRecheckOfflineResults<
  T extends { checked: number; recovered: number; stillFailed: number },
>(results: readonly T[]): { checked: number; recovered: number; stillFailed: number } {
  return results.reduce(
    (acc, item) => ({
      checked: acc.checked + item.checked,
      recovered: acc.recovered + item.recovered,
      stillFailed: acc.stillFailed + item.stillFailed,
    }),
    { checked: 0, recovered: 0, stillFailed: 0 },
  );
}

/** 获取五态健康圆点样式 */
export function getHealthDotClass(health: UpstreamHealthState): string {
  return UPSTREAM_HEALTH_META[health].dotClass;
}

/** 获取五态健康简洁中文标签 */
export function getHealthLabel(health: UpstreamHealthState): string {
  return UPSTREAM_HEALTH_META[health].label;
}

/** 汇总列表中的五态健康分布 */
export function summarizeUpstreamHealthCounts(
  items: readonly UpstreamHealthLike[],
): UpstreamHealthCounts {
  const counts: UpstreamHealthCounts = {
    running: 0,
    ready: 0,
    unprobed: 0,
    offline: 0,
    disabled: 0,
  };
  for (const item of items) {
    const h = resolveUpstreamHealth(item);
    counts[h] += 1;
  }
  return counts;
}
