import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import {
  ProjectRouteEmptyState,
  ProjectRouteFooter,
  ProjectRouteHeader,
} from '@/components/project-route-canvas-chrome';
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
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { resolveProjectColorHex, resolveTokenColorHex } from '@/lib/palette';
import {
  formatProjectCanvasServerStatus,
  type ProjectCanvasServerItem,
} from '@/lib/project-helpers';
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

export { formatProjectCanvasServerStatus, type ProjectCanvasServerItem };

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
  // Flag for bound live client node
  clientBound?: boolean;
  // Initial project binding flag for client
  clientWasBound?: boolean;
  // Flag for bound project service node
  serverBound?: boolean;
  // Initial enabled flag for bound service
  serverWasEnabled?: boolean;
}

type ProjectHoverTarget =
  | { kind: 'client'; clientId: string }
  | { kind: 'server'; rawName: string }
  | null;

/** Render full-width real-time routing canvas for a project. */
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
  const { t, plural } = useI18n();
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

  // Show only live clients genuinely bound to this project, filtering out global or other-project sessions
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
    : t('projects.route.noRecentCalls');
  const defaultFootExactMs = latestProjectCall
    ? formatDurationExactMs(latestProjectCall.durationMs)
    : undefined;
  const defaultFootTitle = latestProjectCall
    ? defaultFootExactMs
      ? t('projects.route.exactDuration', { text: defaultFootText, ms: defaultFootExactMs })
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

  // Batch-read canvas and node geometry and cache curves to prevent layout reflow during 60fps frames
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

  // Render a single project route canvas frame using cached geometry (zero DOM layout reads at 60fps)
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
              clientObj?.lastLatencyMs != null
                ? formatDuration(clientObj.lastLatencyMs)
                : translate('projects.route.idle'),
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

  // Reset beams and canvas handles on project switch, restoring footer text via FlightTextSlot protocol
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

  // Subscribe directly to SSE call events and enqueue beams without triggering parent re-renders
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

  const handlePreviewOrReplay = () => {
    if (!hasEnabledServers) {
      appToast.info(t('projects.route.noEnabledTitle'), t('projects.route.noEnabledDesc'));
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
    return <ProjectRouteEmptyState onAddUpstream={onAddUpstream} />;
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

  const summaryServicesText = plural(projectServers.length, {
    one: t('projects.route.serviceCountOne'),
    other: t('projects.route.serviceCountOther'),
  });
  const summaryToolsText = plural(totalExclusiveTools, {
    one: t('projects.services.toolCountOne'),
    other: t('projects.services.toolCountOther'),
  });
  const summaryRightText = hasOnlyUnprobedEnabled
    ? `${summaryServicesText} · ${t('status.unprobed')}`
    : `${summaryServicesText} · ${summaryToolsText}`;

  return (
    <section className="min-w-0 space-y-3">
      <ProjectRouteHeader
        isDark={isDark}
        reducedMotion={reducedMotion}
        boundCount={boundCount}
        summaryRightText={summaryRightText}
        hasEnabledServers={hasEnabledServers}
        hasLatestCall={Boolean(latestProjectCall)}
        onPreviewOrReplay={handlePreviewOrReplay}
      />

      {/* Main topology canvas: strictly symmetric three columns with center hub locked at 50% / 50% */}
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

        {/* Left column: show only clients bound to this project, or a dashed placeholder when unbound */}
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
                <span>{t('projects.route.waitingSession')}</span>
              </div>
              <p
                className={cn(
                  'text-[0.625rem] leading-snug',
                  isDark ? 'text-[#757e91]' : 'text-[#6b7280]',
                )}
              >
                {t('projects.route.waitingHint')}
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
                            {t('projects.route.boundBadge')}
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
                        {cli.lastLatencyMs != null
                          ? formatDuration(cli.lastLatencyMs)
                          : t('projects.route.idle')}
                      </FlightTextSlot>
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Center: 52px Zevan Hub */}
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

        {/* Right column: compact project-scoped service nodes (single-line status without empty slots) */}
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

      <ProjectRouteFooter
        isDark={isDark}
        latestProjectCall={latestProjectCall}
        footLeftRef={footLeftRef}
        defaultFootTitle={defaultFootTitle}
        defaultFootText={defaultFootText}
        otherProjectsCount={otherProjectsCount}
        otherUpstreamsCount={otherUpstreamsCount}
      />
    </section>
  );
}
