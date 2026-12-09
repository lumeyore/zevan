import type {
  ImportCandidate,
  ImportScopeKind,
  ResolvedLanguage,
  ScanResult,
  ShareScope,
  TransportKind,
  UpstreamDef,
  UpstreamSummary,
} from '@/lib/api';
import { validateProjectId } from '@/lib/format';
import { selectPluralTemplate } from '@/lib/locale-core';
import { getActiveLocale, translateForLocale } from '@/lib/locale-store';

/** Comparable redacted configuration fields */
export interface ComparableImportConfigInput {
  transport: TransportKind;
  command?: string | null;
  args?: readonly string[];
  cwd?: string | null;
  url?: string | null;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

/** Single source record attached to a grouped import variant. */
export interface ImportVariantSource {
  sourceLabel: string;
  clientName?: string;
  scopeKind?: ImportScopeKind;
  sourcePath: string;
  sourceModifiedAt?: number | null;
}

/** Import candidate variant grouped by content fingerprint */
export interface ImportCandidateVariant {
  fingerprint: string;
  representative: ImportCandidate;
  sources: ImportVariantSource[];
  latestModifiedAt: number | null;
}

export type ImportCardKind = 'single' | 'merged' | 'conflict';

/** Import group merged by scope and service name */
export interface ImportCardGroup {
  id: string;
  kind: ImportCardKind;
  suggestedScope: string;
  suggestedName: string;
  rawCount: number;
  variants: ImportCandidateVariant[];
  defaultVariantIndex: number;
  initialManagedUpstream: UpstreamSummary | null;
}

/** Editable state for an import list row */
export interface EditableImportCardState {
  selected: boolean;
  scope: string;
  name: string;
  share: ShareScope;
  chosenVariantIndex: number;
  editOpen: boolean;
  diffOpen: boolean;
  diffTab: 'conflict' | 'managed';
  testState: 'idle' | 'loading' | 'success' | 'error';
  testOutcome?: { ok: boolean; msg: string };
}

/** Single key-value row in side-by-side config comparison */
export interface AlignedConfigFieldRow {
  key: string;
  values: Array<string | null>;
  differs: boolean;
}

/** Client filter summary for config import sources */
export interface ImportClientFilterSummary {
  hitClients: Array<{ client: string; count: number }>;
  unhitClients: Array<{ client: string; paths: string[] }>;
}

/** Convert an import candidate into comparable redacted config from backend */
export function toRedactedComparableConfig(c: ImportCandidate): ComparableImportConfigInput {
  return {
    transport: c.transport,
    command: c.redacted.command,
    args: c.redacted.args,
    cwd: c.redacted.cwd,
    url: c.redacted.url,
    env: c.redacted.env,
    headers: c.redacted.headers,
  };
}

/** Read backend-generated redacted endpoint summary for an import candidate */
export function formatRedactedImportEndpoint(candidate: Pick<ImportCandidate, 'redacted'>): string {
  return candidate.redacted.endpointSummary;
}

/** Extract structured field map from a single redacted configuration */
function extractComparableConfigMap(cfg: ComparableImportConfigInput): {
  baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>>;
  envFields: Map<string, string>;
  headerFields: Map<string, string>;
} {
  const baseFields: Partial<Record<'transport' | 'command' | 'args' | 'cwd' | 'url', string>> = {
    transport: cfg.transport,
  };
  if (cfg.transport === 'stdio') {
    const cmd = (cfg.command || '').trim();
    if (cmd) baseFields.command = cmd;
    const args = cfg.args || [];
    if (args.length > 0) baseFields.args = args.join(' ');
    const cwd = (cfg.cwd || '').trim();
    if (cwd) baseFields.cwd = cwd;
  } else {
    const url = (cfg.url || '').trim();
    if (url) baseFields.url = url;
  }
  const envFields = new Map<string, string>();
  for (const [key, val] of Object.entries(cfg.env || {}).sort(([a], [b]) => a.localeCompare(b))) {
    envFields.set(key, val);
  }
  const headerFields = new Map<string, string>();
  for (const [key, val] of Object.entries(cfg.headers || {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    headerFields.set(key, val);
  }
  return { baseFields, envFields, headerFields };
}

/** Build aligned redacted key-value comparison rows across multiple configs */
export function buildSideBySideConfigComparison(
  configs: readonly ComparableImportConfigInput[],
): AlignedConfigFieldRow[] {
  const maps = configs.map((cfg) => extractComparableConfigMap(cfg));
  const rows: AlignedConfigFieldRow[] = [];
  const pushRow = (key: string, values: Array<string | null>) => {
    const distinct = new Set(values.map((v) => (v === null ? '__ABSENT__' : v)));
    rows.push({ key, values, differs: distinct.size > 1 });
  };
  const orderedBaseKeys: Array<'transport' | 'command' | 'args' | 'cwd' | 'url'> = [
    'transport',
    'command',
    'args',
    'cwd',
    'url',
  ];
  for (const key of orderedBaseKeys) {
    const values = maps.map((m) => m.baseFields[key] ?? null);
    if (key === 'transport' || values.some((v) => v !== null)) pushRow(key, values);
  }
  const envKeySet = new Set<string>();
  for (const m of maps) for (const k of m.envFields.keys()) envKeySet.add(k);
  for (const envKey of Array.from(envKeySet).sort((a, b) => a.localeCompare(b))) {
    pushRow(
      `env.${envKey}`,
      maps.map((m) => m.envFields.get(envKey) ?? null),
    );
  }
  const headerKeySet = new Set<string>();
  for (const m of maps) for (const k of m.headerFields.keys()) headerKeySet.add(k);
  for (const headerKey of Array.from(headerKeySet).sort((a, b) => a.localeCompare(b))) {
    pushRow(
      `headers.${headerKey}`,
      maps.map((m) => m.headerFields.get(headerKey) ?? null),
    );
  }
  return rows;
}

/** Normalize import scope for case-insensitive matching */
export function normalizeImportScopeKey(
  rawScope: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  const trimmed = rawScope.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'global') return 'global';
  if (projects) {
    const matched = projects.find((p) => p.id.toLowerCase() === lower);
    if (matched) return matched.id.toLowerCase();
  }
  return lower;
}

/** Resolve target scope value submitted to backend APIs */
export function resolveTargetScopeValue(
  rawScope: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  const trimmed = rawScope.trim();
  if (trimmed.toLowerCase() === 'global') return 'global';
  if (projects) {
    const matched = projects.find((p) => p.id.toLowerCase() === trimmed.toLowerCase());
    if (matched) return matched.id;
  }
  return trimmed;
}

/** Build deduplication key from scope and service name */
export function buildImportIdentityKey(
  scope: string,
  name: string,
  projects?: ReadonlyArray<{ id: string }>,
): string {
  return `${normalizeImportScopeKey(scope, projects)}::${name.trim().toLowerCase()}`;
}

/** Extract client name from structured metadata first, falling back to legacy labels. */
export function extractImportClientName(
  source: string | Pick<ImportVariantSource, 'clientName' | 'sourceLabel'>,
  locale?: ResolvedLanguage,
): string {
  if (typeof source !== 'string') {
    const structured = source.clientName?.trim();
    if (structured) return structured;
    return extractImportClientName(source.sourceLabel, locale);
  }
  const trimmed = source.trim();
  if (!trimmed) return translateForLocale('common.unknownSource', undefined, locale);
  const idx = trimmed.indexOf('(');
  const head = idx > 0 ? trimmed.slice(0, idx).trim() : trimmed;
  return head || trimmed;
}

/** Build a localized client + scope display label from structured import fields. */
export function formatImportSourceLabel(
  source: Pick<ImportVariantSource, 'clientName' | 'scopeKind' | 'sourceLabel'>,
  locale?: ResolvedLanguage,
): string {
  const client = source.clientName?.trim();
  if (client && source.scopeKind) {
    const scopeKey = source.scopeKind === 'project' ? 'import.scope.project' : 'import.scope.user';
    const scope = translateForLocale(scopeKey, undefined, locale);
    return translateForLocale('import.sourceWithScope', { client, scope }, locale);
  }
  if (client) return client;
  return source.sourceLabel.trim() || translateForLocale('common.unknownSource', undefined, locale);
}

/** Shorten absolute paths by replacing user home prefix with tilde */
export function shortenImportPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const winHome = /^[A-Za-z]:\/Users\/[^/]+(\/.*)$/i.exec(normalized);
  if (winHome) return `~${winHome[1]}`;
  const nixHome = /^\/(?:home|Users)\/[^/]+(\/.*)$/.exec(normalized);
  if (nixHome) return `~${nixHome[1]}`;
  return normalized;
}

/** Format the relative modification time of a scanned source file in the active locale. */
export function formatImportSourceMtime(
  tsMs?: number | null,
  nowMs = Date.now(),
  locale?: ResolvedLanguage,
): string | null {
  if (tsMs == null || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  const resolvedLocale = locale ?? getActiveLocale();
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return translateForLocale('time.justNow', undefined, resolvedLocale);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return selectPluralTemplate(
      diffMin,
      {
        one: translateForLocale('time.minutesAgoOne', { count: diffMin }, resolvedLocale),
        other: translateForLocale('time.minutesAgoOther', { count: diffMin }, resolvedLocale),
      },
      resolvedLocale,
    );
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return selectPluralTemplate(
      diffHour,
      {
        one: translateForLocale('time.hoursAgoOne', { count: diffHour }, resolvedLocale),
        other: translateForLocale('time.hoursAgoOther', { count: diffHour }, resolvedLocale),
      },
      resolvedLocale,
    );
  }
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) {
    return selectPluralTemplate(
      diffDay,
      {
        one: translateForLocale('time.daysAgoOne', { count: diffDay }, resolvedLocale),
        other: translateForLocale('time.daysAgoOther', { count: diffDay }, resolvedLocale),
      },
      resolvedLocale,
    );
  }
  return new Date(tsMs).toLocaleDateString(resolvedLocale, { month: '2-digit', day: '2-digit' });
}

