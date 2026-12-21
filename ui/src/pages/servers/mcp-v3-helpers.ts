import type { ProjectScope, ProjectSummary, TransportKind, UpstreamDef } from '@/lib/api';
import { formatUpstreamEndpoint, parseKvInput } from '@/lib/format';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { parseSmartPasteInput } from '@/lib/upstream-command';
import { resolveUpstreamHealth, type UpstreamHealthState } from '@/lib/upstream-health';
import {
  resolveCandidateServiceName,
  serializeUpstreamToJson,
  suggestUpstreamSlug,
} from '@/lib/upstream-json';
import type { McpV3Messages } from '@/locales/v3/mcp-redesign';
import { resolveUpstreamNote, type UpstreamSummaryV3 } from './mcp-v3-api';

export type McpStatusFilter = 'all' | 'active' | 'offline' | 'disabled';
export type McpViewMode = 'card' | 'list';
export type McpProjectMeta = Pick<ProjectSummary, 'id' | 'name' | 'color' | 'note'>;

export interface McpScopeGroup {
  id: string;
  kind: 'global' | 'project' | 'unassigned';
  title: string;
  projectId?: string;
  color?: string | null;
  note?: string | null;
  items: UpstreamSummaryV3[];
}

export interface ParsedMcpCandidate {
  name: string;
  transport: TransportKind;
  command: string;
  args: string[];
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  cwd?: string;
  summary: string;
}

/** Return true when a service runs a locally managed process or stdio child */
export function isManagedMcpService(item: {
  transport?: TransportKind;
  managed?: boolean | null;
  definition?: Pick<UpstreamDef, 'transport' | 'managed'>;
}): boolean {
  if (item.managed) return true;
  if (item.definition?.managed?.enabled) return true;
  return (item.transport ?? item.definition?.transport) === 'stdio';
}

/** Determine if a service health bucket counts as active (running or ready) */
export function isActiveMcpHealth(health: UpstreamHealthState): boolean {
  return health === 'running' || health === 'ready';
}

/** Partition all five health states across mutually exclusive status filters */
export function matchesMcpStatusFilter(
  health: UpstreamHealthState,
  statusFilter: McpStatusFilter,
): boolean {
  if (statusFilter === 'all') return true;
  if (statusFilter === 'active') return isActiveMcpHealth(health);
  if (statusFilter === 'disabled') return health === 'disabled';
  return health !== 'disabled' && !isActiveMcpHealth(health);
}

export { formatConciseMcpTargetSummary, formatMcpTransportLabel } from '@/lib/mcp-target-summary';

/** Filter MCP services by status filter and search query */
export function filterMcpServices(
  items: readonly UpstreamSummaryV3[],
  query: string,
  statusFilter: McpStatusFilter,
  projectMetaMap: ReadonlyMap<string, McpProjectMeta>,
): UpstreamSummaryV3[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    const health = resolveUpstreamHealth(item);
    if (!matchesMcpStatusFilter(health, statusFilter)) return false;
    if (!q) return true;
    const endpoint = formatUpstreamEndpoint(item.definition).toLowerCase();
    const title = (item.title ?? '').toLowerCase();
    const desc = (item.description ?? item.definition.description ?? '').toLowerCase();
    const note = resolveUpstreamNote(item).toLowerCase();
    const scope = resolveUpstreamProjectScope(item);
    const projectMatch = scope.projects.some((pid) => {
      if (pid.toLowerCase().includes(q)) return true;
      const pname = projectMetaMap.get(pid)?.name?.toLowerCase();
      return Boolean(pname?.includes(q));
    });
    return (
      item.name.toLowerCase().includes(q) ||
      title.includes(q) ||
      desc.includes(q) ||
      note.includes(q) ||
      endpoint.includes(q) ||
      projectMatch
    );
  });
}

