import { ArrowCounterClockwise, CaretDown } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { UpstreamIcon } from '@/components/upstream-icon';
import { ZevanGlyph } from '@/components/zevan-glyph';
import type {
  OverviewClientItem,
  RecentCallSummary,
  TransportKind,
  UpstreamStatus,
} from '@/lib/api';
import { formatDuration, formatDurationExactMs, getUpstreamStatusMeta } from '@/lib/format';
import { resolveProjectColorHex, resolveTokenColorHex } from '@/lib/palette';
import {
  buildLinkCurve,
  computeConcentricRingRadii,
  computeTopologyNodeGap,
  DEFAULT_FLIGHT_TIMING,
  drawConcentricRings,
  drawHubRipples,
  type FlightJobBase,
  getServerKey,
  getTopologyWirePalette,
  HUB_RIPPLE_WINDOW_SEC,
  type HubGeometry,
  IDLE_DASHED_WIRE_WIDTH,
  type Point,
  renderTopologyFlights,
  resolveTopologyWireStyle,
  stripClientScope,
  strokeTopologyWire,
  type TopologyWireStyle,
} from '@/lib/route-ripples';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface ProjectCanvasServerItem {
  // 服务原始名称
  rawName: string;
  // 服务展示名称
  name: string;
  // 服务图标标识
  icon?: string | null;
  // 传输协议类型
  transport: TransportKind;
  // 是否启用
  enabled: boolean;
  // 暴露工具数
  toolCount: number;
  // 示例或最近调用工具名
  sampleTool: string | null;
  // 最近调用耗时毫秒
  lastLatencyMs: number | null;
  // 运行状态
  status: UpstreamStatus;
}

export interface ProjectLiveFlightSignal {
  // 信号唯一标识
  seq: number;
  // 调用标识
  callId: string;
  // 客户端标识
  clientId: string;
  // 客户端名称
  clientName: string;
  // 目标服务名称
  serverName: string | null;
  // 目标工具名称
  toolName: string;
  // 是否已完成
  finished: boolean;
  // 是否成功
  ok: boolean;
  // 耗时毫秒
  durationMs: number;
  // 是否被策略拦截
  blocked?: boolean;
}

interface ProjectRouteCanvasProps {
  projectId: string;
  projectColor: string | null | undefined;
  onlineClients: OverviewClientItem[];
  boundClientIds: ReadonlySet<string>;
  projectServers: ProjectCanvasServerItem[];
  otherProjectsCount: number;
  otherUpstreamsCount: number;
  latestProjectCall: RecentCallSummary | null;
  liveFlightSignal?: ProjectLiveFlightSignal | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  onOpenUpstream?: (rawName: string) => void;
}

interface ProjectFlightJob extends FlightJobBase {
  serverName: string | null;
  // 已绑定在线客户端节点标记
  clientBound?: boolean;
  // 客户端初始绑定项目标记
  clientWasBound?: boolean;
  // 已绑定项目服务节点标记
  serverBound?: boolean;
  // 绑定服务初始启用状态
  serverWasEnabled?: boolean;
}

type ProjectHoverTarget =
  | { kind: 'client'; clientId: string }
  | { kind: 'server'; rawName: string }
  | null;