/** Find an existing managed service colliding by globally unique name in single-track global.json */
export function findManagedUpstream(
  scope: string,
  name: string,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): UpstreamSummary | null {
  const scopeKey = normalizeImportScopeKey(scope, projects);
  const nameKey = name.trim().toLowerCase();
  if (!scopeKey || !nameKey) return null;
  return existingUpstreams.find((u) => u.name.trim().toLowerCase() === nameKey) ?? null;
}

/** Group scan candidates by scope, name, and content fingerprint, preselecting the newest variant */
export function buildImportCardGroups(
  candidates: readonly ImportCandidate[],
  existingUpstreams: readonly UpstreamSummary[] = [],
  projects?: ReadonlyArray<{ id: string }>,
): ImportCardGroup[] {
  const groupOrder: string[] = [];
  const rawBuckets = new Map<
    string,
    { suggestedScope: string; suggestedName: string; items: ImportCandidate[] }
  >();
  for (const cand of candidates) {
    const key = buildImportIdentityKey(cand.suggestedScope, cand.suggestedName, projects);
    let bucket = rawBuckets.get(key);
    if (!bucket) {
      bucket = {
        suggestedScope: resolveTargetScopeValue(cand.suggestedScope, projects),
        suggestedName: cand.suggestedName.trim(),
        items: [],
      };
      rawBuckets.set(key, bucket);
      groupOrder.push(key);
    }
    bucket.items.push(cand);
  }
  return groupOrder.flatMap((groupKey) => {
    const bucket = rawBuckets.get(groupKey);
    if (!bucket) return [];
    const fpOrder: string[] = [];
    const fpBuckets = new Map<
      string,
      {
        firstIndex: number;
        representative: ImportCandidate;
        latestModifiedAt: number | null;
        sources: ImportVariantSource[];
      }
    >();
    bucket.items.forEach((cand, idx) => {
      const fp = cand.fingerprint || `raw-${idx}`;
      const candMtime =
        cand.sourceModifiedAt != null &&
        Number.isFinite(cand.sourceModifiedAt) &&
        cand.sourceModifiedAt > 0
          ? cand.sourceModifiedAt
          : null;
      let vBucket = fpBuckets.get(fp);
      if (!vBucket) {
        vBucket = {
          firstIndex: idx,
          representative: cand,
          latestModifiedAt: candMtime,
          sources: [],
        };
        fpBuckets.set(fp, vBucket);
        fpOrder.push(fp);
      } else if (
        candMtime !== null &&
        (vBucket.latestModifiedAt === null || candMtime > vBucket.latestModifiedAt)
      ) {
        vBucket.representative = cand;
        vBucket.latestModifiedAt = candMtime;
      }
      if (
        !vBucket.sources.some(
          (s) => s.sourceLabel === cand.sourceLabel && s.sourcePath === cand.sourcePath,
        )
      ) {
        vBucket.sources.push({
          sourceLabel: cand.sourceLabel,
          clientName: cand.clientName,
          scopeKind: cand.scopeKind,
          sourcePath: cand.sourcePath,
          sourceModifiedAt: candMtime,
        });
      }
    });
    const variants: ImportCandidateVariant[] = fpOrder
      .flatMap((fp) => {
        const found = fpBuckets.get(fp);
        return found ? [{ fp, ...found }] : [];
      })
      .sort((a, b) => {
        const aTime = a.latestModifiedAt ?? -1;
        const bTime = b.latestModifiedAt ?? -1;
        return bTime !== aTime ? bTime - aTime : a.firstIndex - b.firstIndex;
      })
      .map((entry) => ({
        fingerprint: entry.fp,
        representative: entry.representative,
        sources: entry.sources,
        latestModifiedAt: entry.latestModifiedAt,
      }));
    const kind: ImportCardKind =
      variants.length > 1 ? 'conflict' : bucket.items.length > 1 ? 'merged' : 'single';
    const initialManagedUpstream = findManagedUpstream(
      bucket.suggestedScope,
      bucket.suggestedName,
      existingUpstreams,
      projects,
    );
    return [
      {
        id: groupKey,
        kind,
        suggestedScope: bucket.suggestedScope,
        suggestedName: bucket.suggestedName,
        rawCount: bucket.items.length,
        variants,
        defaultVariantIndex: 0,
        initialManagedUpstream,
      },
    ];
  });
}

