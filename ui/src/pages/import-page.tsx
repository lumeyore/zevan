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
import {
  type AlignedConfigFieldRow,
  buildImportCardGroups,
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

/** 渲染并排对比卡片内的脱敏字段键值列表 */
function SideBySideConfigFields({
  rows,
  columnIndex,
}: {
  rows: readonly AlignedConfigFieldRow[];
  columnIndex: number;
}) {
  return (
    <div className="divide-y divide-border/60 rounded-[8px] border border-border bg-card font-mono text-[0.71875rem]">
      {rows.map((field) => {
        const val = field.values[columnIndex] ?? null;
        return (
          <div
            key={field.key}
            className={cn(
              'grid grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)] items-start gap-2.5 border-l-2 px-2.5 py-1.5 leading-snug',
              field.differs
                ? 'border-l-amber-500 bg-amber-500/10 dark:border-l-amber-400 dark:bg-amber-500/15'
                : 'border-l-transparent',
            )}
          >
            <span
              className={cn(
                'shrink-0 select-none',
                field.differs ? 'font-medium text-amber-800 dark:text-amber-300' : 'text-ink-3',
              )}
            >
              {field.key}
            </span>
            <span
              className={cn(
                'min-w-0 break-all',
                val === null
                  ? 'text-ink-3/60'
                  : field.differs
                    ? 'font-medium text-foreground'
                    : 'text-ink-2',
              )}
            >
              {val ?? '—'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ImportPage({ onImported }: { onImported: () => void }) {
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
          throw new Error(`无法读取现有服务列表，已阻断导入，请重新扫描：${getErrorMessage(err)}`);
        }),
        listProjects().catch((err: unknown) => {
          throw new Error(`无法读取现有项目列表，已阻断导入，请重新扫描：${getErrorMessage(err)}`);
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
      appToast.success('扫描完成', `发现 ${builtGroups.length} 个候选服务`);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      const errMsg = getErrorMessage(err);
      setManagedCheckError(errMsg);
      setScanState('error');
      appToast.error('扫描失败', errMsg);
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
              ? { ok: true, msg: `${res.tools.length} 工具` }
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
      appToast.toolMutationSuccess(`已导入 ${res.imported} 项配置至 Zevan`);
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
      appToast.error('写入配置失败', getErrorMessage(err));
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
      setSelectionError('请至少勾选一项要导入的服务');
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
      setSelectionError('存在重复的「作用域 / 服务名称」，请修改名称或取消勾选后再导入');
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

  const groupClientMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const grp of groups) {
      const names = Array.from(
        new Set(
          grp.variants.flatMap((v) => v.sources.map((s) => extractImportClientName(s.sourceLabel))),
        ),
      );
      map.set(grp.id, names);
    }
    return map;
  }, [groups]);

  const scanClientSummary = useMemo(
    () =>
      summarizeImportScanClients(
        scanRes?.files || [],
        groups.map((g) => groupClientMap.get(g.id) || []),
      ),
    [scanRes?.files, groups, groupClientMap],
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
      {/* 扫描设置卡片 */}
      <section className="space-y-3 rounded-[11px] border border-border bg-card-subtle p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-[0.875rem] font-semibold text-foreground">扫描本机配置</h2>
            <Badge variant="secondary">只读</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-[0.75rem] select-none">
              <DesktopSwitch
                checked={includeUserFiles}
                onCheckedChange={setIncludeUserFiles}
                ariaLabel="包含用户级配置文件"
              />
              <span className="text-foreground">包含用户级配置</span>
            </div>
            <StatefulButton
              size="sm"
              state={scanState}
              loadingText="扫描中"
              successText="扫描完成"
              errorText="扫描失败"
              icon={<MagnifyingGlass className="size-3.5" />}
              onClick={() => void handleScan()}
              className="h-8 rounded-[8px] px-3.5 text-[0.78125rem]"
            >
              开始扫描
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
            <span>附加项目目录</span>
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
                placeholder={'每行一个项目路径，如 D:/Projects/my-app'}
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
            支持自动识别的客户端配置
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
                aria-label="按来源客户端筛选"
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
                  全部 ({groups.length})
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
                  <span>另有 {scanClientSummary.unhitClients.length} 端未检出</span>
                  <InfoTooltip
                    ariaLabel="未检出客户端列表"
                    side="top"
                    content={scanClientSummary.unhitClients.map((c) => c.client).join('、')}
                  />
                </span>
              )}
              {mergedDuplicateCount > 0 && (
                <span className="text-[0.71875rem] text-ink-3">
                  · 已合并 {mergedDuplicateCount} 处重复
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative">
                <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="筛选候选服务…"
                  className="h-7.5 w-56 rounded-[7px] bg-card pl-7.5 text-[0.75rem]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectSafeVisible}
                  className="rounded-[6px] px-2 py-1 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                >
                  全选安全项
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
                  清空
                </button>
                <StatefulButton
                  size="sm"
                  state={applyState}
                  disabled={selectedCount === 0 || Boolean(managedCheckError)}
                  loadingText="写入中"
                  successText="导入完成"
                  errorText="导入失败"
                  icon={<DownloadSimple weight="bold" className="size-3.5" />}
                  onClick={() => void handleApplyImport()}
                  className="h-7 rounded-[7px] px-3 text-[0.71875rem] tabular-nums"
                >
                  导入已选 ({selectedCount})
                </StatefulButton>
              </div>
            </div>
          </div>

          <FieldError message={managedCheckError || selectionError} />

          {visibleGroups.length === 0 ? (
            <div className="rounded-[10px] border border-border bg-card py-10 text-center text-[0.78125rem] text-ink-3">
              {groups.length === 0
                ? '在所选扫描位置未发现可导入的 MCP 服务条目'
                : '当前筛选条件下无匹配候选项'}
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
                  validateUpstreamSlug(row.name) || (isDuplicate ? '与其他勾选项重名' : null);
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
                    group.variants.flatMap((v) =>
                      v.sources.map((s) => extractImportClientName(s.sourceLabel)),
                    ),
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
                        {/* 第 1 行：服务名 + 规整提示 + 协议 + 作用域 + 至多 1 个状态/聚合徽章 */}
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
                              全局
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
                              已托管
                            </span>
                          )}

                          {primaryBadge && primaryBadge.label !== '已托管' && (
                            <Badge variant={primaryBadge.variant} className="text-[0.625rem]">
                              {primaryBadge.label}
                            </Badge>
                          )}
                        </div>

                        {/* 第 2 行：单行截断命令/URL + 来源客户端 */}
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
                            来源: {sourceInfo.label}
                          </span>
                        </div>
                        {inlineWarning && (
                          <div className="flex items-center gap-1 text-[0.6875rem] text-amber-700 dark:text-amber-300">
                            <Warning weight="fill" className="size-3 shrink-0 text-amber-500" />
                            <span className="truncate">{inlineWarning}</span>
                          </div>
                        )}
                      </div>

                      {/* 右侧紧凑操作区 */}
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
                          编辑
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
                            {isConflict ? '比对 Diff' : '比对'}
                          </Button>
                        )}

                        <StatefulButton
                          variant="ghost"
                          size="sm"
                          state={row.testState}
                          loadingText="测试"
                          successText="通过"
                          errorText="失败"
                          icon={<Lightning weight="regular" className="size-3.5" />}
                          onClick={() => void handleTestCandidate(group)}
                          className="h-6.5 rounded-[7px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
                        >
                          测试
                        </StatefulButton>
                      </div>
                    </div>

                    {/* 就地展开编辑抽屉 */}
                    {row.editOpen && (
                      <div className="border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                          <div className="space-y-1">
                            <Label required className="text-[0.6875rem]">
                              作用域
                            </Label>
                            <Input
                              value={row.scope}
                              error={showScopeErr}
                              onChange={(e) => updateRowTarget(group.id, { scope: e.target.value })}
                              placeholder="global 或项目 ID"
                              className="h-7 bg-card font-mono text-[0.75rem]"
                            />
                            <FieldError message={showScopeErr ? scopeErr : null} />
                          </div>

                          <div className="space-y-1">
                            <Label required className="text-[0.6875rem]">
                              服务名称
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
                            <Label className="text-[0.6875rem]">复用范围</Label>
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
                                <SelectItem value="session">按会话独占</SelectItem>
                                <SelectItem value="project">按项目复用</SelectItem>
                                <SelectItem value="global">全局共享</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* 并排对比卡片展开区 */}
                    {row.diffOpen && canCompare && (
                      <div className="border-t border-border bg-card-subtle/60 px-3.5 py-3">
                        <div className="space-y-3">
                          {isConflict && managedUpstream && (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  setRows((prev) => ({
                                    ...prev,
                                    [group.id]: { ...prev[group.id], diffTab: 'conflict' },
                                  }))
                                }
                                className={cn(
                                  'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                                  activeDiffTab === 'conflict'
                                    ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                                    : 'text-ink-2 hover:text-foreground',
                                )}
                              >
                                多端来源差异
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setRows((prev) => ({
                                    ...prev,
                                    [group.id]: { ...prev[group.id], diffTab: 'managed' },
                                  }))
                                }
                                className={cn(
                                  'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                                  activeDiffTab === 'managed'
                                    ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                                    : 'text-ink-2 hover:text-foreground',
                                )}
                              >
                                与已托管对比
                              </button>
                            </div>
                          )}

                          {activeDiffTab === 'conflict' && isConflict && conflictComparisonRows ? (
                            <div className="space-y-2.5">
                              <p className="text-[0.75rem] text-ink-2">
                                <span className="font-mono font-semibold text-foreground">
                                  {row.name.trim() || group.suggestedName}
                                </span>{' '}
                                在本机 {conflictClientCount}{' '}
                                个客户端配置不一致（已高亮差异字段，点击卡片切换导入版本）
                              </p>
                              <div
                                role="radiogroup"
                                aria-label={`选择 ${row.name.trim() || group.suggestedName} 导入版本`}
                                className={cn(
                                  'grid gap-3',
                                  group.variants.length === 2
                                    ? 'grid-cols-1 md:grid-cols-2'
                                    : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3',
                                )}
                              >
                                {group.variants.map((variant, vIdx) => {
                                  const picked = row.chosenVariantIndex === vIdx;
                                  const vClients = formatVariantClientsLabel(variant.sources);
                                  const vPath = formatVariantPathSummary(variant.sources);
                                  const mtimeText = formatImportSourceMtime(
                                    variant.latestModifiedAt,
                                  );
                                  const selectVariant = () => {
                                    if (picked) return;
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
                                  };
                                  return (
                                    <div
                                      key={variant.fingerprint}
                                      role="radio"
                                      aria-checked={picked}
                                      tabIndex={0}
                                      onClick={selectVariant}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          selectVariant();
                                        }
                                      }}
                                      className={cn(
                                        'flex min-w-0 flex-col gap-2 rounded-[10px] border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                                        picked
                                          ? 'border-primary bg-card shadow-[inset_0_0_0_1px_var(--primary)]'
                                          : 'border-border bg-card/65 hover:border-border-strong hover:bg-card cursor-pointer',
                                      )}
                                    >
                                      <div className="flex items-start justify-between gap-2">
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                          <span
                                            aria-hidden="true"
                                            className={cn(
                                              'grid size-3.5 shrink-0 place-items-center rounded-full border',
                                              picked
                                                ? 'border-foreground bg-foreground'
                                                : 'border-border-strong bg-card',
                                            )}
                                          >
                                            {picked && (
                                              <span className="size-1.5 rounded-full bg-background" />
                                            )}
                                          </span>
                                          <span
                                            title={vClients.title}
                                            className="truncate text-[0.78125rem] font-semibold text-foreground"
                                          >
                                            {vClients.label}
                                          </span>
                                          {mtimeText && (
                                            <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                                              {mtimeText}
                                            </span>
                                          )}
                                          {vIdx === 0 && (
                                            <span className="shrink-0 rounded-[4px] bg-secondary px-1.5 py-[1px] text-[0.625rem] font-medium text-ink-2">
                                              最近修改
                                            </span>
                                          )}
                                        </div>
                                        <span
                                          className={cn(
                                            'shrink-0 rounded-[5px] px-1.5 py-[1px] text-[0.65625rem] font-medium',
                                            picked
                                              ? 'bg-foreground text-background'
                                              : 'border border-border bg-secondary text-ink-2',
                                          )}
                                        >
                                          {picked ? '将导入此配置' : '点击选用'}
                                        </span>
                                      </div>

                                      <div
                                        title={vPath.title}
                                        className="truncate font-mono text-[0.6875rem] text-ink-3"
                                      >
                                        {vPath.label}
                                      </div>

                                      <SideBySideConfigFields
                                        rows={conflictComparisonRows}
                                        columnIndex={vIdx}
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          ) : (
                            managedUpstream &&
                            managedComparisonRows && (
                              <div className="space-y-2.5">
                                <p className="text-[0.75rem] text-ink-2">
                                  {managedDiffFieldCount === 0
                                    ? '与 Zevan 当前配置关键字段一致（无可见差异）'
                                    : `与 Zevan 当前配置对比（已高亮 ${managedDiffFieldCount} 处差异字段）`}
                                </p>
                                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                  <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                                        Zevan 当前配置
                                      </span>
                                      <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                                        当前生效
                                      </span>
                                    </div>
                                    <div className="truncate font-mono text-[0.6875rem] text-ink-3">
                                      {managedUpstream.scope}/{managedUpstream.name}
                                    </div>
                                    <SideBySideConfigFields
                                      rows={managedComparisonRows}
                                      columnIndex={0}
                                    />
                                  </div>

                                  <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                                    <div className="flex items-center justify-between gap-2">
                                      <span
                                        title={sourceInfo.title}
                                        className="truncate text-[0.78125rem] font-semibold text-foreground"
                                      >
                                        待导入配置 · {sourceInfo.label}
                                      </span>
                                      <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                                        改名或改作用域后可导入
                                      </span>
                                    </div>
                                    <div
                                      title={activePathInfo.title}
                                      className="truncate font-mono text-[0.6875rem] text-ink-3"
                                    >
                                      {activePathInfo.label}
                                    </div>
                                    <SideBySideConfigFields
                                      rows={managedComparisonRows}
                                      columnIndex={1}
                                    />
                                  </div>
                                </div>
                              </div>
                            )
                          )}
                        </div>
                      </div>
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