/** 渲染与总览拓扑视觉统一的项目专属路由视图卡片 */
export function ProjectRouteCanvas({
  projectId,
  projectColor,
  onlineClients,
  boundClientIds,
  projectServers,
  otherProjectsCount,
  otherUpstreamsCount,
  latestProjectCall,
  liveFlightSignal,
  expanded,
  onToggleExpanded,
  onOpenUpstream,
}: ProjectRouteCanvasProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [hoverTarget, setHoverTarget] = useState<ProjectHoverTarget>(null);
  const [reducedMotion, setReducedMotion] = useState(false);

  const vpRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hubCircleRef = useRef<HTMLDivElement | null>(null);
  const hubTagRef = useRef<HTMLDivElement | null>(null);
  const footLeftRef = useRef<HTMLSpanElement | null>(null);
  const leftEmptyRef = useRef<HTMLDivElement | null>(null);
  const rightEmptyRef = useRef<HTMLDivElement | null>(null);

  const clientCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const clientPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const clientStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const serverPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverChipRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());

  const jobsRef = useRef<ProjectFlightJob[]>([]);
  const bindWaveStartRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const prevHasBoundRef = useRef<boolean>(false);
  const prevProjectIdRef = useRef<string>(projectId);
  const lastHandledSignalSeqRef = useRef<number>(0);

  const projHex = useMemo(() => resolveProjectColorHex(projectColor), [projectColor]);

  // 将已绑定当前项目的在线客户端排在左列上方
  const sortedClients = useMemo(() => {
    const bound: OverviewClientItem[] = [];
    const isolated: OverviewClientItem[] = [];
    for (const cli of onlineClients) {
      if (boundClientIds.has(cli.id)) {
        bound.push(cli);
      } else {
        isolated.push(cli);
      }
    }
    return [...bound, ...isolated];
  }, [onlineClients, boundClientIds]);

  useEffect(() => {
    if (!hoverTarget) return;
    if (hoverTarget.kind === 'client') {
      if (!sortedClients.some((c) => c.id === hoverTarget.clientId)) {
        setHoverTarget(null);
      }
      return;
    }
    if (!projectServers.some((s) => s.rawName === hoverTarget.rawName)) {
      setHoverTarget(null);
    }
  }, [hoverTarget, sortedClients, projectServers]);

  const boundCount = useMemo(
    () => sortedClients.filter((c) => boundClientIds.has(c.id)).length,
    [sortedClients, boundClientIds],
  );
  const hasBoundClients = boundCount > 0;

  const totalExclusiveTools = useMemo(
    () => projectServers.reduce((sum, s) => sum + (s.enabled ? s.toolCount : 0), 0),
    [projectServers],
  );

  const leftGapPx = computeTopologyNodeGap(sortedClients.length);
  const rightGapPx = computeTopologyNodeGap(projectServers.length);

  const defaultFootText = latestProjectCall
    ? `${latestProjectCall.ok ? '✓' : '✕'} ${latestProjectCall.clientName} → ${latestProjectCall.serverId}__${latestProjectCall.toolName} (${formatDuration(latestProjectCall.durationMs)})`
    : '暂无最近调用';
  const defaultFootExactMs = latestProjectCall
    ? formatDurationExactMs(latestProjectCall.durationMs)
    : undefined;
  const defaultFootTitle = latestProjectCall
    ? defaultFootExactMs
      ? `${defaultFootText} · 精确耗时 ${defaultFootExactMs}`
      : defaultFootText
    : undefined;

  const stateSnapshotRef = useRef({
    isDark,
    reducedMotion,
    projectId,
    projHex,
    hasBoundClients,
    hoverTarget,
    sortedClients,
    boundClientIds,
    projectServers,
    defaultFootText,
    defaultFootTitle: defaultFootTitle ?? '',
  });
  stateSnapshotRef.current = {
    isDark,
    reducedMotion,
    projectId,
    projHex,
    hasBoundClients,
    hoverTarget,
    sortedClients,
    boundClientIds,
    projectServers,
    defaultFootText,
    defaultFootTitle: defaultFootTitle ?? '',
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const handler = (ev: MediaQueryListEvent) => setReducedMotion(ev.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // 绘制项目路由单帧画面
  const drawFrame = useCallback((now: number) => {
    const vp = vpRef.current;
    const cv = canvasRef.current;
    const hubCircle = hubCircleRef.current;
    if (!vp || !cv || !hubCircle) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const rect = vp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (cv.width !== targetW || cv.height !== targetH) {
      cv.width = targetW;
      cv.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const snap = stateSnapshotRef.current;
    const dark = snap.isDark;
    const pHex = snap.projHex;
    const wirePalette = getTopologyWirePalette(dark);
    const ringCol = dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(17, 18, 20, 0.055)';
    const errCol = dark ? '#fb7185' : '#e11d48';

    const rH = hubCircle.getBoundingClientRect();
    const hub: HubGeometry = {
      cx: rH.left + rH.width / 2 - rect.left,
      cy: rH.top + rH.height / 2 - rect.top,
      r: rH.width / 2,
    };
    const hL: Point = { x: hub.cx - hub.r, y: hub.cy };
    const hR: Point = { x: hub.cx + hub.r, y: hub.cy };

    // 按画布实际高度动态绘制不被裁切的背景同心刻度环
    drawConcentricRings(
      ctx,
      hub.cx,
      hub.cy,
      ringCol,
      computeConcentricRingRadii(
        hub.r,
        Math.min(hub.cy, rect.height - hub.cy),
        Math.min(hub.cx, rect.width - hub.cx),
        16,
      ),
    );

    const currentHover = snap.hoverTarget;
    const hoveredClient =
      currentHover?.kind === 'client'
        ? snap.sortedClients.find((c) => c.id === currentHover.clientId) || null
        : null;
    const hoveredServer =
      currentHover?.kind === 'server'
        ? snap.projectServers.find((s) => s.rawName === currentHover.rawName) || null
        : null;
    const hasHover = Boolean(hoveredClient || hoveredServer);
    const hoveredIsBound = Boolean(hoveredClient && snap.boundClientIds.has(hoveredClient.id));

    // 重置所有卡片与接线端高亮，保证默认静止态完全回归浅灰中性色
    clientCardRefs.current.forEach((el) => {
      el.style.borderColor = '';
      el.style.boxShadow = '';
    });
    clientPortRefs.current.forEach((el) => {
      el.style.borderColor = '';
      el.style.background = '';
    });
    serverCardRefs.current.forEach((el) => {
      el.style.borderColor = '';
      el.style.boxShadow = '';
    });
    serverPortRefs.current.forEach((el) => {
      el.style.borderColor = '';
      el.style.background = '';
    });
    hubCircle.style.transform = '';
    hubCircle.style.boxShadow = '';

    const highlightPort = (port: HTMLSpanElement | undefined, col: string) => {
      if (!port) return;
      port.style.borderColor = col;
      port.style.background = col;
    };

    const buildInCurve = (el: HTMLElement | null | undefined): Point[] | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return buildLinkCurve(r.right - rect.left, r.top + r.height / 2 - rect.top, hL.x, hL.y);
    };

    const buildOutCurve = (el: HTMLElement | null | undefined): Point[] | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return buildLinkCurve(hR.x, hR.y, r.left - rect.left, r.top + r.height / 2 - rect.top);
    };

    const deferredHighlightWires: Array<{ pts: Point[]; style: TopologyWireStyle }> = [];

    const drawWireLayered = (
      pts: Point[] | null,
      style: TopologyWireStyle,
      isHighlight: boolean,
    ) => {
      if (!pts || pts.length < 2) return;
      if (isHighlight) {
        deferredHighlightWires.push({ pts, style });
      } else {
        strokeTopologyWire(ctx, pts, style);
      }
    };

    // 绘制左列客户端连线，静止态浅灰，悬停关联时亮客户端色
    if (snap.sortedClients.length === 0) {
      strokeTopologyWire(ctx, buildInCurve(leftEmptyRef.current), {
        color: wirePalette.idle,
        width: IDLE_DASHED_WIRE_WIDTH,
        dashed: true,
      });
    } else {
      for (const cli of snap.sortedClients) {
        const inPts = buildInCurve(clientCardRefs.current.get(cli.id));
        const bound = snap.boundClientIds.has(cli.id);
        const cliHex = resolveTokenColorHex(cli.color, cli.name);
        const highlighted = hoveredClient
          ? hoveredClient.id === cli.id
          : hoveredServer
            ? bound && hoveredServer.enabled
            : false;
        const allowMutedHighlight = Boolean(hoveredClient && hoveredClient.id === cli.id && !bound);
        const style = resolveTopologyWireStyle({
          hasHover,
          highlighted,
          available: bound,
          dashed: !bound,
          useIdleColor: true,
          allowMutedHighlight,
          accentColor: cliHex,
          palette: wirePalette,
        });
        drawWireLayered(inPts, style, hasHover && highlighted && (bound || allowMutedHighlight));
        if (hasHover && highlighted && (bound || hoveredClient?.id === cli.id)) {
          highlightPort(clientPortRefs.current.get(cli.id), style.color);
        }
      }
    }

    // 绘制右列项目专属服务连线，静止态浅灰，悬停关联时亮项目色
    if (snap.projectServers.length === 0) {
      strokeTopologyWire(ctx, buildOutCurve(rightEmptyRef.current), {
        color: wirePalette.idle,
        width: IDLE_DASHED_WIRE_WIDTH,
        dashed: true,
      });
    } else {
      for (const srv of snap.projectServers) {
        const outPts = buildOutCurve(serverCardRefs.current.get(srv.rawName));
        const highlighted = hoveredClient
          ? hoveredIsBound && srv.enabled
          : hoveredServer
            ? hoveredServer.rawName === srv.rawName
            : false;
        const available = hoveredClient ? hoveredIsBound && srv.enabled : srv.enabled;
        const dashed = hoveredClient ? !available : !srv.enabled;
        const style = resolveTopologyWireStyle({
          hasHover,
          highlighted,
          available,
          dashed,
          accentColor: pHex,
          palette: wirePalette,
        });
        drawWireLayered(outPts, style, hasHover && highlighted && available);
        if (hasHover && highlighted && available) {
          highlightPort(serverPortRefs.current.get(srv.rawName), style.color);
        }
      }
    }

    // 悬停高亮连线统一后绘于顶层，避免汇合段被淡灰底线覆盖
    for (const item of deferredHighlightWires) {
      strokeTopologyWire(ctx, item.pts, item.style);
    }

    // 会话绑定激活时的中心单圈小幅度波纹
    if (bindWaveStartRef.current !== null) {
      const bindSec = (now - bindWaveStartRef.current) / 1000;
      if (bindSec <= HUB_RIPPLE_WINDOW_SEC) {
        drawHubRipples(ctx, hub, bindSec, pHex, hubCircle, snap.reducedMotion);
      } else {
        bindWaveStartRef.current = null;
      }
    }

    renderTopologyFlights({
      ctx,
      now,
      jobs: jobsRef.current,
      hub,
      hubCircle,
      hubTag: hubTagRef.current,
      footLog: footLeftRef.current,
      baseFootText: snap.defaultFootText,
      baseFootTitle: snap.defaultFootTitle,
      isDark: dark,
      errColor: errCol,
      reducedMotion: snap.reducedMotion,
      defaultTagColor: pHex,
      resolveBinding: (j) => {
        // call_started 早于列表刷新到达时补绑客户端节点
        if (!j.preview && !j.clientBound && !clientCardRefs.current.has(j.clientId)) {
          const baseCid = stripClientScope(j.clientId);
          const lateClient =
            snap.sortedClients.find((c) => c.id === j.clientId || c.id === baseCid) ||
            snap.sortedClients.find((c) => c.name.toLowerCase() === j.clientName.toLowerCase());
          if (lateClient && clientCardRefs.current.has(lateClient.id)) {
            j.clientId = lateClient.id;
            j.clientName = lateClient.name;
            j.clientColorHex = resolveTokenColorHex(lateClient.color, lateClient.name);
          }
        }

        const resolvedCid = j.preview
          ? clientCardRefs.current.has(j.clientId)
            ? j.clientId
            : (snap.sortedClients[0]?.id ?? null)
          : clientCardRefs.current.has(j.clientId)
            ? j.clientId
            : null;
        const cCard = resolvedCid ? clientCardRefs.current.get(resolvedCid) : undefined;
        const cPort = resolvedCid ? clientPortRefs.current.get(resolvedCid) : undefined;
        const cStat = resolvedCid ? clientStatRefs.current.get(resolvedCid) : undefined;
        const clientObj = resolvedCid
          ? snap.sortedClients.find((c) => c.id === resolvedCid)
          : undefined;

        const targetSrvName = j.preview
          ? (j.serverName ?? snap.projectServers[0]?.rawName ?? null)
          : j.serverName;
        const targetSrvObj = targetSrvName
          ? snap.projectServers.find((item) => item.rawName === targetSrvName)
          : undefined;
        const baseChipText = targetSrvObj ? targetSrvObj.sampleTool || '—' : '';
        const srvMeta = targetSrvObj
          ? getUpstreamStatusMeta(targetSrvObj.status, targetSrvObj.transport)
          : null;
        const srvErrored = targetSrvObj
          ? targetSrvObj.status === 'failed' || targetSrvObj.status === 'exited'
          : false;
        const baseStatText = !targetSrvObj
          ? undefined
          : srvErrored
            ? srvMeta?.label
            : targetSrvObj.lastLatencyMs != null
              ? formatDuration(targetSrvObj.lastLatencyMs)
              : srvMeta?.label;
        const baseStatTitle =
          targetSrvObj && !srvErrored && targetSrvObj.lastLatencyMs != null
            ? (formatDurationExactMs(targetSrvObj.lastLatencyMs) ?? '')
            : '';

        const sCard = targetSrvName ? serverCardRefs.current.get(targetSrvName) : undefined;
        const sPort = targetSrvName ? serverPortRefs.current.get(targetSrvName) : undefined;
        const sChip = targetSrvName ? serverChipRefs.current.get(targetSrvName) : undefined;
        const sStat = targetSrvName ? serverStatRefs.current.get(targetSrvName) : undefined;

        if (!j.preview) {
          if (clientObj && cCard) {
            j.clientBound = true;
            if (j.clientWasBound === undefined) {
              j.clientWasBound = snap.boundClientIds.has(clientObj.id);
            }
          }
          if (!j.blocked && targetSrvObj && sCard) {
            j.serverBound = true;
            if (j.serverWasEnabled === undefined) {
              j.serverWasEnabled = targetSrvObj.enabled;
            }
          }
        }

        const clientAlive = Boolean(clientObj);
        const clientUnboundMidFlight = Boolean(
          !j.finished && j.clientWasBound && clientObj && !snap.boundClientIds.has(clientObj.id),
        );
        const serverAlive = Boolean(targetSrvObj && (!j.serverWasEnabled || targetSrvObj.enabled));
        const disconnected =
          !j.preview &&
          ((Boolean(j.clientBound) && !clientAlive) ||
            clientUnboundMidFlight ||
            (!j.blocked && Boolean(j.serverBound) && !serverAlive));

        const inPts = j.preview ? buildInCurve(cCard ?? leftEmptyRef.current) : buildInCurve(cCard);
        const outPts = j.preview
          ? buildOutCurve(sCard ?? rightEmptyRef.current)
          : inPts
            ? buildOutCurve(sCard)
            : null;

        return {
          inPts,
          outPts,
          disconnected,
          clientCard: cCard,
          clientPort: cPort,
          clientStat: cStat,
          baseClientStatText:
            clientObj?.lastLatencyMs != null ? formatDuration(clientObj.lastLatencyMs) : '待命',
          baseClientStatTitle:
            clientObj?.lastLatencyMs != null
              ? (formatDurationExactMs(clientObj.lastLatencyMs) ?? '')
              : '',
          serverCard: sCard,
          serverPort: sPort,
          serverChip: sChip,
          serverStat: sStat,
          baseChipText,
          activeChipLabel: j.toolName,
          baseStatText,
          baseStatTitle,
          serverColorHex: pHex,
        };
      },
    });
  }, []);

  const ensureAnimationLoop = useCallback(() => {
    if (rafRef.current !== null) return;
    const step = (now: number) => {
      drawFrame(now);
      if (jobsRef.current.length > 0 || bindWaveStartRef.current !== null) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(step);
  }, [drawFrame]);

  // 切换项目时重置光束、波纹与动画句柄，避免跨项目串扰
  useEffect(() => {
    void projectId;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    jobsRef.current = [];
    bindWaveStartRef.current = null;
    prevHasBoundRef.current = stateSnapshotRef.current.hasBoundClients;
    prevProjectIdRef.current = projectId;
    setHoverTarget(null);
    if (hubTagRef.current) {
      hubTagRef.current.style.opacity = '0';
    }
    if (footLeftRef.current) {
      footLeftRef.current.textContent = stateSnapshotRef.current.defaultFootText;
      footLeftRef.current.title = stateSnapshotRef.current.defaultFootTitle;
    }
  }, [projectId]);

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      prevHasBoundRef.current = hasBoundClients;
      return;
    }
    if (hasBoundClients && !prevHasBoundRef.current && expanded) {
      bindWaveStartRef.current = performance.now();
      ensureAnimationLoop();
    }
    prevHasBoundRef.current = hasBoundClients;
  }, [projectId, hasBoundClients, expanded, ensureAnimationLoop]);

  useEffect(() => {
    if (!liveFlightSignal || liveFlightSignal.seq === lastHandledSignalSeqRef.current) return;
    lastHandledSignalSeqRef.current = liveFlightSignal.seq;
    if (!expanded) return;

    const existing = jobsRef.current.find((item) => item.id === liveFlightSignal.callId);
    if (existing && liveFlightSignal.finished) {
      existing.finished = true;
      existing.ok = liveFlightSignal.ok;
      existing.durationMs = liveFlightSignal.durationMs;
      existing.finishedElapsed = performance.now() - existing.start;
      ensureAnimationLoop();
      return;
    }
    if (existing) {
      return;
    }

    const baseCid = stripClientScope(liveFlightSignal.clientId);
    const matchedClient =
      sortedClients.find((c) => c.id === liveFlightSignal.clientId || c.id === baseCid) ||
      sortedClients.find((c) => c.name.toLowerCase() === liveFlightSignal.clientName.toLowerCase());
    const clientHex = matchedClient
      ? resolveTokenColorHex(matchedClient.color, matchedClient.name)
      : projHex;

    jobsRef.current.push({
      id: liveFlightSignal.callId,
      clientId: matchedClient?.id || liveFlightSignal.clientId,
      clientName: matchedClient?.name || liveFlightSignal.clientName,
      clientColorHex: clientHex,
      serverName: liveFlightSignal.serverName,
      serverLabel: liveFlightSignal.serverName,
      toolName: liveFlightSignal.toolName,
      start: performance.now(),
      ...DEFAULT_FLIGHT_TIMING,
      blocked: Boolean(liveFlightSignal.blocked),
      preview: false,
      finished: liveFlightSignal.finished,
      ok: liveFlightSignal.ok,
      durationMs: liveFlightSignal.durationMs,
      finishedElapsed: liveFlightSignal.finished ? 0 : null,
    });
    ensureAnimationLoop();
  }, [liveFlightSignal, expanded, sortedClients, projHex, ensureAnimationLoop]);

  useLayoutEffect(() => {
    if (!expanded) return;
    void isDark;
    void projHex;
    void hasBoundClients;
    void hoverTarget;
    void sortedClients;
    void projectServers;
    void leftGapPx;
    void rightGapPx;
    drawFrame(performance.now());
  }, [
    drawFrame,
    expanded,
    isDark,
    projHex,
    hasBoundClients,
    hoverTarget,
    sortedClients,
    projectServers,
    leftGapPx,
    rightGapPx,
  ]);

  useEffect(() => {
    if (!expanded) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      jobsRef.current = [];
      bindWaveStartRef.current = null;
      if (hubTagRef.current) {
        hubTagRef.current.style.opacity = '0';
      }
      return;
    }
    if (jobsRef.current.length > 0 || bindWaveStartRef.current !== null) {
      ensureAnimationLoop();
    }
    const vp = vpRef.current;
    let ro: ResizeObserver | null = null;
    if (vp && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        drawFrame(performance.now());
      });
      ro.observe(vp);
    }
    return () => {
      ro?.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [drawFrame, ensureAnimationLoop, expanded]);

  // 手动触发当前项目的路由回放或预览
  const handlePreviewOrReplay = () => {
    const findExactOnlineClient = (
      clientId?: string | null,
      clientName?: string | null,
    ): OverviewClientItem | null => {
      if (clientId) {
        const baseId = stripClientScope(clientId);
        const byId = sortedClients.find((c) => c.id === clientId || c.id === baseId);
        if (byId) return byId;
      }
      const lowerName = clientName?.toLowerCase();
      if (!lowerName) return null;
      return (
        sortedClients.find(
          (c) => c.name.toLowerCase() === lowerName || c.tokenId?.toLowerCase() === lowerName,
        ) ?? null
      );
    };

    const matchedReplayClient = latestProjectCall
      ? findExactOnlineClient(latestProjectCall.clientId, latestProjectCall.clientName)
      : null;
    const matchedReplayServer = latestProjectCall
      ? (projectServers.find((s) => s.rawName === latestProjectCall.serverId) ?? null)
      : null;
    const isExactReplay = Boolean(
      latestProjectCall &&
        matchedReplayClient &&
        clientCardRefs.current.has(matchedReplayClient.id) &&
        matchedReplayServer &&
        serverCardRefs.current.has(matchedReplayServer.rawName),
    );

    const targetClient = isExactReplay
      ? matchedReplayClient
      : (matchedReplayClient ??
        sortedClients.find((c) => boundClientIds.has(c.id)) ??
        sortedClients[0] ??
        null);
    const targetServer = isExactReplay
      ? matchedReplayServer
      : (matchedReplayServer ?? projectServers.find((s) => s.enabled) ?? projectServers[0] ?? null);

    if (!targetClient && !targetServer) {
      appToast.info('暂无在线客户端与专属服务', '连接客户端或添加项目服务后即可回放');
      return;
    }

    const clientColorHex = targetClient
      ? resolveTokenColorHex(targetClient.color, targetClient.name)
      : projHex;

    jobsRef.current.push({
      id: `proj-preview-${Date.now()}`,
      clientId: targetClient?.id || 'preview-client',
      clientName: isExactReplay
        ? (matchedReplayClient?.name ?? latestProjectCall?.clientName ?? 'Client')
        : (targetClient?.name ?? 'Client'),
      clientColorHex,
      serverName: targetServer?.rawName || null,
      serverLabel: targetServer?.rawName || null,
      toolName: isExactReplay
        ? (latestProjectCall?.toolName ??
          targetServer?.sampleTool ??
          `zevan__use_project("${projectId}")`)
        : (targetServer?.sampleTool ?? `zevan__use_project("${projectId}")`),
      start: performance.now(),
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: !isExactReplay,
      finished: true,
      ok: isExactReplay && latestProjectCall ? latestProjectCall.ok : true,
      durationMs:
        isExactReplay && latestProjectCall ? Math.max(12, latestProjectCall.durationMs) : 148,
      finishedElapsed: 0,
    });
    ensureAnimationLoop();
  };

  const canReplayOrPreview = sortedClients.length > 0 || projectServers.length > 0;

  const tallCanvas = Math.max(sortedClients.length, projectServers.length) >= 3;
  const hoveredClientObj =
    hoverTarget?.kind === 'client'
      ? sortedClients.find((c) => c.id === hoverTarget.clientId) || null
      : null;
  const hoveredServerObj =
    hoverTarget?.kind === 'server'
      ? projectServers.find((s) => s.rawName === hoverTarget.rawName) || null
      : null;
  const hasAnyHover = Boolean(hoveredClientObj || hoveredServerObj);
  const hoveredIsBound = Boolean(hoveredClientObj && boundClientIds.has(hoveredClientObj.id));

  return (
    <section
      className={cn(
        'rounded-[14px] border px-[18px] pt-[16px] pb-[14px] transition-colors',
        isDark
          ? 'border-white/[0.085] bg-[#131418] text-[#f3f4f6] shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_16px_38px_-16px_rgba(0,0,0,0.72)]'
          : 'border-[#111214]/[0.085] bg-white text-[#111214] shadow-[0_1px_2px_rgba(15,23,42,0.04),0_12px_30px_-18px_rgba(15,23,42,0.14)]',
      )}
    >
      {/* 顶栏标题、绑定状态、专属服务汇总与操作按钮 */}
      <header
        className={cn('flex flex-wrap items-center justify-between gap-2.5', expanded && 'mb-3')}
      >
        <div className="flex flex-wrap items-center gap-[9px]">
          <span className="text-[13.5px] font-semibold tracking-[-0.01em]">项目路由</span>
          {boundCount > 0 && (
            <span
              className={cn(
                'inline-flex items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[11px] font-medium tabular-nums',
                isDark
                  ? 'bg-[#10b981]/[0.14] text-[#34d399]'
                  : 'bg-[#059669]/[0.11] text-[#047857]',
              )}
            >
              <span
                className={cn(
                  'size-[6px] rounded-full bg-current',
                  !reducedMotion && 'animate-pulse',
                )}
              />
              {boundCount} 已绑定
            </span>
          )}
          <span
            className={cn(
              'text-[11px] font-medium tabular-nums',
              isDark ? 'text-[#8f97a8]' : 'text-[#6b7280]',
            )}
          >
            {projectServers.length} 服务 · {totalExclusiveTools} 工具
          </span>
        </div>

        <div className="flex items-center gap-2">
          {expanded && (sortedClients.length > 0 || projectServers.length > 0) && (
            <span
              className={cn(
                'hidden text-[11px] sm:inline',
                isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
              )}
            >
              悬停节点透视可达链路
            </span>
          )}
          {expanded && (
            <button
              type="button"
              disabled={!canReplayOrPreview}
              onClick={handlePreviewOrReplay}
              className={cn(
                'inline-flex h-[26px] items-center gap-1.5 rounded-[7px] border px-2.5 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
                isDark
                  ? 'border-white/[0.11] bg-[#1b1d25] text-[#f3f4f6] hover:bg-[#232631]'
                  : 'border-[#111214]/[0.11] bg-white text-[#111214] hover:bg-[#f4f4f5]',
              )}
            >
              <ArrowCounterClockwise className="size-3" />
              <span>{latestProjectCall ? '回放最近调用' : '路由预览'}</span>
            </button>
          )}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className={cn(
              'inline-flex h-[26px] items-center gap-1 rounded-[7px] border px-2.5 text-[11.5px] font-medium transition-colors cursor-pointer',
              isDark
                ? 'border-white/[0.11] bg-[#1b1d25] text-[#b0b7c6] hover:bg-[#232631] hover:text-[#f3f4f6]'
                : 'border-[#111214]/[0.11] bg-white text-[#4b505c] hover:bg-[#f4f4f5] hover:text-[#111214]',
            )}
          >
            <span>{expanded ? '收起' : '展开'}</span>
            <CaretDown
              weight="bold"
              className={cn('size-3 transition-transform duration-150', expanded && 'rotate-180')}
            />
          </button>
        </div>
      </header>

      {expanded && (
        <>
          {/* 主拓扑画布：严格对称三栏 + 圆心绝对锁死 50% / 50% */}
          <div
            ref={vpRef}
            className={cn(
              'relative flex w-full items-stretch justify-between overflow-hidden rounded-[12px] border p-5',
              tallCanvas ? 'min-h-[316px]' : 'min-h-[256px]',
              isDark
                ? 'border-white/[0.085] bg-[#171920]'
                : 'border-[#111214]/[0.085] bg-[#f8f9fa]',
            )}
          >
            <canvas
              ref={canvasRef}
              className="pointer-events-none absolute inset-0 z-[2] h-full w-full"
            />

            {/* 左列：在线客户端，与右列严格等宽对称 */}
            <div
              className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center"
              style={{ gap: `${leftGapPx}px` }}
            >
              {sortedClients.length === 0 ? (
                <div
                  ref={leftEmptyRef}
                  className={cn(
                    'relative flex h-[46px] w-full items-center justify-center gap-2 rounded-[9px] border border-dashed px-3.5 text-[12px] font-medium',
                    isDark
                      ? 'border-white/[0.12] bg-[#1b1d25]/70 text-[#8f97a8]'
                      : 'border-[#111214]/[0.12] bg-white/85 text-[#6b7280]',
                  )}
                >
                  <span className="size-[6px] shrink-0 rounded-full bg-current opacity-60" />
                  <span>暂无在线客户端</span>
                  <span
                    className={cn(
                      'pointer-events-none absolute top-1/2 right-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px]',
                      isDark
                        ? 'border-white/[0.18] bg-[#1b1d25]'
                        : 'border-[#111214]/[0.18] bg-white',
                    )}
                  />
                </div>
              ) : (
                sortedClients.map((cli) => {
                  const bound = boundClientIds.has(cli.id);
                  const cliHex = resolveTokenColorHex(cli.color, cli.name);
                  const matchedHover = hoveredClientObj
                    ? hoveredClientObj.id === cli.id
                    : hoveredServerObj
                      ? bound && hoveredServerObj.enabled
                      : true;
                  const dimmed = hasAnyHover && !matchedHover;

                  return (
                    <div
                      key={cli.id}
                      ref={(el) => {
                        if (el) clientCardRefs.current.set(cli.id, el);
                        else clientCardRefs.current.delete(cli.id);
                      }}
                      onMouseEnter={() => setHoverTarget({ kind: 'client', clientId: cli.id })}
                      onMouseLeave={() => setHoverTarget(null)}
                      className={cn(
                        'relative w-full rounded-[10px] border px-[11px] pt-[9px] pb-[8px] transition-[border-color,box-shadow,opacity] duration-180',
                        isDark
                          ? 'border-white/[0.07] bg-[#1b1d25] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] hover:border-white/[0.14]'
                          : 'border-[#111214]/[0.07] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[#111214]/[0.14]',
                        dimmed ? 'opacity-[0.28]' : !bound && 'opacity-[0.42]',
                      )}
                    >
                      <span
                        ref={(el) => {
                          if (el) clientPortRefs.current.set(cli.id, el);
                          else clientPortRefs.current.delete(cli.id);
                        }}
                        className={cn(
                          'absolute top-1/2 right-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
                          isDark
                            ? 'border-white/[0.19] bg-[#1b1d25]'
                            : 'border-[#111214]/[0.18] bg-white',
                        )}
                      />

                      {/* 主行与总览客户端卡对齐 */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <ClientAvatar
                            name={cli.name}
                            clientKind={cli.clientKind}
                            colorHex={cliHex}
                            isDark={isDark}
                            size="md"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="truncate text-[12.5px] leading-[1.2] font-semibold">
                                {cli.name}
                              </span>
                            </div>
                            <div className="mt-[3px] flex items-center justify-between gap-1 text-[10px] leading-[1.2]">
                              <span
                                className={cn(
                                  'inline-flex items-center gap-1 font-medium',
                                  bound
                                    ? isDark
                                      ? 'text-[#34d399]'
                                      : 'text-[#059669]'
                                    : isDark
                                      ? 'text-[#757e91]'
                                      : 'text-[#7d8494]',
                                )}
                              >
                                {bound && (
                                  <span className="size-[5px] shrink-0 rounded-full bg-[#10b981]" />
                                )}
                                {bound ? '已绑定' : '未绑定'}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* 虚线分隔底栏：凭据尾号与最近耗时 */}
                      <div
                        className={cn(
                          'mt-[7px] flex h-[22px] items-center justify-between gap-1.5 border-t border-dashed pt-[5px] text-[10.5px]',
                          isDark ? 'border-white/[0.085]' : 'border-[#111214]/[0.085]',
                        )}
                      >
                        <span
                          className={cn(
                            'max-w-[132px] truncate rounded-[4px] px-[6px] py-[1px] font-mono text-[10px]',
                            isDark
                              ? 'bg-white/[0.07] text-[#b0b7c6]'
                              : 'bg-[#f1f2f5] text-[#4b505c]',
                          )}
                        >
                          {cli.tokenSuffix || cli.lastTool || 'default'}
                        </span>
                        <span
                          ref={(el) => {
                            if (el) clientStatRefs.current.set(cli.id, el);
                            else clientStatRefs.current.delete(cli.id);
                          }}
                          title={
                            cli.lastLatencyMs != null
                              ? formatDurationExactMs(cli.lastLatencyMs)
                              : undefined
                          }
                          className={cn(
                            'shrink-0 whitespace-nowrap text-[10.5px] tabular-nums',
                            isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                          )}
                        >
                          {cli.lastLatencyMs != null ? formatDuration(cli.lastLatencyMs) : '待命'}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* 中心：52px Zevan Hub（圆心严格锁死画布 50% / 50%） */}
            <div className="pointer-events-none absolute top-1/2 left-1/2 z-[5] -translate-x-1/2 -translate-y-1/2">
              <div
                ref={hubTagRef}
                className={cn(
                  'absolute bottom-[calc(100%+10px)] left-1/2 whitespace-nowrap rounded-[6px] border px-2 py-[2px] font-mono text-[10.5px] font-medium tabular-nums shadow-[0_4px_12px_-4px_rgba(0,0,0,0.14)] transition-[opacity,transform,border-color,color] duration-180',
                  isDark
                    ? 'border-white/[0.19] bg-[#1b1d25] text-[#f3f4f6]'
                    : 'border-[#111214]/[0.18] bg-white text-[#111214]',
                )}
                style={{ opacity: 0, transform: 'translate(-50%, 4px) scale(0.96)' }}
              />
              <div
                ref={hubCircleRef}
                className={cn(
                  'relative grid size-[52px] place-items-center rounded-full transition-[box-shadow] duration-150',
                  isDark
                    ? 'bg-[#ffffff] text-[#111214] shadow-[0_6px_18px_-6px_rgba(0,0,0,0.42)]'
                    : 'border border-white/12 bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] text-white shadow-[0_8px_20px_-6px_rgba(17,18,20,0.3),inset_0_1px_0_rgba(255,255,255,0.18)]',
                )}
              >
                <ZevanGlyph variant={isDark ? 'monochrome' : 'gloss'} className="size-[46px]" />
              </div>
              <div className="absolute top-full left-1/2 mt-1.5 flex -translate-x-1/2 flex-col items-center whitespace-nowrap">
                <div className="text-[13px] leading-[1.15] font-bold tracking-[-0.02em]">Zevan</div>
                <div
                  className={cn(
                    'mt-[2px] font-mono text-[10.5px]',
                    isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                  )}
                >
                  /gateway
                </div>
              </div>
            </div>

            {/* 右列：直接排布本项目专属服务，与左列严格等宽对称 */}
            <div
              className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center"
              style={{ gap: `${rightGapPx}px` }}
            >
              {projectServers.length === 0 ? (
                <div
                  ref={rightEmptyRef}
                  className={cn(
                    'relative flex h-[46px] w-full items-center justify-center rounded-[9px] border border-dashed px-3.5 text-[12px] font-medium',
                    isDark
                      ? 'border-white/[0.12] bg-[#1b1d25]/70 text-[#8f97a8]'
                      : 'border-[#111214]/[0.12] bg-white/85 text-[#6b7280]',
                  )}
                >
                  <span
                    className={cn(
                      'pointer-events-none absolute top-1/2 left-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px]',
                      isDark
                        ? 'border-white/[0.18] bg-[#1b1d25]'
                        : 'border-[#111214]/[0.18] bg-white',
                    )}
                  />
                  <span>暂无专属服务</span>
                </div>
              ) : (
                projectServers.map((srv) => {
                  const sKey = getServerKey({
                    scope: projectId,
                    rawName: srv.rawName,
                    id: srv.rawName,
                  });
                  const statusMeta = getUpstreamStatusMeta(srv.status, srv.transport);
                  const isErrored = srv.status === 'failed' || srv.status === 'exited';
                  const matchedHover = hoveredClientObj
                    ? hoveredIsBound && srv.enabled
                    : hoveredServerObj
                      ? hoveredServerObj.rawName === srv.rawName
                      : true;
                  const dimmed = (hasAnyHover && !matchedHover) || !srv.enabled;

                  return (
                    <div
                      key={sKey}
                      ref={(el) => {
                        if (el) serverCardRefs.current.set(srv.rawName, el);
                        else serverCardRefs.current.delete(srv.rawName);
                      }}
                      onMouseEnter={() => setHoverTarget({ kind: 'server', rawName: srv.rawName })}
                      onMouseLeave={() => setHoverTarget(null)}
                      onClick={() => onOpenUpstream?.(srv.rawName)}
                      className={cn(
                        'relative w-full rounded-[10px] border px-[11px] pt-[9px] pb-[8px] transition-[border-color,box-shadow,opacity] duration-180',
                        onOpenUpstream && 'cursor-pointer',
                        isDark
                          ? 'border-white/[0.065] bg-[#1b1d25] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] hover:border-white/[0.14]'
                          : 'border-[#111214]/[0.068] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[#111214]/[0.14]',
                        dimmed && 'opacity-[0.28]',
                      )}
                    >
                      <span
                        ref={(el) => {
                          if (el) serverPortRefs.current.set(srv.rawName, el);
                          else serverPortRefs.current.delete(srv.rawName);
                        }}
                        className={cn(
                          'absolute top-1/2 left-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
                          isDark
                            ? 'border-white/[0.19] bg-[#1b1d25]'
                            : 'border-[#111214]/[0.18] bg-white',
                        )}
                      />

                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <UpstreamIcon icon={srv.icon} size="xs" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="truncate text-[12.5px] leading-[1.2] font-semibold">
                                {srv.name}
                              </span>
                              <span
                                className="size-[7px] shrink-0 rounded-full"
                                style={{ backgroundColor: projHex }}
                              />
                            </div>
                            <div
                              className={cn(
                                'mt-[3px] truncate text-[10.5px] leading-[1.2] tabular-nums',
                                isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                              )}
                            >
                              {srv.transport.toUpperCase()} · {srv.toolCount} 工具
                            </div>
                          </div>
                        </div>
                      </div>

                      <div
                        className={cn(
                          'mt-[7px] flex h-[22px] items-center justify-between gap-1.5 border-t border-dashed pt-[5px] text-[10.5px] tabular-nums',
                          isDark ? 'border-white/[0.085]' : 'border-[#111214]/[0.085]',
                        )}
                      >
                        <span
                          ref={(el) => {
                            if (el) serverChipRefs.current.set(srv.rawName, el);
                            else serverChipRefs.current.delete(srv.rawName);
                          }}
                          className={cn(
                            'max-w-[132px] truncate rounded-[4px] border border-transparent px-[6px] py-[1px] font-mono text-[10px] transition-colors',
                            isDark
                              ? 'bg-white/[0.07] text-[#b0b7c6]'
                              : 'bg-[#f1f2f5] text-[#4b505c]',
                          )}
                        >
                          {srv.sampleTool || '—'}
                        </span>
                        <span
                          ref={(el) => {
                            if (el) serverStatRefs.current.set(srv.rawName, el);
                            else serverStatRefs.current.delete(srv.rawName);
                          }}
                          title={
                            !isErrored && srv.lastLatencyMs != null
                              ? formatDurationExactMs(srv.lastLatencyMs)
                              : undefined
                          }
                          className={cn(
                            'shrink-0 whitespace-nowrap text-[10.5px]',
                            isErrored
                              ? isDark
                                ? 'text-[#fb7185]'
                                : 'text-[#e11d48]'
                              : isDark
                                ? 'text-[#757e91]'
                                : 'text-[#7d8494]',
                          )}
                        >
                          {isErrored
                            ? statusMeta.label
                            : srv.lastLatencyMs != null
                              ? formatDuration(srv.lastLatencyMs)
                              : statusMeta.label}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 底栏最近调用摘要与隔离项目说明 */}
          <footer
            className={cn(
              'mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-[11.5px] tabular-nums',
              isDark
                ? 'border-white/[0.085] text-[#b0b7c6]'
                : 'border-[#111214]/[0.085] text-[#4b505c]',
            )}
          >
            <div className="flex min-h-[18px] min-w-0 max-w-full flex-1 items-center gap-1.5">
              {latestProjectCall && (
                <ClientAvatar
                  name={latestProjectCall.clientName}
                  clientKind={latestProjectCall.clientKind}
                  isDark={isDark}
                  size="xs"
                />
              )}
              <span
                ref={footLeftRef}
                title={defaultFootTitle}
                className={cn(
                  'min-w-0 truncate font-mono text-[11px]',
                  !latestProjectCall && (isDark ? 'text-[#757e91]' : 'text-[#7d8494]'),
                )}
              >
                {defaultFootText}
              </span>
            </div>
            {otherProjectsCount > 0 && (
              <span
                className={cn(
                  'shrink-0 text-[10.5px]',
                  isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                )}
              >
                其余 {otherProjectsCount} 个项目（{otherUpstreamsCount} 项服务）已隔离
              </span>
            )}
          </footer>
        </>
      )}
    </section>
  );
}