/** Determine whether an import row can be selected and imported */
export function canSelectImportRow(
  row: Pick<EditableImportCardState, 'scope' | 'name'> | undefined,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): boolean {
  if (!row) return false;
  return findManagedUpstream(row.scope, row.name, existingUpstreams, projects) === null;
}

/** Determine whether an import row is currently actively selected */
export function isImportRowEffectivelySelected(
  row: Pick<EditableImportCardState, 'selected' | 'scope' | 'name'> | undefined,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): boolean {
  return Boolean(row?.selected) && canSelectImportRow(row, existingUpstreams, projects);
}

/** Update row target scope or name, clearing selection immediately on managed conflict */
export function patchImportRowTarget(
  row: EditableImportCardState,
  patch: Partial<Pick<EditableImportCardState, 'scope' | 'name'>>,
  existingUpstreams: readonly UpstreamSummary[],
  projects?: ReadonlyArray<{ id: string }>,
): EditableImportCardState {
  const next = { ...row, ...patch };
  return canSelectImportRow(next, existingUpstreams, projects)
    ? next
    : { ...next, selected: false };
}

/** Detect group IDs with duplicate globally unique service names among currently selected rows */
export function detectDuplicateSelectedKeys(
  groups: readonly ImportCardGroup[],
  rows: Record<string, EditableImportCardState>,
  projects?: ReadonlyArray<{ id: string }>,
  existingUpstreams: readonly UpstreamSummary[] = [],
): Set<string> {
  const byIdentity = new Map<string, string[]>();
  for (const group of groups) {
    const row = rows[group.id];
    if (!isImportRowEffectivelySelected(row, existingUpstreams, projects)) continue;
    const scopeTrim = row.scope.trim();
    const nameTrim = row.name.trim();
    if (!scopeTrim || !nameTrim) continue;
    const identity = nameTrim.toLowerCase();
    const list = byIdentity.get(identity);
    if (list) list.push(group.id);
    else byIdentity.set(identity, [group.id]);
  }
  const colliding = new Set<string>();
  for (const ids of byIdentity.values()) {
    if (ids.length > 1) for (const id of ids) colliding.add(id);
  }
  return colliding;
}

