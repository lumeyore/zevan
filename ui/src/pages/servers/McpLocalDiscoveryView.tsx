import { ArrowsClockwise, Check } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { Button } from '@/components/ui/button';
import {
  applyImportCandidates,
  type ImportCandidate,
  scanLocalConfigs,
  type UpstreamSummary,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  buildImportCardGroups,
  buildImportUpstreamDef,
  extractImportClientName,
  formatRedactedImportEndpoint,
  type ImportCardGroup,
  shortenImportPath,
} from '@/lib/import-helpers';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { McpProjectMeta } from './mcp-v3-helpers';

export interface McpLocalDiscoveryViewProps {
  existingUpstreams: readonly UpstreamSummary[];
  projects: readonly McpProjectMeta[];
  refreshTrigger: number;
  onUnadoptedCountChange?: (count: number) => void;
  onAdopted: () => Promise<void>;
}

interface DiscoveryDisplayRow {
  group: ImportCardGroup;
  candidate: ImportCandidate;
  clientName: string;
  endpoint: string;
  shortPath: string;
  adopted: boolean;
}

/** Local Discovery tab scanning installed AI client configs for unadopted direct MCP servers */
export function McpLocalDiscoveryView({
  existingUpstreams,
  projects,
  refreshTrigger,
  onUnadoptedCountChange,
  onAdopted,
}: McpLocalDiscoveryViewProps) {
  const { locale } = useI18n();
  const text = useMcpV3Text(locale);
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scannedOnce, setScannedOnce] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);

  const scanSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setScanError(null);
    try {
      const res = await scanLocalConfigs({ includeUserFiles: true, projectRoots: [] });
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      setCandidates(res.candidates || []);
      setScannedOnce(true);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      const msg = getErrorMessage(err);
      setScanError(msg);
      setScannedOnce(true);
      appToast.error(text.discovery.scanFailed, msg);
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current) {
        setScanning(false);
      }
    }
  }, [text.discovery.scanFailed]);

  useEffect(() => {
    void refreshTrigger;
    void runScan();
  }, [refreshTrigger, runScan]);

  const rows = useMemo<DiscoveryDisplayRow[]>(() => {
    const groups = buildImportCardGroups(candidates, [...existingUpstreams], [...projects]);
    const existingNames = new Set(existingUpstreams.map((u) => u.name.toLowerCase()));
    const out: DiscoveryDisplayRow[] = [];
    for (const group of groups) {
      const rep =
        group.variants[group.defaultVariantIndex]?.representative ??
        group.variants[0]?.representative;
      if (!rep) continue;
      const adopted =
        Boolean(group.initialManagedUpstream) ||
        existingNames.has(group.suggestedName.toLowerCase());
      const clientName = extractImportClientName(rep, locale);
      out.push({
        group,
        candidate: rep,
        clientName,
        endpoint: formatRedactedImportEndpoint(rep),
        shortPath: shortenImportPath(rep.sourcePath),
        adopted,
      });
    }
    return out;
  }, [candidates, existingUpstreams, locale, projects]);

  const unadoptedRows = useMemo(() => rows.filter((r) => !r.adopted), [rows]);

  useEffect(() => {
    onUnadoptedCountChange?.(unadoptedRows.length);
  }, [onUnadoptedCountChange, unadoptedRows.length]);

  const adoptSingle = async (row: DiscoveryDisplayRow) => {
    if (adoptingKey) return;
    setAdoptingKey(row.group.id);
    try {
      const def = buildImportUpstreamDef(row.candidate, row.candidate.suggestedShare, 'global');
      await applyImportCandidates({
        items: [
          {
            scope: 'global',
            name: row.group.suggestedName,
            definition: def,
          },
        ],
      });
      appToast.success(fmtMcpText(text.discovery.adoptedToast, { name: row.group.suggestedName }));
      await onAdopted();
    } catch (err: unknown) {
      appToast.error(text.discovery.adoptFailed, getErrorMessage(err));
    } finally {
      if (mountedRef.current) setAdoptingKey(null);
    }
  };

  const adoptAll = async () => {
    if (adoptingKey || unadoptedRows.length === 0) return;
    setAdoptingKey('__all__');
    try {
      const items = unadoptedRows.map((row) => ({
        scope: 'global',
        name: row.group.suggestedName,
        definition: buildImportUpstreamDef(row.candidate, row.candidate.suggestedShare, 'global'),
      }));
      await applyImportCandidates({ items });
      appToast.success(fmtMcpText(text.discovery.adoptedAllToast, { count: items.length }));
      await onAdopted();
    } catch (err: unknown) {
      appToast.error(text.discovery.adoptFailed, getErrorMessage(err));
    } finally {
      if (mountedRef.current) setAdoptingKey(null);
    }
  };

  return (
    <div
      data-mcp-discovery-view="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)]"
    >
      <div className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] px-5 pt-2.5 pb-5">
        <div data-mcp-discovery-toolbar="true" className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[0.75rem] leading-relaxed text-ink-2">
              {text.discovery.description}
            </p>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={scanning || Boolean(adoptingKey)}
                data-mcp-discovery-rescan="true"
                onClick={() => void runScan()}
                className="h-7.5 px-2.5 text-[13px]"
              >
                <ArrowsClockwise className={cn('size-3.5', scanning && 'animate-spin')} />
                <span>{text.discovery.rescan}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={unadoptedRows.length === 0 || Boolean(adoptingKey)}
                data-mcp-adopt-all="true"
                onClick={() => void adoptAll()}
                className="h-7.5 px-2.5 text-[13px] tabular-nums"
              >
                {adoptingKey === '__all__'
                  ? text.discovery.adopting
                  : fmtMcpText(text.discovery.adoptAll, { count: unadoptedRows.length })}
              </Button>
            </div>
          </div>
        </div>
        {scanning && !scannedOnce ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-16 animate-pulse rounded-[9px] bg-card-subtle" />
            ))}
          </div>
        ) : scanError && rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-[9px] border border-border bg-white px-6 py-12 text-center dark:bg-card">
            <p className="text-[0.8125rem] text-ink-2">{scanError}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void runScan()}>
              {text.actions.retry}
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-[9px] border border-dashed border-border bg-white/60 px-6 py-14 text-center dark:bg-card/40">
            <h3 className="text-[0.875rem] font-semibold text-foreground">
              {text.discovery.emptyTitle}
            </h3>
            <p className="max-w-md text-[0.75rem] text-ink-3">{text.discovery.emptyDesc}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {rows.map((row) => {
              const rowBusy = adoptingKey === row.group.id || adoptingKey === '__all__';
              return (
                <div
                  key={row.group.id}
                  data-mcp-discovered-item={row.group.suggestedName}
                  className="zv-ms-list-row flex-wrap"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ClientAvatar
                      name={row.clientName}
                      clientKind={row.candidate.clientName || row.clientName}
                      isDark={isDark}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono text-[0.8125rem] font-semibold text-foreground">
                          {row.group.suggestedName}
                        </span>
                        <span className="shrink-0 rounded-[5px] bg-card-subtle px-1.5 py-[1px] text-[11.5px] font-medium text-ink-3">
                          {row.clientName}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-3">
                        <span title={row.endpoint} className="max-w-[28rem] truncate font-mono">
                          {row.endpoint}
                        </span>
                        {row.shortPath ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span title={row.candidate.sourcePath} className="truncate font-mono">
                              {row.shortPath}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="shrink-0">
                    {row.adopted ? (
                      <span
                        data-mcp-adopted-badge={row.group.suggestedName}
                        className="inline-flex items-center gap-1 rounded-[6px] bg-emerald-500/12 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                      >
                        <Check weight="bold" className="size-3" />
                        <span>{text.discovery.adoptedBadge.replace(/^✓\s*/, '')}</span>
                      </span>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        disabled={Boolean(adoptingKey)}
                        data-mcp-adopt-btn={row.group.suggestedName}
                        onClick={() => void adoptSingle(row)}
                        className="h-7 rounded-[6px] px-2.5 text-[11.5px]"
                      >
                        {rowBusy ? text.discovery.adopting : text.discovery.adoptOne}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
