import { ArrowCounterClockwise, Plus } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import { Button } from '@/components/ui/button';
import { UpstreamIcon } from '@/components/upstream-icon';
import { ZevanGlyph } from '@/components/zevan-glyph';
import {
  type GatewayEvent,
  type OverviewClientItem,
  type RecentCallSummary,
  subscribeGatewayEvents,
  type UpstreamStatus,
} from '@/lib/api';
import { clearFlightSlotText } from '@/lib/flight-slot';
import { formatDuration, formatDurationExactMs } from '@/lib/format';
import { resolveProjectColorHex, resolveTokenColorHex } from '@/lib/palette';
import type { ProjectCanvasServerItem } from '@/lib/project-helpers';
import {
  computeTopologyNodeGap,
  DEFAULT_FLIGHT_TIMING,
  drawConcentricRings,
  drawHubRipples,
  extractClientScopeProject,
  type FlightJobBase,
  getServerKey,
  getTopologyWirePalette,
  HUB_RIPPLE_WINDOW_SEC,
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
import {
  createStyledDomTracker,
  measureProjectCanvasLayout,
  type ProjectLayoutCache,
  pruneExpiredFlightJobs,
  resetStyledDomNodes,
} from '@/lib/topology-layout';
import {
  getUpstreamStatusMeta,
  isTrueOfflineUpstream,
  resolveUpstreamHealth,
} from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export type { ProjectCanvasServerItem };

export interface ProjectRouteCanvasProps {
  projectId: string;
  projectColor: string | null | undefined;
  onlineClients: OverviewClientItem[];
  boundClientIds: ReadonlySet<string>;
  projectServers: ProjectCanvasServerItem[];
  otherProjectsCount: number;
  otherUpstreamsCount: number;
  latestProjectCall: RecentCallSummary | null;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onOpenUpstream?: (rawName: string) => void;
  onAddUpstream?: () => void;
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

/** 生成项目路由画布右侧服务节点的单行精简状态文案 */
export function formatProjectCanvasServerStatus(srv: ProjectCanvasServerItem): string {
  const health = resolveUpstreamHealth(srv);
  if (health === 'disabled') return '已停用';
  if (health === 'unprobed') return '待连接';
  if (health === 'offline') return '离线';
  const statusMeta = getUpstreamStatusMeta(srv.status, srv.transport, srv.managed);
  return `${srv.toolCount} 工具 · ${srv.lastLatencyMs != null ? formatDuration(srv.lastLatencyMs) : statusMeta.label}`;
}

/** 渲染项目专属全宽实时路由画布 */
export function ProjectRouteCanvas({
  projectId,
  projectColor,
  onlineClients,
  boundClientIds,
  projectServers,
  otherProjectsCount,
  otherUpstreamsCount,
  latestProjectCall,
  onSubscribeGatewayEvent,
  onOpenUpstream,
  onAddUpstream,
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

  const clientCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const clientPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const clientStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const serverPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());

  const jobsRef = useRef<ProjectFlightJob[]>([]);
  const bindWaveStartRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const prevHasBoundRef = useRef<boolean>(false);
  const prevProjectIdRef = useRef<string>(projectId);
  const layoutCacheRef = useRef<ProjectLayoutCache | null>(null);
  const styledNodesRef = useRef(createStyledDomTracker());

  const projHex = useMemo(() => resolveProjectColorHex(projectColor), [projectColor]);

  // 仅展示真实绑定至当前项目的在线客户端，过滤无关全局或其他项目会话
  const boundClients = useMemo(
    () => onlineClients.filter((cli) => boundClientIds.has(cli.id)),
    [onlineClients, boundClientIds],
  );

  const hasServers = projectServers.length > 0;
  const hasEnabledServers = useMemo(
    () => projectServers.some((srv) => srv.enabled),
    [projectServers],
  );

  useEffect(() => {
    if (!hoverTarget) return;
    if (hoverTarget.kind === 'client') {
      if (!boundClients.some((c) => c.id === hoverTarget.clientId)) {
        setHoverTarget(null);
      }
      return;
    }
    if (!projectServers.some((s) => s.rawName === hoverTarget.rawName)) {
      setHoverTarget(null);
    }
  }, [hoverTarget, boundClients, projectServers]);

  const boundCount = boundClients.length;
  const hasBoundClients = boundCount > 0;

  const totalExclusiveTools = useMemo(
    () => projectServers.reduce((sum, s) => sum + (s.enabled ? s.toolCount : 0), 0),
    [projectServers],
  );
  const hasOnlyUnprobedEnabled = useMemo(() => {
    const enabled = projectServers.filter((s) => s.enabled);
    return (
      enabled.length > 0 &&
      totalExclusiveTools === 0 &&
      enabled.some((s) => resolveUpstreamHealth(s) === 'unprobed')
    );
  }, [projectServers, totalExclusiveTools]);

  const leftGapPx = computeTopologyNodeGap(boundClients.length);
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
    boundClients,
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
    boundClients,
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

  // 批量读取画布与节点坐标并缓存曲线，避免 60fps 帧内触发布局回流
  const measureLayout = useCallback((): ProjectLayoutCache | null => {
    const cache = measureProjectCanvasLayout({
      vp: vpRef.current,
      canvas: canvasRef.current,
      hubCircle: hubCircleRef.current,
      leftEmpty: leftEmptyRef.current,
      clientCards: clientCardRefs.current,
      serverCards: serverCardRefs.current,
    });
    layoutCacheRef.current = cache;
    return cache;
  }, []);

  // 绘制项目路由单帧画面（消费布局缓存，60fps 零 DOM 布局读取）
  const drawFrame = useCallback(
    (now: number): boolean => {
      const snap = stateSnapshotRef.current;
      const cv = canvasRef.current;
      const hubCircle = hubCircleRef.current;
      const isHidden = typeof document !== 'undefined' && document.hidden;
      const layout = !isHidden ? (layoutCacheRef.current ?? measureLayout()) : null;
      if (isHidden || !cv || !hubCircle || !layout) {
        pruneExpiredFlightJobs(jobsRef.current, now, snap.reducedMotion);
        if (
          bindWaveStartRef.current !== null &&
          (now - bindWaveStartRef.current) / 1000 > HUB_RIPPLE_WINDOW_SEC
        ) {
          bindWaveStartRef.current = null;
        }
        return false;
      }
      const ctx = cv.getContext('2d');
      if (!ctx) {
        pruneExpiredFlightJobs(jobsRef.current, now, snap.reducedMotion);
        return false;
      }

      ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
      ctx.clearRect(0, 0, layout.width, layout.height);

      const dark = snap.isDark;
      const pHex = snap.projHex;
      const wirePalette = getTopologyWirePalette(dark);
      const ringCol = dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(17, 18, 20, 0.055)';
      const errCol = dark ? '#fb7185' : '#e11d48';
      const { hub } = layout;

      drawConcentricRings(ctx, hub.cx, hub.cy, ringCol, layout.ringRadii);

      const currentHover = snap.hoverTarget;
      const hoveredClient =
        currentHover?.kind === 'client'
          ? snap.boundClients.find((c) => c.id === currentHover.clientId) || null
          : null;
      const hoveredServer =
        currentHover?.kind === 'server'
          ? snap.projectServers.find((s) => s.rawName === currentHover.rawName) || null
          : null;
      const hasHover = Boolean(hoveredClient || hoveredServer);

      const prevStyled = styledNodesRef.current;
      resetStyledDomNodes(prevStyled, hubCircle);

      const highlightPort = (port: HTMLSpanElement | undefined, col: string) => {
        if (!port) return;
        port.style.borderColor = col;
        port.style.background = col;
        prevStyled.ports.add(port);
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

      if (snap.boundClients.length === 0) {
        strokeTopologyWire(ctx, layout.emptyInCurve, {
          color: wirePalette.idle,
          width: IDLE_DASHED_WIRE_WIDTH,
          dashed: true,
        });
      } else {
        for (const cli of snap.boundClients) {
          const inPts = layout.clientInCurves.get(cli.id) ?? null;
          const cliHex = resolveTokenColorHex(cli.color, cli.name);
          const highlighted = hoveredClient
            ? hoveredClient.id === cli.id
            : hoveredServer
              ? hoveredServer.enabled
              : false;
          const style = resolveTopologyWireStyle({
            hasHover,
            highlighted,
            available: true,
            dashed: false,
            useIdleColor: true,
            accentColor: cliHex,
            palette: wirePalette,
          });
          drawWireLayered(inPts, style, hasHover && highlighted);
          if (hasHover && highlighted) {
            highlightPort(clientPortRefs.current.get(cli.id), style.color);
          }
        }
      }

      for (const srv of snap.projectServers) {
        const outPts = layout.serverOutCurves.get(srv.rawName) ?? null;
        const highlighted = hoveredClient
          ? srv.enabled
          : hoveredServer
            ? hoveredServer.rawName === srv.rawName
            : false;
        const available = srv.enabled;
        const style = resolveTopologyWireStyle({
          hasHover,
          highlighted,
          available,
          dashed: !available,
          accentColor: pHex,
          palette: wirePalette,
        });
        drawWireLayered(outPts, style, hasHover && highlighted && available);
        if (hasHover && highlighted && available) {
          highlightPort(serverPortRefs.current.get(srv.rawName), style.color);
        }
      }

      for (const item of deferredHighlightWires) {
        strokeTopologyWire(ctx, item.pts, item.style);
      }

      if (bindWaveStartRef.current !== null) {
        const bindSec = (now - bindWaveStartRef.current) / 1000;
        if (bindSec <= HUB_RIPPLE_WINDOW_SEC) {
          drawHubRipples(ctx, hub, bindSec, pHex, hubCircle, snap.reducedMotion);
          prevStyled.hub = true;
        } else {
          bindWaveStartRef.current = null;
        }
      }

      if (jobsRef.current.length > 0) {
        prevStyled.hub = true;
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
          if (!j.preview && !j.clientBound && !clientCardRefs.current.has(j.clientId)) {
            const baseCid = stripClientScope(j.clientId);
            const lateClient =
              snap.boundClients.find((c) => c.id === j.clientId || c.id === baseCid) ||
              snap.boundClients.find((c) => c.name.toLowerCase() === j.clientName.toLowerCase());
            if (lateClient && clientCardRefs.current.has(lateClient.id)) {
              j.clientId = lateClient.id;
              j.clientName = lateClient.name;
              j.clientColorHex = resolveTokenColorHex(lateClient.color, lateClient.name);
            }
          }

          const resolvedCid = j.preview
            ? clientCardRefs.current.has(j.clientId)
              ? j.clientId
              : (snap.boundClients[0]?.id ?? null)
            : clientCardRefs.current.has(j.clientId)
              ? j.clientId
              : null;
          const cCard = resolvedCid ? clientCardRefs.current.get(resolvedCid) : undefined;
          const cPort = resolvedCid ? clientPortRefs.current.get(resolvedCid) : undefined;
          const cStat = resolvedCid ? clientStatRefs.current.get(resolvedCid) : undefined;
          const clientObj = resolvedCid
            ? snap.boundClients.find((c) => c.id === resolvedCid)
            : undefined;

          const targetSrvName = j.preview
            ? (j.serverName ?? snap.projectServers.find((s) => s.enabled)?.rawName ?? null)
            : j.serverName;
          const targetSrvObj = targetSrvName
            ? snap.projectServers.find((item) => item.rawName === targetSrvName)
            : undefined;
          const srvErrored = targetSrvObj ? isTrueOfflineUpstream(targetSrvObj) : false;
          const baseStatText = targetSrvObj
            ? formatProjectCanvasServerStatus(targetSrvObj)
            : undefined;
          const baseStatTitle =
            targetSrvObj && !srvErrored && targetSrvObj.lastLatencyMs != null
              ? (formatDurationExactMs(targetSrvObj.lastLatencyMs) ?? '')
              : '';

          const sCard = targetSrvName ? serverCardRefs.current.get(targetSrvName) : undefined;
          const sPort = targetSrvName ? serverPortRefs.current.get(targetSrvName) : undefined;
          const sStat = targetSrvName ? serverStatRefs.current.get(targetSrvName) : undefined;

          if (cCard) prevStyled.cards.add(cCard);
          if (cPort) prevStyled.ports.add(cPort);
          if (sCard) prevStyled.cards.add(sCard);
          if (sPort) prevStyled.ports.add(sPort);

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
          const serverAlive = Boolean(
            targetSrvObj && (!j.serverWasEnabled || targetSrvObj.enabled),
          );
          const disconnected =
            !j.preview &&
            ((Boolean(j.clientBound) && !clientAlive) ||
              (!j.blocked && Boolean(j.serverBound) && !serverAlive));

          const inPts = j.preview
            ? ((resolvedCid ? layout.clientInCurves.get(resolvedCid) : undefined) ??
              layout.emptyInCurve)
            : resolvedCid
              ? (layout.clientInCurves.get(resolvedCid) ?? null)
              : null;
          const outPts =
            inPts && targetSrvName ? (layout.serverOutCurves.get(targetSrvName) ?? null) : null;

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
            serverStat: sStat,
            baseChipText: '',
            activeChipLabel: j.toolName,
            baseStatText,
            baseStatTitle,
            serverColorHex: pHex,
          };
        },
      });
      return true;
    },
    [measureLayout],
  );

  const ensureAnimationLoop = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      pruneExpiredFlightJobs(
        jobsRef.current,
        performance.now(),
        stateSnapshotRef.current.reducedMotion,
      );
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }
    if (rafRef.current !== null) return;
    const step = (now: number) => {
      const painted = drawFrame(now);
      if (
        painted &&
        !(typeof document !== 'undefined' && document.hidden) &&
        (jobsRef.current.length > 0 || bindWaveStartRef.current !== null)
      ) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(step);
  }, [drawFrame]);

  // 切换项目时重置光束与画布句柄，使用 FlightTextSlot 协议还原底栏文本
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
      hubTagRef.current.textContent = '';
    }
    for (const el of clientStatRefs.current.values()) {
      clearFlightSlotText(el);
    }
    for (const el of serverStatRefs.current.values()) {
      clearFlightSlotText(el);
    }
    if (footLeftRef.current) {
      clearFlightSlotText(footLeftRef.current, stateSnapshotRef.current.defaultFootText);
      footLeftRef.current.title = stateSnapshotRef.current.defaultFootTitle;
    }
  }, [projectId]);

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      prevHasBoundRef.current = hasBoundClients;
      return;
    }
    if (hasBoundClients && !prevHasBoundRef.current && hasServers) {
      bindWaveStartRef.current = performance.now();
      ensureAnimationLoop();
    }
    prevHasBoundRef.current = hasBoundClients;
  }, [projectId, hasBoundClients, hasServers, ensureAnimationLoop]);

  // 直接订阅 SSE 调用事件并推入光束队列，避免高频调用触发父页面状态重渲染
  useEffect(() => {
    if (!hasServers) return;
    const pushFlight = (opts: {
      callId: string;
      clientId: string;
      clientName: string;
      serverName: string | null;
      toolName: string;
      finished: boolean;
      ok: boolean;
      durationMs: number;
      blocked?: boolean;
    }) => {
      const snap = stateSnapshotRef.current;
      const existing = jobsRef.current.find((item) => item.id === opts.callId);
      if (existing && opts.finished) {
        existing.finished = true;
        existing.ok = opts.ok;
        existing.durationMs = opts.durationMs;
        existing.finishedElapsed = performance.now() - existing.start;
        ensureAnimationLoop();
        return;
      }
      if (existing) return;

      const baseCid = stripClientScope(opts.clientId);
      const matchedClient =
        snap.boundClients.find((c) => c.id === opts.clientId || c.id === baseCid) ||
        snap.boundClients.find((c) => c.name.toLowerCase() === opts.clientName.toLowerCase());
      const clientHex = matchedClient
        ? resolveTokenColorHex(matchedClient.color, matchedClient.name)
        : snap.projHex;

      jobsRef.current.push({
        id: opts.callId,
        clientId: matchedClient?.id || opts.clientId,
        clientName: matchedClient?.name || opts.clientName,
        clientColorHex: clientHex,
        serverName: opts.serverName,
        serverLabel: opts.serverName,
        toolName: opts.toolName,
        start: performance.now(),
        ...DEFAULT_FLIGHT_TIMING,
        blocked: Boolean(opts.blocked),
        preview: false,
        finished: opts.finished,
        ok: opts.ok,
        durationMs: opts.durationMs,
        finishedElapsed: opts.finished ? 0 : null,
      });
      ensureAnimationLoop();
    };

    const handleEvent = (ev: GatewayEvent) => {
      const curPid = stateSnapshotRef.current.projectId;
      if (ev.type === 'call_started') {
        const evPid = ev.projectId ?? extractClientScopeProject(ev.clientId);
        if (evPid !== curPid) return;
        pushFlight({
          callId: ev.callId,
          clientId: ev.clientId,
          clientName: ev.clientName,
          serverName: ev.serverId === 'zevan' ? null : ev.serverId,
          toolName: ev.toolName,
          finished: false,
          ok: true,
          durationMs: 0,
        });
        return;
      }
      if (ev.type === 'call_finished') {
        const evPid = extractClientScopeProject(ev.clientId);
        if (evPid !== curPid) return;
        pushFlight({
          callId: ev.callId,
          clientId: ev.clientId,
          clientName: ev.clientName,
          serverName: ev.serverId === 'zevan' ? null : ev.serverId,
          toolName: ev.toolName,
          finished: true,
          ok: ev.ok,
          durationMs: ev.durationMs,
        });
        return;
      }
      if (ev.type === 'call_blocked') {
        const evPid = extractClientScopeProject(ev.clientId);
        if (evPid !== curPid) return;
        pushFlight({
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

    return onSubscribeGatewayEvent
      ? onSubscribeGatewayEvent(handleEvent)
      : subscribeGatewayEvents(handleEvent);
  }, [hasServers, onSubscribeGatewayEvent, ensureAnimationLoop]);

  useLayoutEffect(() => {
    if (!hasServers) return;
    void isDark;
    void projHex;
    void hasBoundClients;
    void hoverTarget;
    void boundClients;
    void projectServers;
    void leftGapPx;
    void rightGapPx;
    measureLayout();
    drawFrame(performance.now());
  }, [
    measureLayout,
    drawFrame,
    hasServers,
    isDark,
    projHex,
    hasBoundClients,
    hoverTarget,
    boundClients,
    projectServers,
    leftGapPx,
    rightGapPx,
  ]);

  useEffect(() => {
    if (!hasServers) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      layoutCacheRef.current = null;
      jobsRef.current = [];
      bindWaveStartRef.current = null;
      return;
    }
    if (jobsRef.current.length > 0 || bindWaveStartRef.current !== null) {
      ensureAnimationLoop();
    }
    const vp = vpRef.current;
    let ro: ResizeObserver | null = null;
    if (vp && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (resizeRafRef.current !== null) return;
        resizeRafRef.current = window.requestAnimationFrame(() => {
          resizeRafRef.current = null;
          measureLayout();
          const painted = drawFrame(performance.now());
          if (painted && (jobsRef.current.length > 0 || bindWaveStartRef.current !== null)) {
            ensureAnimationLoop();
          }
        });
      });
      ro.observe(vp);
    }
    const handleVisibility = () => {
      if (document.hidden) {
        pruneExpiredFlightJobs(
          jobsRef.current,
          performance.now(),
          stateSnapshotRef.current.reducedMotion,
        );
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        return;
      }
      measureLayout();
      const painted = drawFrame(performance.now());
      if (painted && (jobsRef.current.length > 0 || bindWaveStartRef.current !== null)) {
        ensureAnimationLoop();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      ro?.disconnect();
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [measureLayout, drawFrame, ensureAnimationLoop, hasServers]);

  // 触发当前项目的路由回放或模拟路由（仅当存在已启用服务时可用）
  const handlePreviewOrReplay = () => {
    if (!hasEnabledServers) {
      appToast.info('暂无已启用的专属服务', '启用至少一项专属服务后即可模拟路由');
      return;
    }

    const findExactBoundClient = (
      clientId?: string | null,
      clientName?: string | null,
    ): OverviewClientItem | null => {
      if (clientId) {
        const baseId = stripClientScope(clientId);
        const byId = boundClients.find((c) => c.id === clientId || c.id === baseId);
        if (byId) return byId;
      }
      const lowerName = clientName?.toLowerCase();
      if (!lowerName) return null;
      return (
        boundClients.find(
          (c) => c.name.toLowerCase() === lowerName || c.tokenId?.toLowerCase() === lowerName,
        ) ?? null
      );
    };

    const matchedReplayClient = latestProjectCall
      ? findExactBoundClient(latestProjectCall.clientId, latestProjectCall.clientName)
      : null;
    const matchedReplayServer = latestProjectCall
      ? (projectServers.find((s) => s.rawName === latestProjectCall.serverId && s.enabled) ?? null)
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
      : (matchedReplayClient ?? boundClients[0] ?? null);
    const targetServer = isExactReplay
      ? matchedReplayServer
      : (matchedReplayServer ?? projectServers.find((s) => s.enabled) ?? null);

    if (!targetServer) return;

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
      serverName: targetServer.rawName,
      serverLabel: targetServer.rawName,
      toolName: isExactReplay
        ? (latestProjectCall?.toolName ??
          targetServer.sampleTool ??
          `zevan__use_project("${projectId}")`)
        : (targetServer.sampleTool ?? `zevan__use_project("${projectId}")`),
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

  if (!hasServers) {
    return (
      <div
        data-testid="project-route-empty"
        className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-14 text-center"
      >
        <p className="text-[0.84375rem] font-semibold text-foreground">暂无可观测的专属路由</p>
        <p className="max-w-[26rem] text-[0.75rem] leading-relaxed text-ink-3">
          添加项目专属 MCP 服务后，即可在此实时观测绑定客户端的路由链路与调用耗时。
        </p>
        {onAddUpstream && (
          <Button type="button" size="sm" onClick={onAddUpstream}>
            <Plus weight="bold" className="size-3.5" />
            添加专属服务
          </Button>
        )}
      </div>
    );
  }

  const tallCanvas = Math.max(boundClients.length, projectServers.length) >= 3;
  const hoveredClientObj =
    hoverTarget?.kind === 'client'
      ? boundClients.find((c) => c.id === hoverTarget.clientId) || null
      : null;
  const hoveredServerObj =
    hoverTarget?.kind === 'server'
      ? projectServers.find((s) => s.rawName === hoverTarget.rawName) || null
      : null;
  const hasAnyHover = Boolean(hoveredClientObj || hoveredServerObj);

  const summaryRightText = hasOnlyUnprobedEnabled
    ? `${projectServers.length} 服务 · 待连接`
    : `${projectServers.length} 服务 · ${totalExclusiveTools} 工具`;

  return (
    <section className="min-w-0 space-y-3">
      {/* 顶栏状态汇总与回放/模拟按钮，无多余外框与收起按钮 */}
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          {boundCount > 0 ? (
            <span
              className={cn(
                'inline-flex items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[0.65625rem] font-medium tabular-nums',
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
          ) : (
            <span className="text-[0.75rem] font-medium text-ink-3">暂无已绑定会话</span>
          )}
          <span className="text-[0.75rem] tabular-nums text-ink-3">{summaryRightText}</span>
        </div>

        <button
          type="button"
          disabled={!hasEnabledServers}
          onClick={handlePreviewOrReplay}
          className={cn(
            'inline-flex min-h-[28px] items-center gap-1.5 rounded-[7px] border px-2.5 py-0.5 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
            isDark
              ? 'border-white/[0.11] bg-[#1b1d25] text-[#f3f4f6] hover:bg-[#232631]'
              : 'border-[#111214]/[0.11] bg-white text-[#111214] hover:bg-[#f4f4f5]',
          )}
        >
          <ArrowCounterClockwise className="size-3" />
          <span>{latestProjectCall ? '回放最近调用' : '模拟路由'}</span>
        </button>
      </header>

      {/* 主拓扑画布：严格对称三栏 + 圆心锁死 50% / 50% */}
      <div
        ref={vpRef}
        className={cn(
          'relative flex w-full items-stretch justify-between overflow-hidden rounded-[12px] border p-5',
          tallCanvas ? 'min-h-[328px]' : 'min-h-[272px]',
          isDark
            ? 'border-white/[0.085] bg-[#171920] text-[#f3f4f6]'
            : 'border-[#111214]/[0.085] bg-[#f8f9fa] text-[#111214]',
        )}
      >
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute inset-0 z-[2] h-full w-full"
        />

        {/* 左列：仅展示已绑定至本项目的客户端，无绑定时呈现干净虚线引导节点 */}
        <div
          className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center"
          style={{ gap: `${leftGapPx}px` }}
        >
          {boundClients.length === 0 ? (
            <div
              ref={leftEmptyRef}
              data-testid="project-route-unbound-guide"
              className={cn(
                'relative flex w-full flex-col items-start justify-center gap-1 rounded-[10px] border border-dashed px-3.5 py-3 text-left',
                isDark
                  ? 'border-white/[0.14] bg-[#1b1d25]/70 text-[#b0b7c6]'
                  : 'border-[#111214]/[0.14] bg-white/85 text-[#4b505c]',
              )}
            >
              <div className="flex items-center gap-1.5 text-[0.71875rem] font-medium">
                <span className="size-[6px] shrink-0 rounded-full bg-current opacity-55" />
                <span>等待会话命中此项目</span>
              </div>
              <p
                className={cn(
                  'text-[0.625rem] leading-snug',
                  isDark ? 'text-[#757e91]' : 'text-[#6b7280]',
                )}
              >
                AI 客户端在项目目录内工作时自动绑定
              </p>
              <span
                className={cn(
                  'pointer-events-none absolute top-1/2 right-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px]',
                  isDark ? 'border-white/[0.18] bg-[#1b1d25]' : 'border-[#111214]/[0.18] bg-white',
                )}
              />
            </div>
          ) : (
            boundClients.map((cli) => {
              const cliHex = resolveTokenColorHex(cli.color, cli.name);
              const matchedHover = hoveredClientObj
                ? hoveredClientObj.id === cli.id
                : hoveredServerObj
                  ? hoveredServerObj.enabled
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
                    dimmed && 'opacity-[0.28]',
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
                        <div className="truncate text-[0.75rem] leading-[1.2] font-semibold">
                          {cli.name}
                        </div>
                        <div className="mt-[3px] flex items-center gap-1 text-[0.59375rem] leading-[1.2]">
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 font-medium',
                              isDark ? 'text-[#34d399]' : 'text-[#059669]',
                            )}
                          >
                            <span className="size-[5px] shrink-0 rounded-full bg-[#10b981]" />
                            已绑定
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div
                    className={cn(
                      'mt-[7px] flex min-h-[22px] items-center justify-between gap-1.5 border-t border-dashed pt-[5px] text-[0.625rem]',
                      isDark ? 'border-white/[0.085]' : 'border-[#111214]/[0.085]',
                    )}
                  >
                    <span
                      className={cn(
                        'max-w-[132px] truncate rounded-[4px] px-[6px] py-[1px] font-mono text-[0.59375rem]',
                        isDark ? 'bg-white/[0.07] text-[#b0b7c6]' : 'bg-[#f1f2f5] text-[#4b505c]',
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
                        'shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums',
                        isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                      )}
                    >
                      <FlightTextSlot>
                        {cli.lastLatencyMs != null ? formatDuration(cli.lastLatencyMs) : '待命'}
                      </FlightTextSlot>
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 中心：52px Zevan Hub */}
        <div className="pointer-events-none absolute top-1/2 left-1/2 z-[5] -translate-x-1/2 -translate-y-1/2">
          <div
            ref={hubTagRef}
            className={cn(
              'absolute bottom-[calc(100%+10px)] left-1/2 whitespace-nowrap rounded-[6px] border px-2 py-[2px] font-mono text-[0.625rem] font-medium tabular-nums shadow-[0_4px_12px_-4px_rgba(0,0,0,0.14)] transition-[opacity,transform,border-color,color] duration-180',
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
            <div className="text-[0.78125rem] leading-[1.15] font-bold tracking-[-0.02em]">
              Zevan
            </div>
            <div
              className={cn(
                'mt-[2px] font-mono text-[0.625rem]',
                isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
              )}
            >
              /gateway
            </div>
          </div>
        </div>

        {/* 右列：精简项目专属服务节点（单行状态，无空槽与重复标签） */}
        <div
          className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center"
          style={{ gap: `${rightGapPx}px` }}
        >
          {projectServers.map((srv) => {
            const sKey = getServerKey({
              scope: projectId,
              rawName: srv.rawName,
              id: srv.rawName,
            });
            const effStatus: UpstreamStatus = srv.enabled ? srv.status : 'disabled';
            const statusMeta = getUpstreamStatusMeta(effStatus, srv.transport, srv.managed);
            const isErrored = isTrueOfflineUpstream(srv);
            const statusLine = formatProjectCanvasServerStatus(srv);
            const matchedHover = hoveredClientObj
              ? srv.enabled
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
                role={onOpenUpstream ? 'button' : undefined}
                tabIndex={onOpenUpstream ? 0 : undefined}
                onMouseEnter={() => setHoverTarget({ kind: 'server', rawName: srv.rawName })}
                onMouseLeave={() => setHoverTarget(null)}
                onClick={() => onOpenUpstream?.(srv.rawName)}
                onKeyDown={(e) => {
                  if (!onOpenUpstream) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenUpstream(srv.rawName);
                  }
                }}
                className={cn(
                  'relative w-full rounded-[10px] border px-3 py-2.5 transition-[border-color,box-shadow,opacity] duration-180',
                  onOpenUpstream && 'cursor-pointer',
                  isDark
                    ? 'border-white/[0.065] bg-[#1b1d25] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] hover:border-white/[0.14]'
                    : 'border-[#111214]/[0.068] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[#111214]/[0.14]',
                  dimmed && 'opacity-[0.38]',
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

                <div className="flex items-center gap-2.5">
                  <UpstreamIcon icon={srv.icon} size="xs" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-[0.75rem] leading-[1.2] font-semibold">
                        {srv.name}
                      </span>
                      <span
                        role="img"
                        title={statusMeta.label}
                        aria-label={statusMeta.label}
                        className={cn('size-[7px] shrink-0 rounded-full', statusMeta.dotClass)}
                      />
                    </div>
                    <div className="mt-1 truncate text-[0.625rem] leading-[1.25] tabular-nums">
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
                          isErrored
                            ? isDark
                              ? 'text-[#fb7185]'
                              : 'text-[#e11d48]'
                            : isDark
                              ? 'text-[#8f97a8]'
                              : 'text-[#6b7280]',
                        )}
                      >
                        <FlightTextSlot>{statusLine}</FlightTextSlot>
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 底栏最近调用摘要与隔离项目说明 */}
      <footer className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-0.5 text-[0.6875rem] tabular-nums text-ink-2">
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
              'min-w-0 truncate font-mono text-[0.65625rem]',
              !latestProjectCall && 'text-ink-3',
            )}
          >
            <FlightTextSlot>{defaultFootText}</FlightTextSlot>
          </span>
        </div>
        {otherProjectsCount > 0 && (
          <span className="shrink-0 text-[0.625rem] text-ink-3">
            其余 {otherProjectsCount} 个项目（{otherUpstreamsCount} 项服务）已隔离
          </span>
        )}
      </footer>
    </section>
  );
}