/** Validate import row target scope. */
export function validateImportScope(raw: string): string | null {
  const value = raw.trim();
  if (!value) return translateForLocale('import.helper.scopeRequired');
  if (value.toLowerCase() === 'global') return null;
  return validateProjectId(value);
}

/** Format source client summary and localized tooltip for a candidate variant. */
export function formatVariantClientsLabel(
  sources: readonly ImportVariantSource[],
  locale?: ResolvedLanguage,
): {
  label: string;
  title: string;
  clientNames: string[];
} {
  if (sources.length === 0) {
    return {
      label: translateForLocale('common.unknownSource', undefined, locale),
      title: '',
      clientNames: [],
    };
  }
  const clientNames: string[] = [];
  for (const s of sources) {
    const name = extractImportClientName(s, locale);
    if (!clientNames.includes(name)) clientNames.push(name);
  }
  const label =
    clientNames.length <= 3
      ? clientNames.join(' / ')
      : translateForLocale(
          'import.helper.clientsOverflow',
          { clients: clientNames.slice(0, 3).join(' / '), count: clientNames.length },
          locale,
        );
  const title = sources
    .map((s) => {
      const displaySource = formatImportSourceLabel(s, locale);
      const mtime = formatImportSourceMtime(s.sourceModifiedAt, Date.now(), locale);
      const shortPath = shortenImportPath(s.sourcePath);
      return mtime
        ? `${displaySource} · ${shortPath} (${mtime})`
        : `${displaySource} · ${shortPath}`;
    })
    .join('\n');
  return { label, title, clientNames };
}

