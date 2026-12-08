import { CaretDown } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import { Tooltip } from '@/components/motion/tooltip';
import {
  RouteTopologyCollapsedProjectCard,
  RouteTopologyEmptyPlaceholder,
  RouteTopologyFooter,
  RouteTopologyHeader,
} from '@/components/route-topology-chrome';
import { UpstreamIcon } from '@/components/upstream-icon';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  type GatewayEvent,
  type OverviewClientItem,
  type OverviewClientScope,
  type OverviewEntryTokenSummary,
  type OverviewResponse,
  type OverviewServerItem,
  type RecentCallSummary,
  subscribeGatewayEvents,
  type UpstreamSummary,
} from '@/lib/api';
import {
  formatDuration,
  formatDurationExactMs,
  formatMemoryBytes,
  getUpstreamStatusMeta,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  resolveProjectColorHex,
  resolveProjectTagStyle,
  resolveServerColorHex,
  resolveTokenColorHex,
  withHexAlpha,
} from '@/lib/palette';
import {
  computeTopologyNodeGap,
  DEFAULT_FLIGHT_TIMING,
  drawConcentricRings,
  extractClientScopeProject,
  type FlightJobBase,
  getServerKey,
  getTopologyWirePalette,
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
  measureRouteTopologyLayout,
  pruneExpiredFlightJobs,
  type RouteTopologyLayoutCache,
  resetStyledDomNodes,
} from '@/lib/topology-layout';
import { isTrueOfflineUpstream, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

interface RouteTopologyProps {
  clients: OverviewClientItem[];
  servers: OverviewServerItem[];
  upstreams: UpstreamSummary[];
  projects?: OverviewResponse['projects'];
  entryTokens: OverviewEntryTokenSummary[];
  mcpBaseUrl?: string;
  recentCall?: RecentCallSummary | null;
  onRefresh: () => void;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onNavigateTab: (tab: NavTab, projectId?: string) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

interface FlightJob extends FlightJobBase {
  tokenId: string | null;
  projectId: string | null;
  /** Raw upstream name */
  serverId: string | null;
  /** Unique right-side service card key `<scope>/<rawName>` */
  serverKey: string | null;
  serverColorHex: string;
  blockReason?: string;
  // Flag for bound live client node
  clientBound?: boolean;
  // Flag for bound right-side service or group node
  serverBound?: boolean;
  // Flag indicating owning session disconnected
  disconnected?: boolean;
}

type RightTopologyNode =
  | {
      kind: 'single';
      server: OverviewServerItem;
    }
  | {
      kind: 'project-group';
      projectId: string;
      projectName: string;
      projectColor: string | null | undefined;
      servers: OverviewServerItem[];
      totalTools: number;
      readyCount: number;
      latestServer: OverviewServerItem | null;
    };

interface ServerAnchorRef {
  // Target card container element
  card?: HTMLDivElement;
  // Left connection port dot element
  port?: HTMLSpanElement;
  // Footer tool label element
  chip?: HTMLSpanElement;
  // Footer status duration element
  stat?: HTMLSpanElement;
  // Whether hit a collapsed project group card
  grouped: boolean;
  // Project ID when targeting a group card
  projectId?: string;
  // Unique service key when targeting a single service card
  serverKey?: string;
}

type TopologyHoverTarget =
  | { kind: 'client'; clientId: string }
  | { kind: 'server'; serverKey: string }
  | { kind: 'project-group'; projectId: string }
  | null;

/** Return scope list associated with a client */
function resolveClientScopes(client: OverviewClientItem): OverviewClientScope[] {
  return client.scopes;
}

/** Check whether an upstream is reachable by a client across the union of its scopes */
function isServerReachableByClient(client: OverviewClientItem, srv: OverviewServerItem): boolean {
  if (!srv.enabled) return false;
  return client.accessibleServerKeys.includes(getServerKey(srv));
}

export function RouteTopology({
  clients,
  servers,
  upstreams,
  projects = [],
  entryTokens,
  mcpBaseUrl,
  recentCall,
  onRefresh,
  onSubscribeGatewayEvent,
  onNavigateTab,
  onOpenUpstream,
}: RouteTopologyProps) {
  const { resolved } = useTheme();
  const { t, plural } = useI18n();
  const isDark = resolved === 'dark';
  const [hoverTarget, setHoverTarget] = useState<TopologyHoverTarget>(null);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [lastLiveCall, setLastLiveCall] = useState<RecentCallSummary | null>(null);
  const [wakingServerKeys, setWakingServerKeys] = useState<Record<string, boolean>>({});
  const [reducedMotion, setReducedMotion] = useState(false);
  const formatScopeLabel = (sc: OverviewClientScope) =>
    sc.scope === 'global' || !sc.projectId ? t('common.global') : sc.label;
  const formatToolCount = (count: number) =>
    plural(count, {
      one: t('overview.topology.toolsCountOne'),
      other: t('overview.topology.toolsCountOther', { count }),
    });
  const formatServiceCount = (count: number) =>
    plural(count, {
      one: t('overview.topology.groupServicesCountOne'),
      other: t('overview.topology.groupServicesCountOther', { count }),
    });
  // Refs for 60fps Canvas & direct DOM feedback without React state thrashing
  const vpRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const leftStackRef = useRef<HTMLDivElement | null>(null);
  const hubAnchorRef = useRef<HTMLDivElement | null>(null);
  const hubCircleRef = useRef<HTMLDivElement | null>(null);
  const hubTagRef = useRef<HTMLDivElement | null>(null);
  const footLogRef = useRef<HTMLSpanElement | null>(null);
  const leftEmptyRef = useRef<HTMLButtonElement | null>(null);
  const rightEmptyRef = useRef<HTMLButtonElement | null>(null);
  const clientCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const clientPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const clientStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const serverPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverChipRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const serverStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const projectGroupRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const projectGroupWrapRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const projectGroupPortRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const projectGroupChipRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const projectGroupStatRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const jobsRef = useRef<FlightJob[]>([]);
  const rafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const transitionUntilRef = useRef<number>(0);
  const layoutCacheRef = useRef<RouteTopologyLayoutCache | null>(null);
  const appliedLeftShiftRef = useRef<number>(0);
  const styledNodesRef = useRef(createStyledDomTracker());
  const hoverTargetRef = useRef<TopologyHoverTarget>(null);
  const expandedProjectsRef = useRef<Record<string, boolean>>({});
  const isDarkRef = useRef<boolean>(isDark);
  const reducedRef = useRef<boolean>(reducedMotion);
  const refreshTimerRef = useRef<number | null>(null);
  const wakingTimersRef = useRef<Record<string, number>>({});
  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const proj of projects) {
      map.set(proj.id, proj.name || proj.id);
    }
    for (const srv of servers || []) {
      if (srv.scope !== 'global' && !map.has(srv.scope)) {
        map.set(srv.scope, srv.projectName || srv.scope);
      }
    }
    return map;
  }, [projects, servers]);
  const projectColorMap = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const proj of projects) {
      map.set(proj.id, proj.color);
    }
    for (const srv of servers || []) {
      if (srv.scope !== 'global' && !map.has(srv.scope) && srv.projectColor !== undefined) {
        map.set(srv.scope, srv.projectColor);
      }
    }
    return map;
  }, [projects, servers]);

  // Normalize upstreams while retaining distinct `<scope>/<rawName>` entries
  const normalizedServers = useMemo<OverviewServerItem[]>(() => {
    if (servers && servers.length > 0) {
      return servers.map((s) => {
        const rawName = s.rawName || s.id;
        const isGlobal = s.scope === 'global';
        const projName = isGlobal ? undefined : projectNameMap.get(s.scope);
        const projColor = isGlobal ? undefined : (s.projectColor ?? projectColorMap.get(s.scope));
        return {
          ...s,
          rawName,
          scopedId: getServerKey(s),
          projectId: isGlobal ? null : (s.projectId ?? s.scope),
          projectName: isGlobal ? null : s.projectName || projName || s.scope,
          projectColor: isGlobal ? null : (projColor ?? null),
        };
      });
    }
    const seen = new Map<string, OverviewServerItem>();
    for (const u of upstreams) {
      const scopedId = `${u.scope}/${u.name}`;
      const isGlobal = u.scope === 'global';
      const projName = isGlobal ? undefined : projectNameMap.get(u.scope);
      const projColor = isGlobal ? undefined : projectColorMap.get(u.scope);
      if (!seen.has(scopedId) || u.enabled) {
        seen.set(scopedId, {
          id: u.name,
          scopedId,
          scope: u.scope,
          projectId: isGlobal ? null : u.scope,
          projectName: isGlobal ? null : projName || u.scope,
          projectColor: isGlobal ? null : (projColor ?? null),
          name: u.title || u.name,
          rawName: u.name,
          icon: u.icon ?? u.definition?.icon ?? null,
          transport: u.transport,
          enabled: u.enabled,
          managed: u.managed,
          sleepPolicy: u.sleepPolicy,
          toolCount: u.exposedTools,
          estimatedTokens: u.estimatedTokens,
          lastTool: null,
          lastLatencyMs: null,
          status: u.status,
          health: u.health,
          lifecycle: u.lifecycle,
        });
      }
    }
    return Array.from(seen.values());
  }, [servers, upstreams, projectNameMap, projectColorMap]);

  // Live online client list
  const onlineClients = useMemo(() => clients.filter((c) => c.online), [clients]);
  // Expand only enabled client-reachable upstreams, global first then project-scoped
  const reachableServers = useMemo<OverviewServerItem[]>(() => {
    if (onlineClients.length === 0) return [];
    const globalList: OverviewServerItem[] = [];
    const projectList: OverviewServerItem[] = [];
    for (const srv of normalizedServers) {
      if (!srv.enabled) continue;
      const covered = onlineClients.some((client) => isServerReachableByClient(client, srv));
      if (!covered) continue;
      if (srv.scope === 'global') {
        globalList.push(srv);
      } else {
        projectList.push(srv);
      }
    }
    return [...globalList, ...projectList];
  }, [normalizedServers, onlineClients]);

  // Render all live clients and reachable upstreams in full
  const visibleClients = onlineClients;
  const visibleServers = reachableServers;

  // Pin global services on top and group project services on the right column
  const { rightNodes, serverToGroupProjectMap } = useMemo(() => {
    const nodes: RightTopologyNode[] = [];
    const groupMap = new Map<string, string>();
    const projectBuckets = new Map<string, OverviewServerItem[]>();

    for (const srv of visibleServers) {
      if (srv.scope === 'global') {
        nodes.push({ kind: 'single', server: srv });
      } else {
        const list = projectBuckets.get(srv.scope) || [];
        list.push(srv);
        projectBuckets.set(srv.scope, list);
      }
    }

    for (const [pid, list] of projectBuckets.entries()) {
      if (list.length <= 1) {
        if (list[0]) {
          nodes.push({ kind: 'single', server: list[0] });
        }
        continue;
      }
      let totalTools = 0;
      let readyCount = 0;
      let latestServer: OverviewServerItem | null = null;
      for (const srv of list) {
        groupMap.set(getServerKey(srv), pid);
        totalTools += srv.toolCount;
        if (srv.status === 'running' || srv.status === 'ready') {
          readyCount += 1;
        }
        if (srv.lastTool) {
          if (!latestServer || (!latestServer.lastLatencyMs && srv.lastLatencyMs != null)) {
            latestServer = srv;
          }
        }
      }
      const first = list[0];
      nodes.push({
        kind: 'project-group',
        projectId: pid,
        projectName: projectNameMap.get(pid) || first.projectName || pid,
        projectColor: projectColorMap.get(pid) ?? first.projectColor,
        servers: list,
        totalTools,
        readyCount,
        latestServer,
      });
    }

    return { rightNodes: nodes, serverToGroupProjectMap: groupMap };
  }, [visibleServers, projectNameMap, projectColorMap]);

  const leftGapPx = computeTopologyNodeGap(visibleClients.length);
  const rightEffectiveCount = useMemo(
    () =>
      rightNodes.reduce((sum, node) => {
        if (node.kind === 'single') return sum + 1;
        return sum + (expandedProjects[node.projectId] ? Math.max(1, node.servers.length) : 1);
      }, 0),
    [rightNodes, expandedProjects],
  );
  const rightGapPx = computeTopologyNodeGap(rightEffectiveCount);

  // Clear hover state for nodes that went offline or were removed
  useEffect(() => {
    if (!hoverTarget) return;
    if (hoverTarget.kind === 'client') {
      if (!visibleClients.some((c) => c.id === hoverTarget.clientId)) {
        setHoverTarget(null);
      }
      return;
    }
    if (hoverTarget.kind === 'server') {
      if (!visibleServers.some((s) => getServerKey(s) === hoverTarget.serverKey)) {
        setHoverTarget(null);
      }
      return;
    }
    if (
      !rightNodes.some(
        (node) => node.kind === 'project-group' && node.projectId === hoverTarget.projectId,
      )
    ) {
      setHoverTarget(null);
    }
  }, [hoverTarget, visibleClients, visibleServers, rightNodes]);

  const clientsRef = useRef(visibleClients);
  const serversRef = useRef(visibleServers);
  const rightNodesRef = useRef(rightNodes);
  const serverToGroupProjectRef = useRef(serverToGroupProjectMap);
  const tokensRef = useRef(entryTokens);
  const projectNameMapRef = useRef(projectNameMap);
  const projectColorMapRef = useRef(projectColorMap);
  const baseFootRef = useRef({ text: t('overview.topology.noRecentCall'), title: '' });

  const effectiveRecentCall = lastLiveCall || recentCall || null;
  const recentCallSummaryText = effectiveRecentCall
    ? `${effectiveRecentCall.ok ? '✓' : '✕'} ${effectiveRecentCall.clientName} → ${effectiveRecentCall.serverId}__${effectiveRecentCall.toolName} (${formatDuration(effectiveRecentCall.durationMs)})`
    : '';
  const recentCallExactMs = effectiveRecentCall
    ? formatDurationExactMs(effectiveRecentCall.durationMs)
    : undefined;
  const recentCallSummaryTitle = effectiveRecentCall
    ? recentCallExactMs
      ? t('overview.topology.exactDuration', {
          summary: recentCallSummaryText,
          ms: recentCallExactMs,
        })
      : recentCallSummaryText
    : undefined;

  clientsRef.current = visibleClients;
  serversRef.current = visibleServers;
  rightNodesRef.current = rightNodes;
  serverToGroupProjectRef.current = serverToGroupProjectMap;
  expandedProjectsRef.current = expandedProjects;
  tokensRef.current = entryTokens;
  projectNameMapRef.current = projectNameMap;
  projectColorMapRef.current = projectColorMap;
  baseFootRef.current = {
    text: recentCallSummaryText || t('overview.topology.noRecentCall'),
    title: recentCallSummaryTitle ?? '',
  };
  hoverTargetRef.current = hoverTarget;
  isDarkRef.current = isDark;
  reducedRef.current = reducedMotion;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const handler = (ev: MediaQueryListEvent) => setReducedMotion(ev.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const scheduleOverviewRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      onRefresh();
    }, 550);
  }, [onRefresh]);

  const triggerImmediateOverviewRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    onRefresh();
  }, [onRefresh]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      for (const timer of Object.values(wakingTimersRef.current)) {
        window.clearTimeout(timer);
      }
      wakingTimersRef.current = {};
    };
  }, []);

  // Match by clientId and aggregate ID first, then fall back to token or name
  const resolveClientVisual = useCallback(
    (clientId: string, clientName: string, tokenId?: string | null) => {
      const list = clientsRef.current;
      const baseId = stripClientScope(clientId);
      const found =
        list.find((c) => c.id === clientId || c.id === baseId) ||
        (tokenId
          ? list.find((c) => c.tokenId?.toLowerCase() === tokenId.toLowerCase())
          : undefined) ||
        list.find((c) => c.name.toLowerCase() === clientName.toLowerCase());
      if (found) {
        return {
          id: found.id,
          name: found.name,
          colorHex: resolveTokenColorHex(found.color, found.name),
        };
      }
      const tk = tokensRef.current.find(
        (t) =>
          (tokenId && t.name.toLowerCase() === tokenId.toLowerCase()) ||
          t.name.toLowerCase() === clientName.toLowerCase(),
      );
      return {
        id: clientId,
        name: clientName,
        colorHex: resolveTokenColorHex(tk?.color, clientName),
      };
    },
    [],
  );

  /** Resolve canvas scope key from client and project context */
  const resolveServerKeyFromCall = useCallback(
    (
      serverId: string | null | undefined,
      clientId?: string | null,
      projectId?: string | null,
    ): string | null => {
      if (!serverId) return null;
      const list = serversRef.current;
      if (projectId) {
        const projHit = list.find(
          (s) => s.scope === projectId && (s.rawName === serverId || s.id === serverId),
        );
        if (projHit) return getServerKey(projHit);
      }
      if (clientId) {
        const baseId = stripClientScope(clientId);
        const cli = clientsRef.current.find((c) => c.id === clientId || c.id === baseId);
        if (cli) {
          const reachableHit = list.find(
            (s) =>
              (s.rawName === serverId || s.id === serverId) && isServerReachableByClient(cli, s),
          );
          if (reachableHit) return getServerKey(reachableHit);
        }
      }
      const globalHit = list.find(
        (s) => s.scope === 'global' && (s.rawName === serverId || s.id === serverId),
      );
      if (globalHit) return getServerKey(globalHit);
      const anyHit = list.find((s) => s.rawName === serverId || s.id === serverId);
      return anyHit ? getServerKey(anyHit) : null;
    },
    [],
  );

  /** Check whether cached topology lacks target client scope or upstream */
  const isTopologyMissingCallTarget = useCallback(
    (
      clientId: string,
      clientName: string,
      tokenId: string | null | undefined,
      serverId: string | null | undefined,
      projectId: string | null | undefined,
    ): boolean => {
      const targetScope = projectId || 'global';
      if (serverId) {
        const expectedKey = `${targetScope}/${serverId}`;
        const hasServer = serversRef.current.some(
          (s) =>
            getServerKey(s) === expectedKey ||
            (s.scope === targetScope && (s.rawName === serverId || s.id === serverId)),
        );
        if (!hasServer) return true;
      }
      const baseCid = stripClientScope(clientId);
      const matchedClient =
        clientsRef.current.find((c) => c.id === clientId || c.id === baseCid) ||
        (tokenId
          ? clientsRef.current.find((c) => c.tokenId?.toLowerCase() === tokenId.toLowerCase())
          : undefined) ||
        clientsRef.current.find((c) => c.name.toLowerCase() === clientName.toLowerCase());
      if (!matchedClient) return true;
      const scopes = resolveClientScopes(matchedClient);
      return !scopes.some((sc) => sc.scope === targetScope);
    },
    [],
  );

  /** Resolve upstream accent color: project color for scoped services, default for global */
  const resolveServerNodeColorHex = useCallback(
    (srv: Pick<OverviewServerItem, 'scope' | 'rawName' | 'id' | 'projectColor'>): string => {
      if (srv.scope !== 'global') {
        const projColor = projectColorMapRef.current.get(srv.scope) ?? srv.projectColor;
        return resolveProjectColorHex(projColor);
      }
      return resolveServerColorHex(srv.rawName || srv.id);
    },
    [],
  );

  // Measure topology geometry strictly read-then-write and cache curves to eliminate frame reflows
  const measureLayout = useCallback((): RouteTopologyLayoutCache | null => {
    const activeRightNodes = rightNodesRef.current;
    const descriptors = activeRightNodes.map((node) =>
      node.kind === 'single'
        ? { kind: 'single' as const, serverKey: getServerKey(node.server) }
        : {
            kind: 'project-group' as const,
            projectId: node.projectId,
            expanded: Boolean(expandedProjectsRef.current[node.projectId]),
            childKeys: node.servers.map(getServerKey),
          },
    );
    const cache = measureRouteTopologyLayout({
      vp: vpRef.current,
      canvas: canvasRef.current,
      hubAnchor: hubAnchorRef.current,
      hubCircle: hubCircleRef.current,
      leftStack: leftStackRef.current,
      leftEmpty: leftEmptyRef.current,
      rightEmpty: rightEmptyRef.current,
      prevLeftShift: appliedLeftShiftRef.current,
      rightNodes: descriptors,
      clientCards: clientCardRefs.current,
      serverCards: serverCardRefs.current,
      serverPorts: serverPortRefs.current,
      groupCards: projectGroupRefs.current,
      groupWraps: projectGroupWrapRefs.current,
      groupPorts: projectGroupPortRefs.current,
    });
    layoutCacheRef.current = cache;
    if (cache) {
      appliedLeftShiftRef.current = cache.appliedLeftShift;
    }
    return cache;
  }, []);

  // Per-frame canvas draw routine (zero DOM layout reads at steady 60fps)
  const drawFrame = useCallback(
    (now: number): boolean => {
      const cv = canvasRef.current;
      const hubCircle = hubCircleRef.current;
      const isHidden = typeof document !== 'undefined' && document.hidden;
      const needsMeasure =
        !isHidden && (layoutCacheRef.current === null || now < transitionUntilRef.current);
      const layout = !isHidden ? (needsMeasure ? measureLayout() : layoutCacheRef.current) : null;
      if (isHidden || !cv || !hubCircle || !layout) {
        pruneExpiredFlightJobs(jobsRef.current, now, reducedRef.current);
        if (now >= transitionUntilRef.current) {
          transitionUntilRef.current = 0;
        }
        return false;
      }
      const ctx = cv.getContext('2d');
      if (!ctx) {
        pruneExpiredFlightJobs(jobsRef.current, now, reducedRef.current);
        return false;
      }

      ctx.setTransform(layout.dpr, 0, 0, layout.dpr, 0, 0);
      ctx.clearRect(0, 0, layout.width, layout.height);

      const dark = isDarkRef.current;
      const wirePalette = getTopologyWirePalette(dark);
      const ringCol = dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(17, 18, 20, 0.055)';
      const errCol = dark ? '#fb7185' : '#e11d48';

      const activeClients = clientsRef.current;
      const activeServers = serversRef.current;
      const activeRightNodes = rightNodesRef.current;
      const hubGeom = layout.hub;

      drawConcentricRings(ctx, hubGeom.cx, hubGeom.cy, ringCol, layout.ringRadii);

      const currentHover = hoverTargetRef.current;
      const hoveredClient =
        currentHover?.kind === 'client'
          ? activeClients.find((c) => c.id === currentHover.clientId) || null
          : null;
      const hoveredServer =
        currentHover?.kind === 'server'
          ? activeServers.find((s) => getServerKey(s) === currentHover.serverKey) || null
          : null;
      const hoveredGroup =
        currentHover?.kind === 'project-group'
          ? activeRightNodes.find(
              (node): node is Extract<RightTopologyNode, { kind: 'project-group' }> =>
                node.kind === 'project-group' && node.projectId === currentHover.projectId,
            ) || null
          : null;
      const hasHover = Boolean(hoveredClient || hoveredServer || hoveredGroup);

      const styled = styledNodesRef.current;
      resetStyledDomNodes(styled, hubCircle);

      const highlightPort = (port: HTMLSpanElement | undefined, col: string) => {
        if (!port) return;
        port.style.borderColor = col;
        port.style.background = col;
        styled.ports.add(port);
      };

      const getClientInCurve = (cid: string): Point[] | null =>
        layout.clientInCurves.get(cid) ?? null;

      // Resolve right-side anchor based on group collapse state
      const resolveServerAnchor = (
        sKey: string | null,
        fallbackProjectId?: string | null,
      ): ServerAnchorRef => {
        const groupedPid =
          (sKey ? serverToGroupProjectRef.current.get(sKey) : undefined) ??
          (fallbackProjectId && projectGroupRefs.current.has(fallbackProjectId)
            ? fallbackProjectId
            : undefined);
        if (groupedPid && !expandedProjectsRef.current[groupedPid]) {
          return {
            card: projectGroupRefs.current.get(groupedPid),
            port: projectGroupPortRefs.current.get(groupedPid),
            chip: projectGroupChipRefs.current.get(groupedPid),
            stat: projectGroupStatRefs.current.get(groupedPid),
            grouped: true,
            projectId: groupedPid,
          };
        }
        const directCard = sKey ? serverCardRefs.current.get(sKey) : undefined;
        if (directCard) {
          return {
            card: directCard,
            port: sKey ? serverPortRefs.current.get(sKey) : undefined,
            chip: sKey ? serverChipRefs.current.get(sKey) : undefined,
            stat: sKey ? serverStatRefs.current.get(sKey) : undefined,
            grouped: false,
            serverKey: sKey ?? undefined,
          };
        }
        if (groupedPid) {
          return {
            card: projectGroupRefs.current.get(groupedPid),
            port: projectGroupPortRefs.current.get(groupedPid),
            chip: projectGroupChipRefs.current.get(groupedPid),
            stat: projectGroupStatRefs.current.get(groupedPid),
            grouped: true,
            projectId: groupedPid,
          };
        }
        return { grouped: false };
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

      const drawRightWire = (
        pts: Point[] | null,
        port: HTMLSpanElement | undefined,
        highlighted: boolean,
        available: boolean,
        dashed: boolean,
        col: string,
      ) => {
        const style = resolveTopologyWireStyle({
          hasHover,
          highlighted,
          available,
          dashed,
          accentColor: col,
          palette: wirePalette,
        });
        drawWireLayered(pts, style, hasHover && highlighted && available);
        if (hasHover && highlighted && available) {
          highlightPort(port, style.color);
        }
      };

      // Draw resting edges and hover focus lines, using faint dashed guides when empty
      if (activeClients.length === 0) {
        strokeTopologyWire(ctx, layout.emptyInCurve, {
          color: wirePalette.idle,
          width: IDLE_DASHED_WIRE_WIDTH,
          dashed: true,
        });
      } else {
        for (const c of activeClients) {
          const inPts = getClientInCurve(c.id);
          if (!inPts) continue;
          const highlighted = hoveredClient
            ? hoveredClient.id === c.id
            : hoveredServer
              ? isServerReachableByClient(c, hoveredServer)
              : hoveredGroup
                ? hoveredGroup.servers.some((s) => isServerReachableByClient(c, s))
                : false;
          const col = resolveTokenColorHex(c.color, c.name);
          const style = resolveTopologyWireStyle({
            hasHover,
            highlighted,
            available: true,
            dashed: false,
            accentColor: col,
            palette: wirePalette,
          });
          drawWireLayered(inPts, style, hasHover && highlighted);
          if (hasHover && highlighted) {
            highlightPort(clientPortRefs.current.get(c.id), style.color);
          }
        }
      }

      if (activeServers.length === 0 || activeRightNodes.length === 0) {
        strokeTopologyWire(ctx, layout.emptyOutCurve, {
          color: wirePalette.idle,
          width: IDLE_DASHED_WIRE_WIDTH,
          dashed: true,
        });
      } else {
        for (const node of activeRightNodes) {
          if (node.kind === 'single') {
            const s = node.server;
            const sKey = getServerKey(s);
            const portEl = serverPortRefs.current.get(sKey);
            const outPts = layout.serverOutCurves.get(sKey) ?? null;
            const highlighted = hoveredClient
              ? isServerReachableByClient(hoveredClient, s)
              : hoveredServer
                ? getServerKey(hoveredServer) === sKey
                : false;
            const available = hoveredClient
              ? isServerReachableByClient(hoveredClient, s)
              : s.enabled;
            const dashed = hoveredClient ? !available : !s.enabled;
            const col = resolveServerNodeColorHex(s);
            drawRightWire(outPts, portEl, highlighted, available, dashed, col);
          } else {
            const isExpanded = Boolean(expandedProjectsRef.current[node.projectId]);
            const projColor = resolveProjectColorHex(
              projectColorMapRef.current.get(node.projectId) ?? node.projectColor,
            );
            if (!isExpanded) {
              const portEl = projectGroupPortRefs.current.get(node.projectId);
              const outPts = layout.groupOutCurves.get(node.projectId) ?? null;
              const groupEnabled = node.servers.some((s) => s.enabled);
              const highlighted = hoveredClient
                ? node.servers.some((s) => isServerReachableByClient(hoveredClient, s))
                : hoveredGroup
                  ? hoveredGroup.projectId === node.projectId
                  : hoveredServer
                    ? hoveredServer.scope === node.projectId
                    : false;
              const available = hoveredClient
                ? node.servers.some((s) => isServerReachableByClient(hoveredClient, s))
                : groupEnabled;
              const dashed = hoveredClient ? !available : !groupEnabled;
              drawRightWire(outPts, portEl, highlighted, available, dashed, projColor);
            } else {
              for (const s of node.servers) {
                const sKey = getServerKey(s);
                const portEl = serverPortRefs.current.get(sKey);
                const outPts = layout.serverOutCurves.get(sKey) ?? null;
                if (!outPts) continue;
                const highlighted = hoveredClient
                  ? isServerReachableByClient(hoveredClient, s)
                  : hoveredServer
                    ? getServerKey(hoveredServer) === sKey
                    : hoveredGroup
                      ? hoveredGroup.projectId === node.projectId && s.enabled
                      : false;
                const available = hoveredClient
                  ? isServerReachableByClient(hoveredClient, s)
                  : s.enabled;
                const dashed = hoveredClient ? !available : !s.enabled;
                drawRightWire(outPts, portEl, highlighted, available, dashed, projColor);
              }
            }
          }
        }
      }

      // Paint hover-highlighted edges last on top so merged segments stay above faint gray lines
      for (const item of deferredHighlightWires) {
        strokeTopologyWire(ctx, item.pts, item.style);
      }

      if (jobsRef.current.length > 0) {
        styled.hub = true;
      }

      renderTopologyFlights({
        ctx,
        now,
        jobs: jobsRef.current,
        hub: hubGeom,
        hubCircle,
        hubTag: hubTagRef.current,
        footLog: footLogRef.current,
        baseFootText: baseFootRef.current.text,
        baseFootTitle: baseFootRef.current.title,
        isDark: dark,
        errColor: errCol,
        reducedMotion: reducedRef.current,
        resolveBinding: (j) => {
          // Late-bind nodes when call_started arrives ahead of topology refresh
          if (!j.clientBound && !clientCardRefs.current.has(j.clientId)) {
            const resolvedClient = resolveClientVisual(j.clientId, j.clientName, j.tokenId);
            if (clientCardRefs.current.has(resolvedClient.id)) {
              j.clientId = resolvedClient.id;
              j.clientName = resolvedClient.name;
              j.clientColorHex = resolvedClient.colorHex;
            }
          }
          if (
            !j.blocked &&
            !j.serverBound &&
            j.serverId &&
            (!j.serverKey || !resolveServerAnchor(j.serverKey, j.projectId).card)
          ) {
            const refreshedServerKey = resolveServerKeyFromCall(
              j.serverId,
              j.clientId,
              j.projectId,
            );
            if (refreshedServerKey && resolveServerAnchor(refreshedServerKey, j.projectId).card) {
              j.serverKey = refreshedServerKey;
              const matchedSrv = serversRef.current.find(
                (s) => getServerKey(s) === refreshedServerKey,
              );
              if (matchedSrv) {
                j.serverColorHex = resolveServerNodeColorHex(matchedSrv);
              }
            }
          }

          const clientAlive = activeClients.some((c) => c.id === j.clientId);
          if (clientAlive && clientCardRefs.current.has(j.clientId)) {
            j.clientBound = true;
          }
          const serverAlive = j.serverKey
            ? activeServers.some((s) => getServerKey(s) === j.serverKey)
            : false;
          const sAnchor = resolveServerAnchor(j.serverKey, j.projectId);
          if (!j.blocked && serverAlive && sAnchor.card) {
            j.serverBound = true;
          }
          const disconnected =
            Boolean(j.disconnected) ||
            (Boolean(j.clientBound) && !clientAlive) ||
            (!j.blocked && Boolean(j.serverBound) && !serverAlive);

          const activeChipLabel =
            sAnchor.grouped && j.serverId ? `${j.serverId} · ${j.toolName}` : j.toolName;

          let baseChipText = '';
          let baseStatText: string | undefined;
          let baseStatTitle = '';
          if (sAnchor.grouped && sAnchor.projectId) {
            const groupNode = activeRightNodes.find(
              (node): node is Extract<RightTopologyNode, { kind: 'project-group' }> =>
                node.kind === 'project-group' && node.projectId === sAnchor.projectId,
            );
            if (groupNode) {
              baseChipText = groupNode.latestServer?.lastTool
                ? `${groupNode.latestServer.rawName} · ${groupNode.latestServer.lastTool}`
                : '';
              const latestMs = groupNode.latestServer?.lastLatencyMs ?? null;
              baseStatText =
                latestMs != null
                  ? formatDuration(latestMs)
                  : t('overview.topology.readyRatio', {
                      ready: groupNode.readyCount,
                      total: groupNode.servers.length,
                    });
              baseStatTitle = latestMs != null ? (formatDurationExactMs(latestMs) ?? '') : '';
            }
          } else if (sAnchor.serverKey) {
            const srvObj = activeServers.find((s) => getServerKey(s) === sAnchor.serverKey);
            if (srvObj) {
              baseChipText = srvObj.lastTool || '';
              const meta = getUpstreamStatusMeta(srvObj.status, srvObj.transport, srvObj.managed);
              const latencyMs = !isTrueOfflineUpstream(srvObj) ? srvObj.lastLatencyMs : null;
              baseStatText = latencyMs != null ? formatDuration(latencyMs) : meta.label;
              baseStatTitle = latencyMs != null ? (formatDurationExactMs(latencyMs) ?? '') : '';
            }
          }

          const clientObj = activeClients.find((c) => c.id === j.clientId);
          const baseClientStatText =
            clientObj?.lastLatencyMs != null
              ? formatDuration(clientObj.lastLatencyMs)
              : t('overview.topology.idle');
          const baseClientStatTitle =
            clientObj?.lastLatencyMs != null
              ? (formatDurationExactMs(clientObj.lastLatencyMs) ?? '')
              : '';

          const groupedPid =
            (j.serverKey ? serverToGroupProjectRef.current.get(j.serverKey) : undefined) ??
            j.projectId ??
            undefined;
          const groupWrap =
            groupedPid && expandedProjectsRef.current[groupedPid]
              ? projectGroupWrapRefs.current.get(groupedPid)
              : undefined;

          const cCard = clientCardRefs.current.get(j.clientId);
          const cPort = clientPortRefs.current.get(j.clientId);
          if (cCard) styled.cards.add(cCard);
          if (cPort) styled.ports.add(cPort);
          if (sAnchor.card) {
            if (sAnchor.grouped) styled.groups.add(sAnchor.card);
            else styled.cards.add(sAnchor.card);
          }
          if (sAnchor.port) styled.ports.add(sAnchor.port);
          if (groupWrap) styled.groupWraps.add(groupWrap);

          const inPts = getClientInCurve(j.clientId);
          const outPts = inPts
            ? sAnchor.grouped && sAnchor.projectId
              ? (layout.groupOutCurves.get(sAnchor.projectId) ?? null)
              : sAnchor.serverKey
                ? (layout.serverOutCurves.get(sAnchor.serverKey) ?? null)
                : null
            : null;

          return {
            inPts,
            outPts,
            disconnected,
            clientCard: cCard,
            clientPort: cPort,
            clientStat: clientStatRefs.current.get(j.clientId),
            baseClientStatText,
            baseClientStatTitle,
            serverCard: sAnchor.card,
            serverPort: sAnchor.port,
            serverChip: sAnchor.chip,
            serverStat: sAnchor.stat,
            baseChipText,
            activeChipLabel,
            baseStatText,
            baseStatTitle,
            serverColorHex: j.serverColorHex,
            highlightGroupWrap: groupWrap
              ? (col: string) => {
                  groupWrap.style.borderColor = withHexAlpha(col, dark ? '52' : '47');
                }
              : undefined,
          };
        },
      });
      return true;
    },
    [measureLayout, resolveClientVisual, resolveServerKeyFromCall, resolveServerNodeColorHex, t],
  );

  // Start or stop the rAF animation loop on demand
  const ensureAnimationLoop = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      pruneExpiredFlightJobs(jobsRef.current, performance.now(), reducedRef.current);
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
        (jobsRef.current.length > 0 || now < transitionUntilRef.current)
      ) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(step);
  }, [drawFrame]);

  // Toggle project group expansion and track coordinates across animation frames
  const toggleProjectGroup = useCallback(
    (projectId: string) => {
      setExpandedProjects((prev) => {
        const next = { ...prev, [projectId]: !prev[projectId] };
        expandedProjectsRef.current = next;
        return next;
      });
      transitionUntilRef.current = performance.now() + (reducedRef.current ? 40 : 240);
      ensureAnimationLoop();
    },
    [ensureAnimationLoop],
  );

  // Sync port positions and static layer on state, expansion, or gap changes to prevent first-frame flicker
  useLayoutEffect(() => {
    void [
      isDark,
      hoverTarget,
      visibleClients,
      visibleServers,
      rightNodes,
      expandedProjects,
      projectColorMap,
      leftGapPx,
      rightGapPx,
    ];
    measureLayout();
    drawFrame(performance.now());
  }, [
    measureLayout,
    drawFrame,
    isDark,
    hoverTarget,
    visibleClients,
    visibleServers,
    rightNodes,
    expandedProjects,
    projectColorMap,
    leftGapPx,
    rightGapPx,
  ]);

  useEffect(() => {
    const vp = vpRef.current;
    let ro: ResizeObserver | null = null;
    if (vp && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (resizeRafRef.current !== null) return;
        resizeRafRef.current = window.requestAnimationFrame(() => {
          resizeRafRef.current = null;
          measureLayout();
          const now = performance.now();
          const painted = drawFrame(now);
          if (painted && (jobsRef.current.length > 0 || now < transitionUntilRef.current)) {
            ensureAnimationLoop();
          }
        });
      });
      ro.observe(vp);
    }
    const handleVisibility = () => {
      const now = performance.now();
      if (document.hidden) {
        pruneExpiredFlightJobs(jobsRef.current, now, reducedRef.current);
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        return;
      }
      measureLayout();
      const painted = drawFrame(now);
      if (painted && (jobsRef.current.length > 0 || now < transitionUntilRef.current)) {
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
  }, [measureLayout, drawFrame, ensureAnimationLoop]);

  // Enqueue a beam animation task
  const enqueueFlight = useCallback(
    (opts: {
      id: string;
      clientId: string;
      clientName: string;
      tokenId?: string | null;
      projectId?: string | null;
      serverId: string | null;
      serverKey?: string | null;
      toolName: string;
      blocked?: boolean;
      blockReason?: string;
      finished: boolean;
      ok: boolean;
      durationMs: number;
      preview?: boolean;
    }) => {
      const dark = isDarkRef.current;
      const clientVis = resolveClientVisual(opts.clientId, opts.clientName, opts.tokenId);
      const resolvedServerKey =
        opts.serverKey ?? resolveServerKeyFromCall(opts.serverId, clientVis.id, opts.projectId);
      const matchedSrv = resolvedServerKey
        ? serversRef.current.find((s) => getServerKey(s) === resolvedServerKey)
        : undefined;
      const serverHex = matchedSrv
        ? resolveServerNodeColorHex(matchedSrv)
        : opts.projectId
          ? resolveProjectColorHex(projectColorMapRef.current.get(opts.projectId))
          : opts.serverId
            ? resolveServerColorHex(opts.serverId)
            : dark
              ? '#fb7185'
              : '#e11d48';

      jobsRef.current.push({
        id: opts.id,
        clientId: clientVis.id,
        clientName: clientVis.name,
        tokenId: opts.tokenId ?? null,
        projectId: opts.projectId ?? null,
        clientColorHex: clientVis.colorHex,
        serverId: opts.serverId,
        serverLabel: opts.serverId,
        serverKey: resolvedServerKey,
        serverColorHex: serverHex,
        toolName: opts.toolName,
        start: performance.now(),
        ...DEFAULT_FLIGHT_TIMING,
        blocked: Boolean(opts.blocked),
        blockReason: opts.blockReason,
        preview: Boolean(opts.preview),
        finished: opts.finished,
        ok: opts.ok,
        durationMs: opts.durationMs,
        finishedElapsed: opts.finished ? 0 : null,
      });
      ensureAnimationLoop();
    },
    [ensureAnimationLoop, resolveClientVisual, resolveServerKeyFromCall, resolveServerNodeColorHex],
  );

  // Subscribe to `/api/v1/events` SSE stream, reusing the top-level shared connection when available
  useEffect(() => {
    let hasSyncedOnce = false;
    const handleEvent = (ev: GatewayEvent) => {
      if (ev.type === 'upstream_waking') {
        const sKey = `${ev.scope}/${ev.name}`;
        if (wakingTimersRef.current[sKey]) {
          window.clearTimeout(wakingTimersRef.current[sKey]);
        }
        setWakingServerKeys((prev) => (prev[sKey] ? prev : { ...prev, [sKey]: true }));
        wakingTimersRef.current[sKey] = window.setTimeout(() => {
          delete wakingTimersRef.current[sKey];
          setWakingServerKeys((prev) => {
            if (!prev[sKey]) return prev;
            const next = { ...prev };
            delete next[sKey];
            return next;
          });
        }, 15000);
        return;
      }
      if (ev.type === 'upstream_status_changed') {
        const sKey = `${ev.scope}/${ev.name}`;
        if (ev.status !== 'starting') {
          if (wakingTimersRef.current[sKey]) {
            window.clearTimeout(wakingTimersRef.current[sKey]);
            delete wakingTimersRef.current[sKey];
          }
          setWakingServerKeys((prev) => {
            if (!prev[sKey]) return prev;
            const next = { ...prev };
            delete next[sKey];
            return next;
          });
        }
        return;
      }
      if (ev.type === 'session_connected') {
        triggerImmediateOverviewRefresh();
        return;
      }
      if (ev.type === 'session_disconnected') {
        const evBaseId = stripClientScope(ev.clientId);
        const evProjectId = ev.projectId ?? extractClientScopeProject(ev.clientId);
        let dropped = false;
        for (const j of jobsRef.current) {
          if (j.preview) continue;
          const sameClient =
            j.clientId === ev.clientId ||
            stripClientScope(j.clientId) === evBaseId ||
            (ev.tokenId != null && j.tokenId?.toLowerCase() === ev.tokenId.toLowerCase());
          if (!sameClient) continue;
          const sameScope = evProjectId ? j.projectId === evProjectId : !j.projectId;
          if (sameScope) {
            j.disconnected = true;
            dropped = true;
          }
        }
        if (dropped) {
          ensureAnimationLoop();
        }
        triggerImmediateOverviewRefresh();
        return;
      }
      if (ev.type === 'call_started') {
        const evProjectId = ev.projectId ?? extractClientScopeProject(ev.clientId);
        if (
          isTopologyMissingCallTarget(
            ev.clientId,
            ev.clientName,
            ev.tokenId,
            ev.serverId,
            evProjectId,
          )
        ) {
          triggerImmediateOverviewRefresh();
        }
        enqueueFlight({
          id: ev.callId,
          clientId: ev.clientId,
          clientName: ev.clientName,
          tokenId: ev.tokenId,
          projectId: evProjectId,
          serverId: ev.serverId,
          toolName: ev.toolName,
          finished: false,
          ok: true,
          durationMs: 0,
          preview: false,
        });
        return;
      }
      if (ev.type === 'call_finished') {
        const baseId = stripClientScope(ev.clientId);
        const matchedCli =
          clientsRef.current.find((c) => c.id === ev.clientId || c.id === baseId) ||
          clientsRef.current.find((c) => c.name.toLowerCase() === ev.clientName.toLowerCase());
        const matchedTok = tokensRef.current.find(
          (t) => t.name.toLowerCase() === ev.clientName.toLowerCase(),
        );
        const matchedProjectId =
          matchedCli && matchedCli.scopes.length === 1
            ? (matchedCli.scopes[0].projectId ?? null)
            : null;
        const evProjectId = extractClientScopeProject(ev.clientId) ?? matchedProjectId;
        setLastLiveCall({
          clientId: ev.clientId,
          clientName: ev.clientName,
          clientKind: matchedCli?.clientKind ?? matchedTok?.clientKind ?? null,
          serverId: ev.serverId,
          toolName: ev.toolName,
          durationMs: ev.durationMs,
          ok: ev.ok,
          ts: Math.floor(ev.ts / 1000),
          projectId: evProjectId,
        });
        const existing = jobsRef.current.find((j) => j.id === ev.callId);
        if (existing) {
          existing.finished = true;
          existing.ok = ev.ok;
          existing.durationMs = ev.durationMs;
          existing.finishedElapsed = performance.now() - existing.start;
          ensureAnimationLoop();
        } else {
          enqueueFlight({
            id: ev.callId,
            clientId: ev.clientId,
            clientName: ev.clientName,
            projectId: evProjectId,
            serverId: ev.serverId,
            toolName: ev.toolName,
            finished: true,
            ok: ev.ok,
            durationMs: ev.durationMs,
            preview: false,
          });
        }
        if (
          isTopologyMissingCallTarget(
            ev.clientId,
            ev.clientName,
            matchedTok?.name ?? null,
            ev.serverId,
            evProjectId,
          )
        ) {
          triggerImmediateOverviewRefresh();
        } else {
          scheduleOverviewRefresh();
        }
        return;
      }
      if (ev.type === 'call_blocked') {
        enqueueFlight({
          id: `blk-${ev.ts}-${Math.random().toString(36).slice(2, 7)}`,
          clientId: ev.clientId,
          clientName: ev.clientName,
          tokenId: ev.tokenId,
          serverId: ev.serverId || null,
          toolName: ev.toolName,
          blocked: true,
          blockReason: ev.reason,
          finished: true,
          ok: false,
          durationMs: 0,
          preview: false,
        });
        scheduleOverviewRefresh();
      }
    };

    const unsubscribe = onSubscribeGatewayEvent
      ? onSubscribeGatewayEvent(handleEvent)
      : subscribeGatewayEvents(handleEvent, (connected) => {
          if (connected) {
            if (hasSyncedOnce) {
              triggerImmediateOverviewRefresh();
            } else {
              hasSyncedOnce = true;
            }
          }
        });

    let lastResumeSync = 0;
    const syncOnResume = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastResumeSync < 1500) return;
      lastResumeSync = now;
      triggerImmediateOverviewRefresh();
    };
    window.addEventListener('focus', syncOnResume);
    document.addEventListener('visibilitychange', syncOnResume);

    return () => {
      window.removeEventListener('focus', syncOnResume);
      document.removeEventListener('visibilitychange', syncOnResume);
      unsubscribe();
    };
  }, [
    enqueueFlight,
    ensureAnimationLoop,
    isTopologyMissingCallTarget,
    onSubscribeGatewayEvent,
    scheduleOverviewRefresh,
    triggerImmediateOverviewRefresh,
  ]);

  /** Find an online client node on the canvas */
  const findVisibleClient = useCallback(
    (clientId?: string | null, clientName?: string | null, tokenId?: string | null) => {
      // Match exact client ID and aggregate ID stripped of project scope
      if (clientId) {
        const baseId = stripClientScope(clientId);
        const byId = visibleClients.find((c) => c.id === clientId || c.id === baseId);
        if (byId) return byId;
      }
      // Lowercased token name
      const lowerToken = tokenId?.toLowerCase();
      // Lowercased client name
      const lowerName = clientName?.toLowerCase();
      return (
        visibleClients.find(
          (c) =>
            (lowerToken && c.tokenId?.toLowerCase() === lowerToken) ||
            (lowerName && c.name.toLowerCase() === lowerName) ||
            (lowerName && c.tokenId?.toLowerCase() === lowerName),
        ) || null
      );
    },
    [visibleClients],
  );

  /** Pick a demo-eligible service for a client */
  const pickServerForClient = useCallback(
    (client: OverviewClientItem) =>
      visibleServers.find((s) => isServerReachableByClient(client, s)) || null,
    [visibleServers],
  );

  /** Find the target service on canvas matching the latest call */
  const findVisibleServerForRecentCall = useCallback(
    (client: OverviewClientItem, call: RecentCallSummary): OverviewServerItem | null => {
      const targetName = call.serverId;
      if (call.projectId) {
        const projHit = visibleServers.find(
          (s) => s.scope === call.projectId && (s.rawName === targetName || s.id === targetName),
        );
        if (projHit) return projHit;
      }
      const reachableHit = visibleServers.find(
        (s) =>
          (s.rawName === targetName || s.id === targetName) && isServerReachableByClient(client, s),
      );
      if (reachableHit) return reachableHit;
      return visibleServers.find((s) => s.rawName === targetName || s.id === targetName) || null;
    },
    [visibleServers],
  );

  /** Check whether the target service has a valid anchor on the current canvas */
  const hasVisibleServerAnchor = (sKey: string, scope: string): boolean => {
    const groupedPid = serverToGroupProjectMap.get(sKey);
    if (groupedPid && !expandedProjects[groupedPid]) {
      return projectGroupRefs.current.has(groupedPid);
    }
    return serverCardRefs.current.has(sKey) || projectGroupRefs.current.has(scope);
  };

  /** Trigger replay or route preview animation */
  const handleReplayOrPreview = () => {
    if (effectiveRecentCall) {
      // Check whether the latest call's client is online
      const matchedClient = findVisibleClient(
        effectiveRecentCall.clientId,
        effectiveRecentCall.clientName,
      );
      if (!matchedClient || !clientCardRefs.current.has(matchedClient.id)) {
        appToast.info(
          t('overview.topology.recentClientDisconnected'),
          t('overview.topology.recentClientReconnectHint', {
            name: effectiveRecentCall.clientName,
          }),
        );
        return;
      }
      const matchedServer = findVisibleServerForRecentCall(matchedClient, effectiveRecentCall);
      const matchedServerKey = matchedServer ? getServerKey(matchedServer) : null;
      if (
        !matchedServer ||
        !matchedServerKey ||
        !hasVisibleServerAnchor(matchedServerKey, matchedServer.scope)
      ) {
        appToast.info(
          t('overview.topology.recentServerHidden'),
          t('overview.topology.recentServerHiddenDesc', { server: effectiveRecentCall.serverId }),
        );
        return;
      }
      enqueueFlight({
        id: `replay-${Date.now()}`,
        clientId: matchedClient.id,
        clientName: matchedClient.name,
        tokenId: matchedClient.tokenId,
        projectId: matchedServer.scope === 'global' ? null : matchedServer.scope,
        serverId: matchedServer.rawName,
        serverKey: matchedServerKey,
        toolName: effectiveRecentCall.toolName,
        finished: true,
        ok: effectiveRecentCall.ok,
        durationMs: Math.max(12, effectiveRecentCall.durationMs),
        preview: false,
      });
      return;
    }

    // Pick an online client to trigger preview
    const sampleClient = visibleClients[0];
    if (!sampleClient || !clientCardRefs.current.has(sampleClient.id)) {
      appToast.info(
        t('overview.topology.noClientsToast'),
        t('overview.topology.noClientsPreviewHint'),
      );
      return;
    }
    const sampleServer = pickServerForClient(sampleClient);
    const sampleServerKey = sampleServer ? getServerKey(sampleServer) : null;
    if (
      !sampleServer ||
      !sampleServerKey ||
      !hasVisibleServerAnchor(sampleServerKey, sampleServer.scope)
    ) {
      appToast.info(t('overview.topology.noServicesPreviewToast'));
      return;
    }
    enqueueFlight({
      id: `preview-${Date.now()}`,
      clientId: sampleClient.id,
      clientName: sampleClient.name,
      tokenId: sampleClient.tokenId,
      projectId: sampleServer.scope === 'global' ? null : sampleServer.scope,
      serverId: sampleServer.rawName,
      serverKey: sampleServerKey,
      toolName: sampleServer.lastTool || 'list_tools',
      finished: true,
      ok: true,
      durationMs: 148,
      preview: true,
    });
  };

  // Total count of currently online clients
  const onlineCount = onlineClients.length;

  const hoveredClientObj =
    hoverTarget?.kind === 'client'
      ? visibleClients.find((c) => c.id === hoverTarget.clientId) || null
      : null;
  const hoveredServerObj =
    hoverTarget?.kind === 'server'
      ? visibleServers.find((s) => getServerKey(s) === hoverTarget.serverKey) || null
      : null;
  const hoveredGroupObj =
    hoverTarget?.kind === 'project-group'
      ? rightNodes.find(
          (node): node is Extract<RightTopologyNode, { kind: 'project-group' }> =>
            node.kind === 'project-group' && node.projectId === hoverTarget.projectId,
        ) || null
      : null;
  const hasAnyHover = Boolean(hoveredClientObj || hoveredServerObj || hoveredGroupObj);

  const canReplayOrPreview =
    onlineCount > 0 && (Boolean(effectiveRecentCall) || visibleServers.length > 0);

  return (
    <section
      className={cn(
        'rounded-[14px] border px-[18px] pt-[16px] pb-[14px] transition-colors',
        isDark
          ? 'border-white/[0.085] bg-[#131418] text-[#f3f4f6] shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_16px_38px_-16px_rgba(0,0,0,0.72)]'
          : 'border-[#111214]/[0.085] bg-white text-[#111214] shadow-[0_1px_2px_rgba(15,23,42,0.04),0_12px_30px_-18px_rgba(15,23,42,0.14)]',
      )}
    >
      <RouteTopologyHeader
        onlineCount={onlineCount}
        mcpBaseUrl={mcpBaseUrl}
        isDark={isDark}
        reducedMotion={reducedMotion}
        hasRecentCall={Boolean(effectiveRecentCall)}
        canReplayOrPreview={canReplayOrPreview}
        onReplayOrPreview={handleReplayOrPreview}
      />

      {/* Main topology canvas: strictly symmetric three columns with center hub locked at 50% / 50% */}
      <div
        ref={vpRef}
        className={cn(
          'relative flex w-full items-stretch justify-between overflow-hidden rounded-[12px] border',
          onlineCount === 0 ? 'min-h-[140px] px-5 py-4' : 'min-h-[316px] p-5',
          isDark ? 'border-white/[0.085] bg-[#171920]' : 'border-[#111214]/[0.085] bg-[#f8f9fa]',
        )}
      >
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute inset-0 z-[2] h-full w-full"
        />

        {/* Left column: connected clients, equal width and symmetric with right column */}
        <div className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center">
          <div
            ref={leftStackRef}
            className="flex w-full flex-col"
            style={{ gap: `${leftGapPx}px` }}
          >
            {visibleClients.length === 0 ? (
              <RouteTopologyEmptyPlaceholder
                side="left"
                buttonRef={leftEmptyRef}
                label={t('overview.topology.emptyClients')}
                isDark={isDark}
                onClick={() => onNavigateTab('tokens')}
              />
            ) : (
              visibleClients.map((client) => {
                const col = resolveTokenColorHex(client.color, client.name);
                const clientMatchedHover = hoveredClientObj
                  ? hoveredClientObj.id === client.id
                  : hoveredServerObj
                    ? isServerReachableByClient(client, hoveredServerObj)
                    : hoveredGroupObj
                      ? hoveredGroupObj.servers.some((s) => isServerReachableByClient(client, s))
                      : true;
                const dimmed = hasAnyHover && !clientMatchedHover;
                const scopes = resolveClientScopes(client);
                const visibleScopes = scopes.slice(0, 2);
                const extraScopeCount = Math.max(0, scopes.length - visibleScopes.length);
                const singleProjectId = scopes.length === 1 ? (scopes[0].projectId ?? null) : null;
                const scopeTagMaxWidth =
                  extraScopeCount > 0
                    ? 'max-w-[58px]'
                    : visibleScopes.length > 1
                      ? 'max-w-[76px]'
                      : 'max-w-[108px]';
                return (
                  <div
                    key={client.id}
                    ref={(el) => {
                      if (el) clientCardRefs.current.set(client.id, el);
                      else clientCardRefs.current.delete(client.id);
                    }}
                    onMouseEnter={() => setHoverTarget({ kind: 'client', clientId: client.id })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => {
                      if (singleProjectId) {
                        onNavigateTab('projects', singleProjectId);
                      } else {
                        onNavigateTab('tokens');
                      }
                    }}
                    className={cn(
                      'relative w-full rounded-[10px] border px-[11px] pt-[9px] pb-[8px] transition-[border-color,box-shadow,opacity] duration-180 cursor-pointer',
                      isDark
                        ? 'border-white/[0.07] bg-[#1b1d25] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] hover:border-white/[0.14]'
                        : 'border-[#111214]/[0.07] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[#111214]/[0.14]',
                      dimmed && 'opacity-[0.28]',
                    )}
                  >
                    {/* Inner 6px connection port dot */}
                    <span
                      ref={(el) => {
                        if (el) clientPortRefs.current.set(client.id, el);
                        else clientPortRefs.current.delete(client.id);
                      }}
                      className={cn(
                        'absolute top-1/2 right-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
                        isDark
                          ? 'border-white/[0.19] bg-[#1b1d25]'
                          : 'border-[#111214]/[0.18] bg-white',
                      )}
                    />

                    {/* Main row aligned in height with right-side service cards */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <ClientAvatar
                          name={client.name}
                          clientKind={client.clientKind}
                          colorHex={col}
                          isDark={isDark}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="truncate text-[0.75rem] leading-[1.2] font-semibold">
                              {client.name}
                            </div>
                          </div>
                          <div className="mt-[3px] flex min-w-0 items-center gap-1 text-[0.59375rem] leading-[1.2] tabular-nums">
                            <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                              {visibleScopes.map((sc) => {
                                const isGlobalScope = sc.scope === 'global' || !sc.projectId;
                                const scopeLabel = formatScopeLabel(sc);
                                const projTone = !isGlobalScope
                                  ? resolveProjectTagStyle(
                                      projectColorMap.get(sc.projectId || sc.scope),
                                      isDark,
                                    )
                                  : null;
                                return (
                                  <span
                                    key={sc.scope}
                                    title={scopeLabel}
                                    className={cn(
                                      'inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-[1px] text-[0.59375rem] leading-[1.2] font-medium',
                                      scopeTagMaxWidth,
                                      isGlobalScope &&
                                        (isDark
                                          ? 'border-white/[0.1] bg-white/[0.06] text-[#c7cdd9]'
                                          : 'border-[#111214]/[0.1] bg-[#f1f2f5] text-[#4b505c]'),
                                    )}
                                    style={
                                      projTone
                                        ? {
                                            backgroundColor: projTone.backgroundColor,
                                            borderColor: projTone.borderColor,
                                            color: projTone.color,
                                          }
                                        : undefined
                                    }
                                  >
                                    {projTone && (
                                      <span
                                        className="size-[5px] shrink-0 rounded-full"
                                        style={{ backgroundColor: projTone.hex }}
                                      />
                                    )}
                                    <span className="truncate">{scopeLabel}</span>
                                  </span>
                                );
                              })}
                              {extraScopeCount > 0 && (
                                <Tooltip
                                  content={scopes.map(formatScopeLabel).join(' · ')}
                                  side="top"
                                  sideOffset={5}
                                >
                                  <span
                                    className={cn(
                                      'inline-flex shrink-0 items-center rounded-md border px-1 py-[1px] text-[0.59375rem] leading-[1.2] font-medium',
                                      isDark
                                        ? 'border-white/[0.1] bg-white/[0.06] text-[#b0b7c6]'
                                        : 'border-[#111214]/[0.1] bg-[#f1f2f5] text-[#4b505c]',
                                    )}
                                  >
                                    +{extraScopeCount}
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                            <span
                              className={cn(
                                'ml-auto inline-flex shrink-0 items-center gap-1 font-medium',
                                isDark ? 'text-[#34d399]' : 'text-[#059669]',
                              )}
                            >
                              <span className="size-[5px] shrink-0 rounded-full bg-[#10b981]" />
                              {t('overview.topology.connectedBadge')}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Dashed divider footer, matching 22px height on left and right */}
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
                        {client.tokenSuffix || client.lastTool || 'default'}
                      </span>
                      <span
                        ref={(el) => {
                          if (el) clientStatRefs.current.set(client.id, el);
                          else clientStatRefs.current.delete(client.id);
                        }}
                        title={
                          client.lastLatencyMs != null
                            ? formatDurationExactMs(client.lastLatencyMs)
                            : undefined
                        }
                        className={cn(
                          'shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums',
                          isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                        )}
                      >
                        <FlightTextSlot>
                          {client.lastLatencyMs != null
                            ? formatDuration(client.lastLatencyMs)
                            : t('overview.topology.idle')}
                        </FlightTextSlot>
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Center anchor vertically aligned to midpoint of visible right ports with external labels */}
        <div
          ref={hubAnchorRef}
          className="pointer-events-none absolute top-1/2 left-1/2 z-[5] -translate-x-1/2 -translate-y-1/2"
        >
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

        {/* Right column: MCP services and project groups, strictly symmetric with left column */}
        <div
          className="relative z-[4] flex w-[236px] shrink-0 flex-col justify-center"
          style={{ gap: `${rightGapPx}px` }}
        >
          {rightNodes.length === 0 ? (
            <RouteTopologyEmptyPlaceholder
              side="right"
              buttonRef={rightEmptyRef}
              label={t('overview.topology.emptyServers')}
              isDark={isDark}
              onClick={() => onNavigateTab('upstreams')}
            />
          ) : (
            (() => {
              const renderServerCard = (srv: OverviewServerItem, isGroupChild = false) => {
                const sKey = getServerKey(srv);
                const isGlobal = srv.scope === 'global';
                const projTone = !isGlobal
                  ? resolveProjectTagStyle(
                      projectColorMap.get(srv.scope) ?? srv.projectColor,
                      isDark,
                    )
                  : null;
                const health = resolveUpstreamHealth(srv);
                const hasTools = srv.enabled && health !== 'unprobed';
                const matchedHover = hoveredClientObj
                  ? isServerReachableByClient(hoveredClientObj, srv)
                  : hoveredServerObj
                    ? getServerKey(hoveredServerObj) === sKey
                    : hoveredGroupObj
                      ? hoveredGroupObj.projectId === srv.scope && srv.enabled
                      : true;
                const dimmed = (hasAnyHover && !matchedHover) || !srv.enabled;
                const scopeTagText = isGlobal
                  ? t('common.global')
                  : t('overview.topology.projectTag', {
                      name:
                        srv.projectName ||
                        projectNameMap.get(srv.scope) ||
                        srv.projectId ||
                        srv.scope,
                    });
                const statusMeta = getUpstreamStatusMeta(srv.status, srv.transport, srv.managed);
                const isErrored = isTrueOfflineUpstream(srv);
                const isWaking = Boolean(wakingServerKeys[sKey]) || srv.status === 'starting';
                const dotMeta = isWaking
                  ? getUpstreamStatusMeta('starting', srv.transport, srv.managed)
                  : statusMeta;
                const isSleeping = srv.status === 'sleeping';
                const memLabel =
                  srv.lifecycle?.memoryBytes != null
                    ? formatMemoryBytes(srv.lifecycle.memoryBytes)
                    : null;

                return (
                  <div
                    key={sKey}
                    ref={(el) => {
                      if (el) serverCardRefs.current.set(sKey, el);
                      else serverCardRefs.current.delete(sKey);
                    }}
                    onMouseEnter={() => setHoverTarget({ kind: 'server', serverKey: sKey })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => onOpenUpstream(srv.scope, srv.rawName)}
                    className={cn(
                      'relative w-full border transition-[border-color,box-shadow,opacity] duration-180 cursor-pointer',
                      isGroupChild
                        ? 'rounded-[8px] px-[9px] pt-[7px] pb-[6px]'
                        : 'rounded-[10px] px-[11px] pt-[9px] pb-[8px]',
                      isDark
                        ? 'border-white/[0.065] bg-[#1b1d25] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] hover:border-white/[0.14]'
                        : 'border-[#111214]/[0.068] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:border-[#111214]/[0.14]',
                      dimmed && 'opacity-[0.28]',
                    )}
                  >
                    {/* Standalone cards keep left 6px port dot; grouped cards mount ports along outer frame edge */}
                    {!isGroupChild && (
                      <span
                        ref={(el) => {
                          if (el) serverPortRefs.current.set(sKey, el);
                          else serverPortRefs.current.delete(sKey);
                        }}
                        className={cn(
                          'absolute top-1/2 left-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
                          isDark
                            ? 'border-white/[0.19] bg-[#1b1d25]'
                            : 'border-[#111214]/[0.18] bg-white',
                        )}
                      />
                    )}

                    {/* Main row */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <UpstreamIcon
                          icon={srv.icon}
                          size="xs"
                          className={isGroupChild ? 'size-[22px] rounded-[6px]' : undefined}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <div
                              className={cn(
                                'truncate leading-[1.2] font-semibold',
                                isGroupChild ? 'text-[0.71875rem]' : 'text-[0.75rem]',
                              )}
                            >
                              {srv.name}
                            </div>
                            {!isGroupChild && (
                              <span
                                role="img"
                                title={dotMeta.label}
                                aria-label={dotMeta.label}
                                className={cn('size-[7px] shrink-0 rounded-full', dotMeta.dotClass)}
                              />
                            )}
                          </div>
                          <div
                            className={cn(
                              'mt-[3px] flex items-center gap-[5px] text-[0.625rem] leading-[1.2] tabular-nums',
                              isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
                            )}
                          >
                            {!isGroupChild && !isGlobal && (
                              <span
                                title={scopeTagText}
                                className="inline-flex max-w-[104px] shrink-0 items-center gap-1 rounded-md border px-1.5 py-[1px] text-[0.59375rem] leading-[1.2] font-medium"
                                style={
                                  projTone
                                    ? {
                                        backgroundColor: projTone.backgroundColor,
                                        borderColor: projTone.borderColor,
                                        color: projTone.color,
                                      }
                                    : undefined
                                }
                              >
                                {projTone && (
                                  <span
                                    className="size-[5px] shrink-0 rounded-full"
                                    style={{ backgroundColor: projTone.hex }}
                                  />
                                )}
                                <span className="truncate">{scopeTagText}</span>
                              </span>
                            )}
                            <span className="truncate">
                              {srv.transport.toUpperCase()} ·{' '}
                              {hasTools ? formatToolCount(srv.toolCount) : statusMeta.label}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Dashed divider footer */}
                    <div
                      className={cn(
                        'flex items-center justify-between gap-1.5 border-t border-dashed text-[0.625rem]',
                        isGroupChild
                          ? 'mt-[6px] min-h-[20px] pt-[4px]'
                          : 'mt-[7px] min-h-[22px] pt-[5px]',
                        isDark ? 'border-white/[0.085]' : 'border-[#111214]/[0.085]',
                      )}
                    >
                      <span
                        ref={(el) => {
                          if (el) serverChipRefs.current.set(sKey, el);
                          else serverChipRefs.current.delete(sKey);
                        }}
                        className={cn(
                          'max-w-[132px] truncate rounded-[4px] border border-transparent px-[6px] py-[1px] font-mono text-[0.59375rem] transition-colors',
                          srv.lastTool &&
                            (isDark
                              ? 'bg-white/[0.07] text-[#b0b7c6]'
                              : 'bg-[#f1f2f5] text-[#4b505c]'),
                        )}
                      >
                        <FlightTextSlot>{srv.lastTool ?? ''}</FlightTextSlot>
                      </span>
                      <span
                        ref={(el) => {
                          if (el) serverStatRefs.current.set(sKey, el);
                          else serverStatRefs.current.delete(sKey);
                        }}
                        title={
                          isWaking
                            ? t('overview.topology.startingService')
                            : !isErrored && srv.lastLatencyMs != null
                              ? [
                                  formatDurationExactMs(srv.lastLatencyMs),
                                  memLabel
                                    ? t('overview.topology.memoryPrefix', { mem: memLabel })
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')
                              : memLabel
                                ? t('overview.topology.memoryPrefix', { mem: memLabel })
                                : undefined
                        }
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[0.625rem] tabular-nums',
                          isWaking
                            ? isDark
                              ? 'font-medium text-amber-300'
                              : 'font-medium text-amber-700'
                            : isErrored
                              ? isDark
                                ? 'text-[#fb7185]'
                                : 'text-[#e11d48]'
                              : isDark
                                ? 'text-[#757e91]'
                                : 'text-[#7d8494]',
                        )}
                      >
                        <FlightTextSlot baseClassName="inline-flex items-center gap-1">
                          {isWaking ? (
                            <>
                              <span
                                aria-hidden="true"
                                className={cn(
                                  'size-[5px] rounded-full bg-amber-500',
                                  !reducedMotion && 'animate-pulse',
                                )}
                              />
                              {dotMeta.label}
                            </>
                          ) : isErrored || isSleeping ? (
                            statusMeta.label
                          ) : srv.lastLatencyMs != null ? (
                            formatDuration(srv.lastLatencyMs)
                          ) : (
                            statusMeta.label
                          )}
                        </FlightTextSlot>
                      </span>
                    </div>
                  </div>
                );
              };

              return rightNodes.map((node) => {
                if (node.kind === 'single') {
                  return renderServerCard(node.server, false);
                }

                const isExpanded = Boolean(expandedProjects[node.projectId]);
                const projTone = resolveProjectTagStyle(node.projectColor, isDark);
                const groupMatchedHover = hoveredClientObj
                  ? node.servers.some((s) => isServerReachableByClient(hoveredClientObj, s))
                  : hoveredGroupObj
                    ? hoveredGroupObj.projectId === node.projectId
                    : hoveredServerObj
                      ? hoveredServerObj.scope === node.projectId
                      : true;
                const groupDimmed = hasAnyHover && !groupMatchedHover;
                const groupHoverBorder =
                  hasAnyHover && groupMatchedHover
                    ? withHexAlpha(projTone.hex, isDark ? '52' : '47')
                    : '';
                const latestCallLabel = node.latestServer?.lastTool
                  ? `${node.latestServer.rawName} · ${node.latestServer.lastTool}`
                  : '';
                const latestLatencyMs = node.latestServer?.lastLatencyMs ?? null;
                const groupIcon = node.latestServer?.icon ?? node.servers[0]?.icon;

                if (isExpanded) {
                  return (
                    <div
                      key={`group-${node.projectId}`}
                      ref={(el) => {
                        if (el) projectGroupWrapRefs.current.set(node.projectId, el);
                        else projectGroupWrapRefs.current.delete(node.projectId);
                      }}
                      data-hover-border={groupHoverBorder}
                      style={groupHoverBorder ? { borderColor: groupHoverBorder } : undefined}
                      className={cn(
                        'relative w-full rounded-[11px] border border-border/75 bg-card-subtle p-1.5 transition-[border-color,opacity] duration-180',
                        groupDimmed && 'opacity-[0.34]',
                      )}
                    >
                      {/* Expanded child service ports align with outer frame left edge, collinear with global service cards */}
                      {node.servers.map((srv) => {
                        const sKey = getServerKey(srv);
                        const matched = hoveredClientObj
                          ? isServerReachableByClient(hoveredClientObj, srv)
                          : hoveredServerObj
                            ? getServerKey(hoveredServerObj) === sKey
                            : hoveredGroupObj
                              ? hoveredGroupObj.projectId === node.projectId && srv.enabled
                              : true;
                        const childDimmed = (hasAnyHover && !matched) || !srv.enabled;
                        return (
                          <span
                            key={`group-port-${sKey}`}
                            ref={(el) => {
                              if (el) serverPortRefs.current.set(sKey, el);
                              else serverPortRefs.current.delete(sKey);
                            }}
                            style={{ top: '50%' }}
                            className={cn(
                              'pointer-events-none absolute left-[-3.5px] z-[6] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
                              isDark
                                ? 'border-white/[0.19] bg-[#1b1d25]'
                                : 'border-[#111214]/[0.18] bg-white',
                              childDimmed && 'opacity-[0.35]',
                            )}
                          />
                        );
                      })}

                      {/* Expanded compact project header row */}
                      <div
                        role="button"
                        tabIndex={0}
                        aria-expanded={true}
                        onMouseEnter={() =>
                          setHoverTarget({ kind: 'project-group', projectId: node.projectId })
                        }
                        onMouseLeave={() => setHoverTarget(null)}
                        onClick={() => toggleProjectGroup(node.projectId)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            toggleProjectGroup(node.projectId);
                          }
                        }}
                        className="flex items-center justify-between gap-1.5 rounded-[7px] px-1.5 py-1 transition-colors hover:bg-surface-hover cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className="size-[7px] shrink-0 rounded-full"
                            style={{ backgroundColor: projTone.hex }}
                          />
                          <span className="truncate text-[0.71875rem] leading-[1.2] font-semibold">
                            {node.projectName}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            className={cn(
                              'text-[0.59375rem] tabular-nums',
                              isDark ? 'text-[#8f97a8]' : 'text-[#6b7280]',
                            )}
                          >
                            {t('overview.topology.groupExpandedStat', {
                              tools: formatToolCount(node.totalTools),
                              ready: node.readyCount,
                              total: node.servers.length,
                            })}
                          </span>
                          <CaretDown
                            weight="bold"
                            className={cn(
                              'size-3 shrink-0 rotate-180 transition-transform',
                              reducedMotion ? 'duration-0' : 'duration-200',
                              isDark ? 'text-[#8f97a8]' : 'text-[#6b7280]',
                            )}
                          />
                        </div>
                      </div>

                      {/* Expanded compact child service card */}
                      <div className="mt-1.5 space-y-1.5">
                        {node.servers.map((srv) => renderServerCard(srv, true))}
                      </div>
                    </div>
                  );
                }

                return (
                  <RouteTopologyCollapsedProjectCard
                    key={`group-${node.projectId}`}
                    projectId={node.projectId}
                    projectName={node.projectName}
                    projTone={projTone}
                    groupIcon={groupIcon}
                    serviceCountLabel={formatServiceCount(node.servers.length)}
                    collapsedStatText={t('overview.topology.groupCollapsedStat', {
                      tools: formatToolCount(node.totalTools),
                      ready: node.readyCount,
                      total: node.servers.length,
                    })}
                    latestCallLabel={latestCallLabel}
                    latestLatencyMs={latestLatencyMs}
                    readyCount={node.readyCount}
                    serverCount={node.servers.length}
                    groupHoverBorder={groupHoverBorder}
                    groupDimmed={groupDimmed}
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                    onCardRef={(el) => {
                      if (el) projectGroupRefs.current.set(node.projectId, el);
                      else projectGroupRefs.current.delete(node.projectId);
                    }}
                    onPortRef={(el) => {
                      if (el) projectGroupPortRefs.current.set(node.projectId, el);
                      else projectGroupPortRefs.current.delete(node.projectId);
                    }}
                    onChipRef={(el) => {
                      if (el) projectGroupChipRefs.current.set(node.projectId, el);
                      else projectGroupChipRefs.current.delete(node.projectId);
                    }}
                    onStatRef={(el) => {
                      if (el) projectGroupStatRefs.current.set(node.projectId, el);
                      else projectGroupStatRefs.current.delete(node.projectId);
                    }}
                    onMouseEnter={() =>
                      setHoverTarget({ kind: 'project-group', projectId: node.projectId })
                    }
                    onMouseLeave={() => setHoverTarget(null)}
                    onToggle={() => toggleProjectGroup(node.projectId)}
                  />
                );
              });
            })()
          )}
        </div>
      </div>

      <RouteTopologyFooter
        effectiveRecentCall={effectiveRecentCall}
        recentCallSummaryText={recentCallSummaryText}
        recentCallSummaryTitle={recentCallSummaryTitle}
        isDark={isDark}
        footLogRef={footLogRef}
        onOpenCalls={() => onNavigateTab('calls')}
      />
    </section>
  );
}
