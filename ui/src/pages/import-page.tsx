import {
  CaretDown,
  Check,
  DownloadSimple,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Warning,
  XCircle,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ClientIcon, PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { DesktopSwitch } from '@/components/desktop-switch';
import { ImportDiffPanel } from '@/components/import-diff-panel';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label, Textarea } from '@/components/ui/input';
import { UpstreamIcon } from '@/components/upstream-icon';
import {
  applyImportCandidates,
  type ImportCandidate,
  listProjects,
  listUpstreams,
  type ProjectSummary,
  type ScanResult,
  type ShareScope,
  scanLocalConfigs,
  testUpstreamConnection,
  type UpstreamDef,
  type UpstreamSummary,
} from '@/lib/api';
import { formatConnectionError, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  type AlignedConfigFieldRow,
  buildImportCardGroups,
  buildImportGroupClientMap,
  buildImportIdentityKey,
  buildImportNormalizeTooltip,
  buildSideBySideConfigComparison,
  type ComparableImportConfigInput,
  canSelectImportRow,
  detectDuplicateSelectedKeys,
  type EditableImportCardState,
  extractImportClientName,
  findManagedUpstream,
  formatImportInlineWarning,
  formatImportSourceMtime,
  formatRedactedImportEndpoint,
  formatVariantClientsLabel,
  formatVariantPathSummary,
  type ImportCandidateVariant,
  type ImportCardGroup,
  type ImportCardKind,
  type ImportVariantSource,
  isImportRowEffectivelySelected,
  isSafeImportGroup,
  normalizeImportScopeKey,
  patchImportRowTarget,
  resolveImportCardPrimaryBadge,
  resolveTargetScopeValue,
  shortenImportPath,
  summarizeImportScanClients,
  toRedactedComparableConfig,
  validateImportScope,
} from '@/lib/import-helpers';
import { resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { validateUpstreamSlug } from '@/lib/upstream-json';
import { cn } from '@/lib/utils';

export type {
  AlignedConfigFieldRow,
  ComparableImportConfigInput,
  EditableImportCardState,
  ImportCandidateVariant,
  ImportCardGroup,
  ImportCardKind,
  ImportVariantSource,
};
export {
  buildImportCardGroups,
  buildImportGroupClientMap,
  buildImportIdentityKey,
  buildImportNormalizeTooltip,
  buildSideBySideConfigComparison,
  canSelectImportRow,
  detectDuplicateSelectedKeys,
  extractImportClientName,
  findManagedUpstream,
  formatImportSourceMtime,
  formatRedactedImportEndpoint,
  formatVariantClientsLabel,
  formatVariantPathSummary,
  isImportRowEffectivelySelected,
  normalizeImportScopeKey,
  patchImportRowTarget,
  resolveImportCardPrimaryBadge,
  shortenImportPath,
  toRedactedComparableConfig,
};

export function ImportPage({ onImported }: { onImported: () => void }) {
  const { locale, t, plural } = useI18n();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [includeUserFiles, setIncludeUserFiles] = useState(true);
  const [extraDirsOpen, setExtraDirsOpen] = useState(false);
  const [projectRootsText, setProjectRootsText] = useState('');
  const [scanState, setScanState] = useState<ButtonState>('idle');
  const [applyState, setApplyState] = useState<ButtonState>('idle');

  const [scanRes, setScanRes] = useState<ScanResult | null>(null);
  const [existingUpstreams, setExistingUpstreams] = useState<UpstreamSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [groups, setGroups] = useState<ImportCardGroup[]>([]);
  const [rows, setRows] = useState<Record<string, EditableImportCardState>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [touchedRows, setTouchedRows] = useState<Record<string, boolean>>({});
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [managedCheckError, setManagedCheckError] = useState<string | null>(null);
  const [clientFilter, setClientFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const mountedRef = useRef(true);
  const scanSeqRef = useRef(0);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyingRef = useRef(false);
  const applyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testReqCounterRef = useRef(0);
  const rowTestSeqRef = useRef<Record<string, number>>({});
  const testTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanSeqRef.current += 1;
      applyingRef.current = false;
      if (scanTimerRef.current) {
        clearTimeout(scanTimerRef.current);
        scanTimerRef.current = null;
      }
      if (applyTimerRef.current) {
        clearTimeout(applyTimerRef.current);
        applyTimerRef.current = null;
      }
      for (const t of Object.values(testTimersRef.current)) {
        clearTimeout(t);
      }
      testTimersRef.current = {};
      rowTestSeqRef.current = {};
    };
  }, []);

  const handleScan = async () => {
    const seq = ++scanSeqRef.current;
    if (scanTimerRef.current) {
      clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    for (const t of Object.values(testTimersRef.current)) {
      clearTimeout(t);
    }
    testTimersRef.current = {};
    rowTestSeqRef.current = {};
    setScanState('loading');
    setManagedCheckError(null);
    try {
      const projectRoots = projectRootsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const [res, upRes, projRes] = await Promise.all([
        scanLocalConfigs({ includeUserFiles, projectRoots }),
        listUpstreams().catch((err: unknown) => {
          throw new Error(t('import.error.readUpstreamsBlocked', { error: getErrorMessage(err) }));
        }),
        listProjects().catch((err: unknown) => {
          throw new Error(t('import.error.readProjectsBlocked', { error: getErrorMessage(err) }));
        }),
      ]);
      if (!mountedRef.current || seq !== scanSeqRef.current) return;

      const currentUpstreams = upRes.items || [];
      const currentProjects = projRes.items || [];
      const builtGroups = buildImportCardGroups(res.candidates, currentUpstreams, currentProjects);
      const initRows: Record<string, EditableImportCardState> = {};

      for (const grp of builtGroups) {
        const rep =
          grp.variants[grp.defaultVariantIndex]?.representative ?? grp.variants[0]?.representative;
        if (!rep) continue;
        initRows[grp.id] = {
          selected: false,
          scope: grp.suggestedScope,
          name: grp.suggestedName,
          share: rep.suggestedShare,
          chosenVariantIndex: grp.defaultVariantIndex,
          editOpen: false,
          diffOpen: false,
          diffTab: grp.kind === 'conflict' ? 'conflict' : 'managed',
          testState: 'idle',
        };
      }

      setScanRes(res);
      setExistingUpstreams(currentUpstreams);
      setProjects(currentProjects);
      setGroups(builtGroups);
      setRows(initRows);
      setClientFilter('all');
      setSearchQuery('');
      setSubmitAttempted(false);
      setTouchedRows({});
      setSelectionError(null);
      setManagedCheckError(null);
      setScanState('success');
      appToast.success(
        t('import.scan.doneTitle'),
        plural(builtGroups.length, {
          one: t('import.scan.foundOne'),
          other: t('import.scan.foundOther'),
        }),
      );
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      const errMsg = getErrorMessage(err);
      setManagedCheckError(errMsg);
      setScanState('error');
      appToast.error(t('import.scan.failedTitle'), errMsg);
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current) {
        scanTimerRef.current = setTimeout(() => {
          scanTimerRef.current = null;
          if (mountedRef.current && seq === scanSeqRef.current) {
            setScanState('idle');
          }
        }, 1400);
      }
    }
  };

  const duplicateGroupIds = useMemo(
    () => detectDuplicateSelectedKeys(groups, rows, projects, existingUpstreams),
    [groups, rows, projects, existingUpstreams],
  );
  const selectedGroups = useMemo(
    () =>
      groups.filter((g) => isImportRowEffectivelySelected(rows[g.id], existingUpstreams, projects)),
    [groups, rows, existingUpstreams, projects],
  );

  const mergedDuplicateCount = useMemo(
    () =>
      groups.reduce(
        (sum, grp) =>
          sum + grp.variants.reduce((vSum, v) => vSum + Math.max(0, v.sources.length - 1), 0),
        0,
      ),
    [groups],
  );

  const buildDefForCandidate = (c: ImportCandidate, row: EditableImportCardState): UpstreamDef => ({
    title: c.title || undefined,
    transport: c.transport,
    command: c.command || undefined,
    args: c.args || [],
    env: c.env || {},
    cwd: c.cwd || undefined,
    url: c.url || undefined,
    headers: c.headers || {},
    share: row.share,
    startupTimeoutSec: c.startupTimeoutSec || 3000,
    enabled: c.enabled !== false,
    tools: { allow: [], deny: [] },
    agents: { only: [] },
  });

  const handleTestCandidate = async (group: ImportCardGroup) => {
    const row = rows[group.id];
    if (!row) return;
    const variant = group.variants[row.chosenVariantIndex] ?? group.variants[0];
    const c = variant?.representative;
    if (!c) return;

    const scopeErr = validateImportScope(row.scope);
    const nameErr = validateUpstreamSlug(row.name);
    if (scopeErr || nameErr) {
      setTouchedRows((prev) => ({ ...prev, [group.id]: true }));
      setRows((prev) =>
        prev[group.id] ? { ...prev, [group.id]: { ...prev[group.id], editOpen: true } } : prev,
      );
      return;
    }

    if (testTimersRef.current[group.id]) {
      clearTimeout(testTimersRef.current[group.id]);
      delete testTimersRef.current[group.id];
    }

    const scanGen = scanSeqRef.current;
    const chosenVariantIndex = row.chosenVariantIndex;
    const reqSeq = ++testReqCounterRef.current;
    rowTestSeqRef.current[group.id] = reqSeq;

    setRows((prev) =>
      prev[group.id] ? { ...prev, [group.id]: { ...prev[group.id], testState: 'loading' } } : prev,
    );
    try {
      const res = await testUpstreamConnection({
        scope: resolveTargetScopeValue(row.scope, projects),
        name: row.name.trim(),
        projectRoot: c.projectRoot,
        definition: buildDefForCandidate(c, row),
      });
      if (
        !mountedRef.current ||
        scanGen !== scanSeqRef.current ||
        rowTestSeqRef.current[group.id] !== reqSeq
      ) {
        return;
      }
      setRows((prev) => {
        const cur = prev[group.id];
        if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
        return {
          ...prev,
          [group.id]: {
            ...cur,
            testState: res.ok ? 'success' : 'error',
            testOutcome: res.ok
              ? {
                  ok: true,
                  msg: plural(res.tools.length, {
                    one: t('import.test.toolsOne'),
                    other: t('import.test.toolsOther'),
                  }),
                }
              : { ok: false, msg: formatConnectionError(res.error).summary },
          },
        };
      });
    } catch (err: unknown) {
      if (
        !mountedRef.current ||
        scanGen !== scanSeqRef.current ||
        rowTestSeqRef.current[group.id] !== reqSeq
      ) {
        return;
      }
      setRows((prev) => {
        const cur = prev[group.id];
        if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
        return {
          ...prev,
          [group.id]: {
            ...cur,
            testState: 'error',
            testOutcome: { ok: false, msg: getErrorMessage(err) },
          },
        };
      });
    } finally {
      if (
        mountedRef.current &&
        scanGen === scanSeqRef.current &&
        rowTestSeqRef.current[group.id] === reqSeq
      ) {
        testTimersRef.current[group.id] = setTimeout(() => {
          delete testTimersRef.current[group.id];
          if (
            !mountedRef.current ||
            scanGen !== scanSeqRef.current ||
            rowTestSeqRef.current[group.id] !== reqSeq
          ) {
            return;
          }
          setRows((prev) => {
            const cur = prev[group.id];
            if (!cur || cur.chosenVariantIndex !== chosenVariantIndex) return prev;
            return { ...prev, [group.id]: { ...cur, testState: 'idle' } };
          });
        }, 1800);
      }
    }
  };

  const executeApplyImport = async (selectedGroups: ImportCardGroup[]) => {
    if (applyingRef.current || applyState === 'loading' || applyState === 'success') return;
    if (managedCheckError) {
      setSelectionError(managedCheckError);
      return;
    }

    const items: Array<{
      scope: string;
      projectRoot: string | null | undefined;
      projectName: string;
      name: string;
      definition: UpstreamDef;
    }> = [];

    for (const grp of selectedGroups) {
      const row = rows[grp.id];
      const variant = grp.variants[row?.chosenVariantIndex ?? 0] ?? grp.variants[0];
      const c = variant?.representative;
      if (!row || !c) continue;
      items.push({
        scope: resolveTargetScopeValue(row.scope, projects),
        projectRoot: c.projectRoot,
        projectName: '',
        name: row.name.trim(),
        definition: buildDefForCandidate(c, row),
      });
    }

    if (applyTimerRef.current) {
      clearTimeout(applyTimerRef.current);
      applyTimerRef.current = null;
    }
    applyingRef.current = true;
    setApplyState('loading');
    try {
      const res = await applyImportCandidates({ items });
      if (!mountedRef.current) return;
      setApplyState('success');
      appToast.toolMutationSuccess(
        plural(res.imported, {
          one: t('import.apply.importedOne'),
          other: t('import.apply.importedOther'),
        }),
      );
      applyTimerRef.current = setTimeout(() => {
        applyTimerRef.current = null;
        applyingRef.current = false;
        if (!mountedRef.current) return;
        setApplyState('idle');
        onImported();
      }, 450);
    } catch (err: unknown) {
      applyingRef.current = false;
      if (!mountedRef.current) return;
      setApplyState('error');
      appToast.error(t('import.apply.writeFailed'), getErrorMessage(err));
      applyTimerRef.current = setTimeout(() => {
        applyTimerRef.current = null;
        if (mountedRef.current) setApplyState('idle');
      }, 1600);
    }
  };

  const handleApplyImport = async () => {
    if (!scanRes || applyingRef.current || applyState === 'loading' || applyState === 'success') {
      return;
    }
    if (managedCheckError) {
      setSelectionError(managedCheckError);
      return;
    }

    if (selectedGroups.length === 0) {
      setSelectionError(t('import.apply.selectAtLeastOne'));
      return;
    }

    if (duplicateGroupIds.size > 0) {
      setSubmitAttempted(true);
      setRows((prev) => {
        const next = { ...prev };
        for (const dupId of duplicateGroupIds) {
          if (next[dupId]) next[dupId] = { ...next[dupId], editOpen: true };
        }
        return next;
      });
      setSelectionError(t('import.apply.duplicateTargets'));
      return;
    }
    setSelectionError(null);

    const invalidGroups = selectedGroups.filter((grp) => {
      const row = rows[grp.id];
      if (!row) return true;
      return Boolean(validateImportScope(row.scope) || validateUpstreamSlug(row.name));
    });
    if (invalidGroups.length > 0) {
      setSubmitAttempted(true);
      setTouchedRows((prev) => {
        const next = { ...prev };
        for (const grp of invalidGroups) {
          next[grp.id] = true;
        }
        return next;
      });
      setRows((prev) => {
        const next = { ...prev };
        for (const grp of invalidGroups) {
          if (next[grp.id]) next[grp.id] = { ...next[grp.id], editOpen: true };
        }
        return next;
      });
      return;
    }

    await executeApplyImport(selectedGroups);
  };

  const groupClientMap = useMemo(() => buildImportGroupClientMap(groups, locale), [groups, locale]);

  const scanClientSummary = useMemo(
    () =>
      summarizeImportScanClients(
        scanRes?.files || [],
        groups.map((g) => groupClientMap.get(g.id) || []),
        locale,
      ),
    [scanRes?.files, groups, groupClientMap, locale],
  );

  const visibleGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return groups.filter((grp) => {
      if (clientFilter !== 'all') {
        const clients = groupClientMap.get(grp.id) || [];
        if (!clients.includes(clientFilter)) return false;
      }
      if (!q) return true;
      const row = rows[grp.id];
      const variant = grp.variants[row?.chosenVariantIndex ?? 0] ?? grp.variants[0];
      const c = variant?.representative;
      const endpoint = c ? formatRedactedImportEndpoint(c).toLowerCase() : '';
      return (
        (row?.name || grp.suggestedName).toLowerCase().includes(q) ||
        (row?.scope || grp.suggestedScope).toLowerCase().includes(q) ||
        endpoint.includes(q)
      );
    });
  }, [groups, clientFilter, searchQuery, groupClientMap, rows]);

  const selectedCount = selectedGroups.length;

  const projectColorMap = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const p of projects) {
      map.set(p.id.toLowerCase(), p.color);
    }
    return map;
  }, [projects]);

  const updateRowTarget = (
    groupId: string,
    patch: Partial<Pick<EditableImportCardState, 'scope' | 'name'>>,
  ) => {
    setRows((prev) => ({
      ...prev,
      [groupId]: patchImportRowTarget(prev[groupId], patch, existingUpstreams, projects),
    }));
    setTouchedRows((prev) => ({ ...prev, [groupId]: true }));
  };

  const handleSelectSafeVisible = () => {
    setRows((prev) => {
      const next = { ...prev };
      for (const grp of visibleGroups) {
        const row = next[grp.id];
        if (!row) continue;
        const activeVariant = grp.variants[row.chosenVariantIndex] ?? grp.variants[0];
        const c = activeVariant?.representative;
        const managed = findManagedUpstream(row.scope, row.name, existingUpstreams, projects);
        const inlineWarn = c ? formatImportInlineWarning(c) : null;
        if (
          isSafeImportGroup({
            isConflict: grp.kind === 'conflict' && grp.variants.length > 1,
            managedUpstream: managed,
            warnings: c?.warnings,
            hasPathRisk: Boolean(inlineWarn),
          })
        ) {
          next[grp.id] = { ...row, selected: true };
        }
      }
      return next;
    });
    setSelectionError(null);
  };

  return (
    <div className="space-y-5">
      {/* Scan settings card */}
      <section className="space-y-3 rounded-[11px] border border-border bg-card-subtle p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-[0.875rem] font-semibold text-foreground">
              {t('import.card.scanTitle')}
            </h2>
            <Badge variant="secondary">{t('import.card.readOnly')}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-[0.75rem] select-none">
              <DesktopSwitch
                checked={includeUserFiles}
                onCheckedChange={setIncludeUserFiles}
                ariaLabel={t('import.card.includeUserAria')}
              />
              <span className="text-foreground">{t('import.card.includeUserLabel')}</span>
            </div>
            <StatefulButton
              size="sm"
              state={scanState}
              loadingText={t('import.card.scanning')}
              successText={t('import.scan.doneTitle')}
              errorText={t('import.scan.failedTitle')}
              icon={<MagnifyingGlass className="size-3.5" />}
              onClick={() => void handleScan()}
              className="h-8 rounded-[8px] px-3.5 text-[0.78125rem]"
            >
              {t('import.card.scanBtn')}
            </StatefulButton>
          </div>
        </div>

        <div className="border-t border-border/70 pt-2.5">
          <button
            type="button"
            aria-expanded={extraDirsOpen}
            onClick={() => setExtraDirsOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer select-none"
          >
            <CaretDown
              weight="bold"
              className={cn(
                'size-3 transition-transform duration-150',
                !extraDirsOpen && '-rotate-90',
              )}
            />
            <span>{t('import.card.extraDirs')}</span>
            {projectRootsText.trim().length > 0 && (
              <span className="text-[0.6875rem] tabular-nums text-ink-3">
                (
                {
                  projectRootsText
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean).length
                }
                )
              </span>
            )}
          </button>
          {extraDirsOpen && (
            <div className="mt-2">
              <Textarea
                rows={3}
                value={projectRootsText}
                onChange={(e) => setProjectRootsText(e.target.value)}
                placeholder={t('import.card.extraDirsPlaceholder')}
                className="bg-card"
              />
            </div>
          )}
        </div>
        {!scanRes && <FieldError message={managedCheckError} />}
      </section>

      {!scanRes && (
        <section className="rounded-[11px] border border-border bg-card px-4 py-4">
          <div className="mb-2.5 text-[0.75rem] font-medium text-ink-2">
            {t('import.card.supportedClients')}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {PRESET_CLIENT_OPTIONS.map((client) => (
              <Tooltip key={client.id} content={client.name} side="top" sideOffset={5}>
                <span className="inline-flex items-center gap-1.5 rounded-[7px] border border-border bg-card-subtle/70 px-2 py-1 text-[0.71875rem] text-ink-2">
                  <ClientIcon id={client.id} className="size-3.5 shrink-0" />
                  <span>{client.name}</span>
                </span>
              </Tooltip>
            ))}
          </div>
        </section>
      )}

      {scanRes && (
        <section className="space-y-2.5">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="tablist"
                aria-label={t('import.filter.clientTabsAria')}
                className="inline-flex flex-wrap items-center gap-0.5 rounded-[8px] border border-border bg-card-subtle p-0.5 text-[0.71875rem]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={clientFilter === 'all'}
                  onClick={() => setClientFilter('all')}
                  className={cn(
                    'rounded-[6px] px-2.5 py-1 font-medium tabular-nums transition-colors cursor-pointer',
                    clientFilter === 'all'
                      ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                      : 'text-ink-2 hover:text-foreground',
                  )}
                >
                  {t('import.filter.allCount', { count: groups.length })}
                </button>
                {scanClientSummary.hitClients.map((item) => (
                  <button
                    key={item.client}
                    type="button"
                    role="tab"
                    aria-selected={clientFilter === item.client}
                    onClick={() => setClientFilter(item.client)}
                    className={cn(
                      'rounded-[6px] px-2.5 py-1 font-medium tabular-nums transition-colors cursor-pointer',
                      clientFilter === item.client
                        ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                        : 'text-ink-2 hover:text-foreground',
                    )}
                  >
                    {item.client} ({item.count})
                  </button>
                ))}
              </div>
              {scanClientSummary.unhitClients.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[0.71875rem] text-ink-3">
                  <span>
                    {plural(scanClientSummary.unhitClients.length, {
                      one: t('import.filter.unhitOne'),
                      other: t('import.filter.unhitOther'),
                    })}
                  </span>
                  <InfoTooltip
                    ariaLabel={t('import.filter.unhitTipAria')}
                    side="top"
                    content={scanClientSummary.unhitClients
                      .map((c) => c.client)
                      .join(t('import.filter.listSep'))}
                  />
                </span>
              )}
              {mergedDuplicateCount > 0 && (
                <span className="text-[0.71875rem] text-ink-3">
                  {plural(mergedDuplicateCount, {
                    one: t('import.filter.mergedDupsOne'),
                    other: t('import.filter.mergedDupsOther'),
                  })}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative">
                <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('import.filter.searchPlaceholder')}
                  className="h-7.5 w-56 rounded-[7px] bg-card pl-7.5 text-[0.75rem]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectSafeVisible}
                  className="rounded-[6px] px-2 py-1 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                >
                  {t('import.filter.selectSafe')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = { ...rows };
                    Object.keys(next).forEach((k) => {
                      next[k] = { ...next[k], selected: false };
                    });
                    setRows(next);
                  }}
                  className="rounded-[6px] px-2 py-1 text-[0.71875rem] font-medium text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                >
                  {t('import.filter.clear')}
                </button>
                <StatefulButton
                  size="sm"
                  state={applyState}
                  disabled={selectedCount === 0 || Boolean(managedCheckError)}
                  loadingText={t('import.apply.writing')}
                  successText={t('import.apply.done')}
                  errorText={t('import.apply.failed')}
                  icon={<DownloadSimple weight="bold" className="size-3.5" />}
                  onClick={() => void handleApplyImport()}
                  className="h-7 rounded-[7px] px-3 text-[0.71875rem] tabular-nums"
                >
                  {t('import.apply.importSelected', { count: selectedCount })}
                </StatefulButton>
              </div>
            </div>
          </div>

          <FieldError message={managedCheckError || selectionError} />

          {visibleGroups.length === 0 ? (
            <div className="rounded-[10px] border border-border bg-card py-10 text-center text-[0.78125rem] text-ink-3">
              {groups.length === 0 ? t('import.empty.noCandidates') : t('import.empty.noMatch')}
            </div>
          ) : (
            <div className="overflow-hidden rounded-[11px] border border-border bg-card divide-y divide-border">
              {visibleGroups.map((group) => {
                const row = rows[group.id];
                if (!row) return null;
                const activeVariant = group.variants[row.chosenVariantIndex] ?? group.variants[0];
                const c = activeVariant?.representative;
                if (!c) return null;

                const isConflict = group.kind === 'conflict' && group.variants.length > 1;
                const managedUpstream = findManagedUpstream(
                  row.scope,
                  row.name,
                  existingUpstreams,
                  projects,
                );
                const isDuplicate = duplicateGroupIds.has(group.id);
                const sourceInfo = formatVariantClientsLabel(activeVariant.sources);
                const activePathInfo = formatVariantPathSummary(activeVariant.sources);
                const fullEndpoint = formatRedactedImportEndpoint(c);
                const normalizeTip = buildImportNormalizeTooltip(c);
                const inlineWarning = formatImportInlineWarning(c);
                const canSelect = canSelectImportRow(row, existingUpstreams, projects);
                const isManagedDisabled = !canSelect;
                const primaryBadge = resolveImportCardPrimaryBadge({
                  isConflict,
                  variantCount: group.variants.length,
                  managedUpstream,
                  kind: group.kind,
                  rawCount: group.rawCount,
                });
                const scopeErr = validateImportScope(row.scope);
                const nameErr =
                  validateUpstreamSlug(row.name) ||
                  (isDuplicate ? t('import.row.duplicateNameErr') : null);
                const showScopeErr = Boolean(
                  scopeErr &&
                    (touchedRows[group.id] ||
                      (row.selected && submitAttempted) ||
                      row.scope.trim().length > 0),
                );
                const showNameErr = Boolean(
                  nameErr &&
                    (isDuplicate ||
                      touchedRows[group.id] ||
                      (row.selected && submitAttempted) ||
                      row.name.trim().length > 0),
                );
                const hasCardErr = showScopeErr || showNameErr || isDuplicate;
                const resolvedScope = resolveTargetScopeValue(row.scope, projects);
                const isGlobalScope = !resolvedScope || resolvedScope.toLowerCase() === 'global';
                const projectTagStyle = !isGlobalScope
                  ? resolveProjectTagStyle(projectColorMap.get(resolvedScope.toLowerCase()), isDark)
                  : null;
                const canCompare = isConflict || Boolean(managedUpstream);
                const activeDiffTab =
                  isConflict && managedUpstream ? row.diffTab : isConflict ? 'conflict' : 'managed';

                const conflictComparisonRows =
                  row.diffOpen && isConflict
                    ? buildSideBySideConfigComparison(
                        group.variants.map((v) => toRedactedComparableConfig(v.representative)),
                      )
                    : null;
                const conflictClientCount = Math.max(
                  new Set(
                    group.variants.flatMap((v) => v.sources.map((s) => extractImportClientName(s))),
                  ).size,
                  group.variants.length,
                );
                const managedComparisonRows =
                  row.diffOpen && managedUpstream
                    ? buildSideBySideConfigComparison([
                        managedUpstream.definition,
                        toRedactedComparableConfig(c),
                      ])
                    : null;
                const managedDiffFieldCount = managedComparisonRows
                  ? managedComparisonRows.filter((field) => field.differs).length
                  : 0;

                return (
                  <div
                    key={group.id}
                    className={cn(
                      'transition-colors',
                      hasCardErr && 'bg-destructive/[0.03]',
                      isManagedDisabled && !row.diffOpen && !row.editOpen && 'opacity-60',
                    )}
                  >
                    <div className="flex items-center gap-3 px-4 py-2.5 hover:bg-card-subtle/50">
                      <div className="flex shrink-0 items-center gap-2.5">
                        <Checkbox
                          checked={canSelect && row.selected}
                          disabled={!canSelect}
                          onCheckedChange={(v) => {
                            if (!canSelect) return;
                            const checked = Boolean(v);
                            setRows((prev) => ({
                              ...prev,
                              [group.id]: { ...prev[group.id], selected: checked },
                            }));
                            if (checked) {
                              setSelectionError(null);
                            }
                          }}
                        />
                        <UpstreamIcon icon={managedUpstream?.definition.icon} size="sm" />
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        {/* Row 1: service name + normalization hint + transport + scope + at most 1 status/group badge */}
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span
                            title={row.name.trim() || group.suggestedName}
                            className="max-w-[16rem] truncate font-mono text-[0.8125rem] font-semibold text-foreground"
                          >
                            {row.name.trim() || group.suggestedName}
                          </span>

                          {normalizeTip && (
                            <span
                              role="img"
                              title={normalizeTip}
                              aria-label={normalizeTip}
                              className="inline-flex shrink-0 items-center text-amber-500"
                            >
                              <Warning weight="fill" className="size-3.5" />
                            </span>
                          )}

                          <span className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] font-mono text-[0.625rem] leading-none font-medium uppercase text-ink-2">
                            {c.transport}
                          </span>

                          {isGlobalScope ? (
                            <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] leading-none font-medium text-ink-2">
                              {t('common.global')}
                            </span>
                          ) : (
                            projectTagStyle && (
                              <span
                                title={resolvedScope}
                                className="inline-flex max-w-[10rem] shrink-0 items-center gap-1 rounded-[5px] border px-1.5 py-[1px] font-mono text-[0.65625rem] leading-none font-medium"
                                style={{
                                  backgroundColor: projectTagStyle.backgroundColor,
                                  borderColor: projectTagStyle.borderColor,
                                  color: projectTagStyle.color,
                                }}
                              >
                                <span
                                  className="size-1.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: projectTagStyle.hex }}
                                />
                                <span className="truncate">{resolvedScope}</span>
                              </span>
                            )
                          )}

                          {isManagedDisabled && (
                            <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] leading-none font-medium text-ink-2">
                              {t('import.row.managedBadge')}
                            </span>
                          )}

                          {primaryBadge && primaryBadge.label !== t('import.row.managedBadge') && (
                            <Badge variant={primaryBadge.variant} className="text-[0.625rem]">
                              {primaryBadge.label}
                            </Badge>
                          )}
                        </div>

                        <div className="flex min-w-0 items-center gap-1.5 text-[0.71875rem]">
                          <span
                            title={fullEndpoint}
                            className="min-w-0 truncate font-mono text-xs text-ink-2"
                          >
                            {fullEndpoint || '—'}
                          </span>
                          <span aria-hidden="true" className="shrink-0 text-ink-3/70">
                            ·
                          </span>
                          <span
                            title={sourceInfo.title}
                            className="shrink-0 whitespace-nowrap text-ink-3"
                          >
                            {t('import.row.sourcePrefix', { label: sourceInfo.label })}
                          </span>
                        </div>
                        {inlineWarning && (
                          <div className="flex items-center gap-1 text-[0.6875rem] text-amber-700 dark:text-amber-300">
                            <Warning weight="fill" className="size-3 shrink-0 text-amber-500" />
                            <span className="truncate">{inlineWarning}</span>
                          </div>
                        )}
                      </div>

                      {/* Right compact action area */}
                      <div className="flex shrink-0 items-center gap-1.5">
                        {row.testOutcome &&
                          (row.testOutcome.ok ? (
                            <span className="inline-flex shrink-0 items-center gap-1 text-[0.71875rem] font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                              <Check weight="bold" className="size-3" />
                              <span>{row.testOutcome.msg}</span>
                            </span>
                          ) : (
                            <span
                              title={row.testOutcome.msg}
                              className="inline-flex max-w-[8rem] shrink-0 items-center gap-1 text-[0.71875rem] font-medium text-destructive"
                            >
                              <XCircle weight="fill" className="size-3.5 shrink-0" />
                              <span className="truncate">{row.testOutcome.msg}</span>
                            </span>
                          ))}

                        <Button
                          type="button"
                          variant={row.editOpen ? 'secondary' : 'ghost'}
                          size="xs"
                          aria-expanded={row.editOpen}
                          onClick={() =>
                            setRows((prev) => ({
                              ...prev,
                              [group.id]: {
                                ...prev[group.id],
                                editOpen: !prev[group.id].editOpen,
                              },
                            }))
                          }
                          className="h-6.5 rounded-[7px] px-2 text-[0.71875rem]"
                        >
                          <PencilSimple className="size-3" />
                          {t('import.row.edit')}
                        </Button>

                        {canCompare && (
                          <Button
                            type="button"
                            variant={row.diffOpen ? 'secondary' : 'ghost'}
                            size="xs"
                            aria-expanded={row.diffOpen}
                            onClick={() =>
                              setRows((prev) => ({
                                ...prev,
                                [group.id]: {
                                  ...prev[group.id],
                                  diffOpen: !prev[group.id].diffOpen,
                                },
                              }))
                            }
                            className="h-6.5 rounded-[7px] px-2 text-[0.71875rem]"
                          >
                            {isConflict ? t('import.row.compareDiff') : t('import.row.compare')}
                          </Button>
                        )}

                        <StatefulButton
                          variant="ghost"
                          size="sm"
                          state={row.testState}
                          loadingText={t('import.row.testing')}
                          successText={t('import.row.testPassed')}
                          errorText={t('import.row.testFailed')}
                          icon={<Lightning weight="regular" className="size-3.5" />}
                          onClick={() => void handleTestCandidate(group)}
                          className="h-6.5 rounded-[7px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
                        >
                          {t('import.row.test')}
                        </StatefulButton>
                      </div>
                    </div>

                    {row.editOpen && (
                      <div className="border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                          <div className="space-y-1">
                            <Label required className="text-[0.6875rem]">
                              {t('import.row.scopeLabel')}
                            </Label>
                            <Input
                              value={row.scope}
                              error={showScopeErr}
                              onChange={(e) => updateRowTarget(group.id, { scope: e.target.value })}
                              placeholder={t('import.row.scopePlaceholder')}
                              className="h-7 bg-card font-mono text-[0.75rem]"
                            />
                            <FieldError message={showScopeErr ? scopeErr : null} />
                          </div>

                          <div className="space-y-1">
                            <Label required className="text-[0.6875rem]">
                              {t('import.row.nameLabel')}
                            </Label>
                            <Input
                              value={row.name}
                              error={showNameErr}
                              onChange={(e) => updateRowTarget(group.id, { name: e.target.value })}
                              className="h-7 bg-card font-mono text-[0.75rem]"
                            />
                            <FieldError message={showNameErr ? nameErr : null} />
                          </div>

                          <div className="space-y-1">
                            <Label className="text-[0.6875rem]">{t('import.row.shareLabel')}</Label>
                            <Select
                              value={row.share}
                              onValueChange={(val) =>
                                setRows((prev) => ({
                                  ...prev,
                                  [group.id]: { ...prev[group.id], share: val as ShareScope },
                                }))
                              }
                            >
                              <SelectTrigger className="h-7 w-full rounded-[7px] bg-card px-2 text-[0.75rem]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="session">
                                  {t('import.row.shareSession')}
                                </SelectItem>
                                <SelectItem value="project">
                                  {t('import.row.shareProject')}
                                </SelectItem>
                                <SelectItem value="global">
                                  {t('import.row.shareGlobal')}
                                </SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </div>
                    )}

                    {row.diffOpen && canCompare && (
                      <ImportDiffPanel
                        group={group}
                        rowName={row.name}
                        chosenVariantIndex={row.chosenVariantIndex}
                        isConflict={isConflict}
                        managedUpstream={managedUpstream}
                        activeDiffTab={activeDiffTab}
                        conflictComparisonRows={conflictComparisonRows}
                        conflictClientCount={conflictClientCount}
                        managedComparisonRows={managedComparisonRows}
                        managedDiffFieldCount={managedDiffFieldCount}
                        sourceInfo={sourceInfo}
                        activePathInfo={activePathInfo}
                        onSelectDiffTab={(tab) =>
                          setRows((prev) => ({
                            ...prev,
                            [group.id]: { ...prev[group.id], diffTab: tab },
                          }))
                        }
                        onSelectVariant={(vIdx) => {
                          const variant = group.variants[vIdx];
                          if (!variant) return;
                          if (testTimersRef.current[group.id]) {
                            clearTimeout(testTimersRef.current[group.id]);
                            delete testTimersRef.current[group.id];
                          }
                          rowTestSeqRef.current[group.id] = ++testReqCounterRef.current;
                          setRows((prev) =>
                            prev[group.id]
                              ? {
                                  ...prev,
                                  [group.id]: {
                                    ...prev[group.id],
                                    chosenVariantIndex: vIdx,
                                    share: variant.representative.suggestedShare,
                                    testState: 'idle',
                                    testOutcome: undefined,
                                  },
                                }
                              : prev,
                          );
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