/** Format compact config file path summary for a candidate variant. */
export function formatVariantPathSummary(sources: readonly ImportVariantSource[]): {
  label: string;
  title: string;
} {
  if (sources.length === 0) return { label: '—', title: '' };
  const primary = shortenImportPath(sources[0].sourcePath);
  const label =
    sources.length > 1
      ? translateForLocale('import.helper.pathsSame', { path: primary, count: sources.length })
      : primary;
  const title = sources.map((s) => shortenImportPath(s.sourcePath)).join('\n');
  return { label, title };
}

/** Resolve primary status or aggregation badge for an import candidate card. */
export function resolveImportCardPrimaryBadge(opts: {
  isConflict: boolean;
  variantCount: number;
  managedUpstream: UpstreamSummary | null;
  kind: ImportCardKind;
  rawCount: number;
}): { label: string; variant: 'warning' | 'secondary' } | null {
  if (opts.isConflict && opts.variantCount > 1) {
    return {
      label: translateForLocale('import.helper.conflictBadge', { count: opts.variantCount }),
      variant: 'warning',
    };
  }
  if (opts.managedUpstream) {
    return { label: translateForLocale('import.row.managedBadge'), variant: 'secondary' };
  }
  if (opts.kind === 'merged' && opts.rawCount > 1) {
    return {
      label: translateForLocale('import.helper.mergedBadge', { count: opts.rawCount }),
      variant: 'secondary',
    };
  }
  return null;
}