/** Group MCP services by scope in order: Global -> registered projects -> Unbound */
export function buildMcpScopeGroups(
  items: readonly UpstreamSummaryV3[],
  projects: readonly McpProjectMeta[],
  text: McpV3Messages,
): McpScopeGroup[] {
  const projectMap = new Map<string, McpProjectMeta>();
  const projectOrder: string[] = [];
  for (const p of projects) {
    projectMap.set(p.id, p);
    projectOrder.push(p.id);
  }

  const globalItems: UpstreamSummaryV3[] = [];
  const projectBuckets = new Map<string, UpstreamSummaryV3[]>();
  const unassignedItems: UpstreamSummaryV3[] = [];

  for (const item of items) {
    const scope: ProjectScope = resolveUpstreamProjectScope(item);
    if (scope.mode === 'all') {
      globalItems.push(item);
    } else if (scope.mode === 'selected' && scope.projects.length > 0) {
      const primaryPid = scope.projects.find((pid) => projectMap.has(pid)) ?? scope.projects[0];
      const list = projectBuckets.get(primaryPid) ?? [];
      list.push(item);
      projectBuckets.set(primaryPid, list);
    } else {
      unassignedItems.push(item);
    }
  }

  const groups: McpScopeGroup[] = [];
  if (globalItems.length > 0) {
    groups.push({
      id: 'global',
      kind: 'global',
      title: text.groups.global,
      items: globalItems,
    });
  }

  const emittedProjects = new Set<string>();
  for (const pid of projectOrder) {
    const bucket = projectBuckets.get(pid);
    if (!bucket || bucket.length === 0) continue;
    emittedProjects.add(pid);
    const meta = projectMap.get(pid);
    groups.push({
      id: `proj:${pid}`,
      kind: 'project',
      title: meta?.name?.trim() || pid,
      projectId: pid,
      color: meta?.color,
      note: meta?.note?.trim() || null,
      items: bucket,
    });
  }
  for (const [pid, bucket] of projectBuckets.entries()) {
    if (emittedProjects.has(pid) || bucket.length === 0) continue;
    groups.push({
      id: `proj:${pid}`,
      kind: 'project',
      title: pid,
      projectId: pid,
      color: null,
      items: bucket,
    });
  }

  if (unassignedItems.length > 0) {
    groups.push({
      id: 'unassigned',
      kind: 'unassigned',
      title: text.groups.unassigned,
      items: unassignedItems,
    });
  }

  return groups;
}

/** Parse pasted mcpServers JSON, npx/uvx/CLI command, or HTTP/SSE URL into form fields */
export function parseSmartPasteMcpConfig(raw: string): ParsedMcpCandidate | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hit = parseSmartPasteInput(trimmed);
  if (!hit) return null;

  if (hit.kind === 'json') {
    const d = hit.candidate.draft;
    const name = resolveCandidateServiceName(hit.candidate) || 'custom-mcp';
    const args = d.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const env = parseKvInput(d.envText).map;
    const headers = parseKvInput(d.headersText).map;
    return {
      name,
      transport: d.transport,
      command: d.command ?? '',
      args,
      url: d.url ?? '',
      env,
      headers,
      cwd: d.cwd || undefined,
      summary: hit.summary,
    };
  }

  if (hit.kind === 'url') {
    return {
      name: hit.suggestedName || 'remote-mcp',
      transport: hit.transport,
      command: '',
      args: [],
      url: hit.url,
      env: {},
      headers: { ...hit.headers },
      summary: hit.summary,
    };
  }

  let inferredName = hit.suggestedName || suggestUpstreamSlug(hit.command) || 'local-mcp';
  if (inferredName === 'mcp') {
    const scopedPkg = hit.args.find((arg) => /^@[^/]+\/mcp(?:@|$)/i.test(arg.trim()));
    if (scopedPkg) {
      const scopeMatch = /^@([^/]+)\//.exec(scopedPkg.trim());
      const fromScope = scopeMatch ? suggestUpstreamSlug(scopeMatch[1]) : null;
      if (fromScope) inferredName = fromScope;
    }
  }

  return {
    name: inferredName,
    transport: 'stdio',
    command: hit.command,
    args: [...hit.args],
    url: '',
    env: { ...hit.env },
    headers: {},
    summary: hit.summary,
  };
}

/** Build a clean copyable standard `mcpServers` JSON representation */
export function buildStandardMcpJson(name: string, definition: UpstreamDef): string {
  return serializeUpstreamToJson(name, definition);
}