/** Build tooltip describing slug normalization and scan warnings. */
export function buildImportNormalizeTooltip(
  candidate: Pick<ImportCandidate, 'rawName' | 'suggestedName' | 'warnings'>,
): string | null {
  const parts: string[] = [];
  const raw = candidate.rawName.trim();
  const suggested = candidate.suggestedName.trim();
  if (raw && suggested && raw !== suggested) {
    parts.push(translateForLocale('import.helper.normalizedTip', { raw, suggested }));
  }
  for (const w of candidate.warnings || []) {
    const clean = w.trim();
    if (clean && !parts.includes(clean)) parts.push(clean);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/** Fallback client label extractor for legacy raw source strings. */
export function extractClientLabel(source: string, locale?: ResolvedLanguage): string {
  const clean = source.trim();
  if (!clean) return translateForLocale('common.unknownClient', undefined, locale);
  const cut = clean.search(/[(\uFF08]/);
  return (cut > 0 ? clean.slice(0, cut) : clean).trim() || clean;
}

/** Build a map from candidate group ID to deduplicated client names for the active locale. */
export function buildImportGroupClientMap(
  groups: readonly Pick<ImportCardGroup, 'id' | 'variants'>[],
  locale?: ResolvedLanguage,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const grp of groups) {
    const names = Array.from(
      new Set(
        grp.variants.flatMap((v) => v.sources.map((s) => extractImportClientName(s, locale))),
      ),
    );
    map.set(grp.id, names);
  }
  return map;
}

/** Summarize hit and unhit scanned clients using structured clientName metadata. */
export function summarizeImportScanClients(
  files: readonly ScanResult['files'][number][],
  groupClientNames: ReadonlyArray<readonly string[]>,
  locale?: ResolvedLanguage,
): ImportClientFilterSummary {
  const activeLocale = locale ?? getActiveLocale();
  const hitCountMap = new Map<string, number>();
  for (const clients of groupClientNames) {
    for (const c of new Set(clients)) {
      hitCountMap.set(c, (hitCountMap.get(c) ?? 0) + 1);
    }
  }
  const fileClients = new Map<string, { hasHit: boolean; paths: string[] }>();
  for (const f of files) {
    const client = f.clientName?.trim() || extractClientLabel(f.sourceKind, activeLocale);
    const cur = fileClients.get(client) ?? { hasHit: false, paths: [] };
    if (f.exists && f.entryCount > 0) cur.hasHit = true;
    if (f.path && !cur.paths.includes(f.path)) cur.paths.push(f.path);
    fileClients.set(client, cur);
  }
  const hitClients = Array.from(hitCountMap.entries())
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], activeLocale))
    .map(([client, count]) => ({ client, count }));
  const hitSet = new Set(hitClients.map((item) => item.client));
  const unhitClients = Array.from(fileClients.entries())
    .filter(([client, info]) => !hitSet.has(client) && !info.hasHit)
    .map(([client, info]) => ({ client, paths: info.paths }))
    .sort((a, b) => a.client.localeCompare(b.client, activeLocale));
  return { hitClients, unhitClients };
}

/** Format tooltip text explaining why scanned clients have no importable MCP entries. */
export function formatImportUnhitTooltip(
  unhitClients: readonly Pick<ImportClientFilterSummary['unhitClients'][number], 'client'>[],
  locale?: ResolvedLanguage,
): string {
  const clients = unhitClients
    .map((item) => item.client)
    .join(translateForLocale('import.filter.listSep', undefined, locale));
  return translateForLocale('import.filter.unhitTip', { clients }, locale);
}

/** Check whether a candidate group is safe for bulk selection. */
export function isSafeImportGroup(opts: {
  isConflict: boolean;
  managedUpstream: UpstreamSummary | null;
  warnings?: readonly string[] | null;
  hasPathRisk?: boolean;
}): boolean {
  if (opts.managedUpstream !== null) return false;
  if (opts.isConflict) return false;
  if (opts.hasPathRisk) return false;
  return !opts.warnings?.some((w) => w.trim().length > 0);
}

/** Build an UpstreamDef for testing or applying an import candidate under single-track scope */
export function buildImportUpstreamDef(
  c: ImportCandidate,
  share: ShareScope,
  targetScope: string,
): UpstreamDef {
  const isGlobal = !targetScope || targetScope.toLowerCase() === 'global';
  return {
    title: c.title || undefined,
    transport: c.transport,
    command: c.command || undefined,
    args: c.args || [],
    env: c.env || {},
    cwd: c.cwd || undefined,
    url: c.url || undefined,
    headers: c.headers || {},
    share,
    startupTimeoutSec: c.startupTimeoutSec || 3000,
    enabled: c.enabled !== false,
    tools: { allow: [], deny: [] },
    agents: { only: [] },
    projectScope: isGlobal
      ? { mode: 'all', projects: [] }
      : { mode: 'selected', projects: [targetScope] },
  };
}

/** Extract single-line inline warning reason for a candidate. */
export function formatImportInlineWarning(
  candidate: Pick<ImportCandidate, 'command' | 'args' | 'warnings'>,
): string | null {
  const firstWarn = (candidate.warnings || []).map((w) => w.trim()).find(Boolean);
  if (firstWarn) return firstWarn;
  const joined = [candidate.command || '', ...(candidate.args || [])].join(' ');
  if (/app-\d+\.\d+|versions?[/\\]\d+\.\d+/i.test(joined)) {
    return translateForLocale('import.helper.versionedPathWarn');
  }
  return null;
}
