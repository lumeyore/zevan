import { ArrowUpRight } from '@phosphor-icons/react';
import { Tooltip } from '@/components/motion/tooltip';
import { McpBulkCheckbox, McpCardBody, McpSemanticIcon } from '@/components/semantic-icon-badge';
import { Button } from '@/components/ui/button';
import {
  UpstreamFailureTooltipContent,
  UpstreamVisibilityBadge,
} from '@/components/upstream-status-badge';
import type {
  OverviewResponse,
  ProjectServiceSummary,
  ProjectSummary,
  UpstreamDef,
  UpstreamStatus,
  UpstreamSummary,
} from '@/lib/api';
import {
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getUpstreamStatusMeta,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { formatConciseMcpTargetSummary, formatMcpTransportLabel } from '@/lib/mcp-target-summary';
import { resolveProjectColorHex } from '@/lib/palette';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { useMcpV3Text } from '@/locales/v3/mcp-redesign';

export interface ProjectServiceItemProps {
  projectId: string;
  svc: ProjectServiceSummary;
  manifestUpstreams: Record<string, UpstreamDef>;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  overviewSnapshot: OverviewResponse | null;
  upstreamFailures: Record<string, { kind: string; ts: number; message: string }>;
  removingServices: Record<string, boolean>;
  projectMetaMap: ReadonlyMap<string, Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  bulkMode: boolean;
  selected: boolean;
  onToggleSelect: (name: string) => void;
  onRequestRemove: (target: { name: string; displayName: string; isLastProject: boolean }) => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

function useProjectServiceMeta(props: ProjectServiceItemProps) {
  const { locale, t } = useI18n();
  const mcpText = useMcpV3Text(locale);
  const {
    projectId,
    svc,
    manifestUpstreams,
    upstreamStatusMap,
    overviewSnapshot,
    upstreamFailures,
    removingServices,
    projectMetaMap,
  } = props;
  const uname = svc.name;
  const udef = manifestUpstreams[uname] ?? upstreamStatusMap[uname]?.definition;
  const description = (svc.description ?? udef?.description ?? '').trim();
  const endpoint = udef ? formatUpstreamEndpoint(udef) : '';
  const conciseTarget = udef ? formatConciseMcpTargetSummary(udef) : '';
  const upstreamSummary = upstreamStatusMap[uname];
  const isEnabled = svc.enabled;
  const isManaged = Boolean(upstreamSummary?.managed || udef?.managed?.enabled);
  const runtimeStatus: UpstreamStatus = upstreamSummary?.status ?? svc.status;
  const failure = upstreamFailures[uname];
  const statusMeta = getUpstreamStatusMeta(
    isEnabled ? runtimeStatus : 'disabled',
    svc.transport,
    isManaged,
  );
  const transportLabel = formatMcpTransportLabel(
    { transport: svc.transport, managed: isManaged, definition: udef },
    mcpText,
  );
  const health = resolveUpstreamHealth({
    enabled: isEnabled,
    status: runtimeStatus,
    health: upstreamSummary?.health ?? svc.health,
  });
  const isErrorState = health === 'offline';
  const errorTip = failure ? <UpstreamFailureTooltipContent failure={failure} /> : statusMeta.tip;
  const overviewServer = overviewSnapshot?.servers?.find(
    (s) => (s.scope === projectId || s.projectId === projectId) && (s.rawName || s.id) === uname,
  );
  const toolCount = upstreamSummary?.exposedTools ?? overviewServer?.toolCount ?? svc.exposedTools;
  const srvTokens = upstreamSummary?.estimatedTokens ?? overviewServer?.estimatedTokens ?? 0;
  const displayName = svc.title || uname;
  const boundProjects = svc.projectScope.projects || [];
  const isShared = boundProjects.length >= 2;
  const sharedTooltip = isShared
    ? boundProjects
        .map((pid) => projectMetaMap.get(pid)?.name || pid)
        .join(t('upstreams.visibility.listSeparator'))
    : undefined;
  const isRemoving = Boolean(removingServices[uname]);

  return {
    scope: upstreamSummary?.scope || 'global',
    uname,
    udef,
    description,
    endpoint,
    conciseTarget,
    isEnabled,
    isManaged,
    statusMeta,
    transportLabel,
    health,
    isErrorState,
    errorTip,
    toolCount,
    srvTokens,
    displayName,
    boundProjects,
    isShared,
    sharedTooltip,
    isRemoving,
  };
}

function ProjectServiceActions({
  m,
  compact = false,
  onOpenUpstream,
  onRequestRemove,
}: {
  m: ReturnType<typeof useProjectServiceMeta>;
  compact?: boolean;
  onOpenUpstream?: (scope: string, name: string) => void;
  onRequestRemove: ProjectServiceItemProps['onRequestRemove'];
}) {
  const { t } = useI18n();
  const btnCls = compact
    ? 'h-[24px] rounded-[6px] border-0 bg-transparent px-1.5 text-[11.5px] text-ink-2'
    : 'h-[22px] rounded-[6px] border-0 bg-transparent px-1.5 text-[11.5px] text-ink-2';
  return (
    <div className={cn('flex shrink-0 items-center', compact ? 'gap-1.5' : 'gap-2.5')}>
      {onOpenUpstream && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => onOpenUpstream(m.scope, m.uname)}
          className={cn(
            btnCls,
            'hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]',
          )}
        >
          <span>{t('projects.servicesTab.manage')}</span>
          <ArrowUpRight className={compact ? 'size-3' : 'size-3.5'} />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={m.isRemoving}
        onClick={() =>
          onRequestRemove({
            name: m.uname,
            displayName: m.displayName,
            isLastProject: m.boundProjects.length <= 1,
          })
        }
        className={cn(btnCls, 'hover:bg-destructive/10 hover:text-destructive')}
      >
        {t('projects.servicesTab.removeFromProject')}
      </Button>
    </div>
  );
}

function ProjectServiceToolsTokens({
  toolCount,
  srvTokens,
}: {
  toolCount: number;
  srvTokens: number;
}) {
  const { t, plural } = useI18n();
  return (
    <>
      <span className="truncate">
        {plural(toolCount, {
          one: t('projects.services.toolCountOne'),
          other: t('projects.services.toolCountOther'),
        })}
      </span>
      <span aria-hidden="true">·</span>
      <span
        title={formatTokensTooltip(srvTokens)}
        className={cn(
          'shrink-0 font-mono text-[11.5px]',
          srvTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
            'font-medium text-amber-700 dark:text-amber-300',
        )}
      >
        {formatTokensK(srvTokens)}
      </span>
    </>
  );
}

function ProjectServiceIcon({
  m,
  transport,
  size,
}: {
  m: ReturnType<typeof useProjectServiceMeta>;
  transport: string;
  size: 'card' | 'row' | 'mcpCard';
}) {
  return (
    <McpSemanticIcon
      name={m.displayName || m.uname}
      icon={m.udef?.icon}
      description={m.description}
      command={m.udef?.command}
      args={m.udef?.args}
      url={m.udef?.url}
      transport={transport}
      size={size}
      disabled={!m.isEnabled}
      statusDot={{
        dotClass: m.statusMeta.dotClass,
        label: m.statusMeta.label,
        ...(size === 'card' || size === 'mcpCard'
          ? {
              attrs: {
                'data-project-mcp-card-status': m.uname,
                'data-project-mcp-card-status-mode':
                  m.health === 'running' ? 'dot-only' : 'dot-label',
              },
            }
          : {}),
      }}
    />
  );
}

function SharedProjectDots({
  boundProjects,
  projectMetaMap,
}: {
  boundProjects: readonly string[];
  projectMetaMap: ProjectServiceItemProps['projectMetaMap'];
}) {
  return (
    <>
      {boundProjects.slice(0, 3).map((pid) => (
        <span
          key={pid}
          aria-hidden="true"
          className="size-[5px] shrink-0 rounded-full"
          style={{ backgroundColor: resolveProjectColorHex(projectMetaMap.get(pid)?.color) }}
        />
      ))}
    </>
  );
}

function projectBulkProps(
  bulkMode: boolean,
  selected: boolean,
  uname: string,
  onToggleSelect: (name: string) => void,
) {
  return {
    role: bulkMode ? ('button' as const) : undefined,
    tabIndex: bulkMode ? 0 : undefined,
    'data-project-mcp-selected': selected ? 'true' : 'false',
    'data-row-selected': selected ? 'true' : undefined,
    onClick: bulkMode ? () => onToggleSelect(uname) : undefined,
    onKeyDown: bulkMode
      ? (e: React.KeyboardEvent) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleSelect(uname);
          }
        }
      : undefined,
  };
}

/** ModelScope single-layer flat card for Project Detail -> MCP tab */
export function ProjectServiceCard(props: ProjectServiceItemProps) {
  const m = useProjectServiceMeta(props);
  const {
    svc,
    bulkMode,
    selected,
    projectMetaMap,
    onToggleSelect,
    onRequestRemove,
    onOpenUpstream,
  } = props;

  return (
    <div
      data-project-mcp-card={m.uname}
      {...projectBulkProps(bulkMode, selected, m.uname, onToggleSelect)}
      className={cn(
        'zv-mcp-card shadow-none',
        bulkMode && 'cursor-pointer',
        selected && 'border-primary',
        !m.isEnabled && 'opacity-75 hover:opacity-100',
      )}
    >
      <McpCardBody
        titleRow={
          <>
            {bulkMode ? <McpBulkCheckbox checked={selected} /> : null}
            <span className={cn('zv-mcp-card-title', !m.isEnabled && 'text-ink-2')}>
              {m.displayName}
            </span>
            <span
              data-project-mcp-protocol-pill={m.uname}
              data-disabled={!m.isEnabled ? 'true' : undefined}
              className="zv-mcp-proto-pill"
            >
              {m.transportLabel}
            </span>
          </>
        }
        tagsRow={
          <>
            {m.isErrorState ? (
              <Tooltip content={m.errorTip} side="top" sideOffset={6}>
                <span className="inline-flex h-5 shrink-0 cursor-help items-center rounded-[5px] border border-orange-500/30 bg-orange-500/10 px-1.5 text-[11px] font-medium text-[#ea580c] dark:text-orange-400">
                  {m.statusMeta.label}
                </span>
              </Tooltip>
            ) : (
              <span className={cn('zv-mcp-tag', !m.isEnabled && 'text-ink-3')}>
                {m.statusMeta.label}
              </span>
            )}
            {m.isShared ? (
              <span title={m.sharedTooltip} className="zv-mcp-tag">
                <SharedProjectDots
                  boundProjects={m.boundProjects}
                  projectMetaMap={projectMetaMap}
                />
              </span>
            ) : null}
            {m.udef?.agents ? <UpstreamVisibilityBadge agents={m.udef.agents} compact /> : null}
          </>
        }
        icon={<ProjectServiceIcon m={m} transport={svc.transport} size="mcpCard" />}
        body={
          m.description ? (
            <p
              data-project-mcp-description={m.uname}
              title={m.description}
              className="zv-mcp-card-desc line-clamp-2"
            >
              {m.description}
            </p>
          ) : m.conciseTarget ? (
            <div
              data-project-mcp-fallback={m.uname}
              title={m.endpoint || m.conciseTarget}
              className="zv-mcp-card-target"
            >
              {m.conciseTarget}
            </div>
          ) : null
        }
        footerAttrs={{ 'data-card-footer': 'true' }}
        footer={
          <>
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden text-[11.5px] tabular-nums text-ink-3">
              <ProjectServiceToolsTokens toolCount={m.toolCount} srvTokens={m.srvTokens} />
            </div>
            {!bulkMode ? (
              <ProjectServiceActions
                m={m}
                onOpenUpstream={onOpenUpstream}
                onRequestRemove={onRequestRemove}
              />
            ) : null}
          </>
        }
      />
    </div>
  );
}

/** Compact two-line borderless row representation for Project Detail -> MCP tab */
export function ProjectServiceRow(props: ProjectServiceItemProps) {
  const { t } = useI18n();
  const m = useProjectServiceMeta(props);
  const {
    svc,
    bulkMode,
    selected,
    projectMetaMap,
    onToggleSelect,
    onRequestRemove,
    onOpenUpstream,
  } = props;

  return (
    <div
      data-project-mcp-row={m.uname}
      {...projectBulkProps(bulkMode, selected, m.uname, onToggleSelect)}
      className={cn(
        'zv-ms-list-row text-[0.78125rem]',
        selected && 'border-primary',
        bulkMode && 'cursor-pointer',
        !m.isEnabled && 'opacity-72',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {bulkMode ? <McpBulkCheckbox checked={selected} /> : null}
        <ProjectServiceIcon m={m} transport={svc.transport} size="row" />

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <div
              data-project-mcp-row-name-wrap={m.uname}
              className="inline-flex min-w-0 items-center"
            >
              <span className="truncate font-sans text-[13.5px] font-[550] tracking-[-0.01em] text-foreground">
                {m.displayName}
              </span>
            </div>
            <span className="shrink-0 rounded-[5px] bg-card-inner px-1.5 py-[1px] text-[11px] font-medium text-ink-3">
              {svc.transport.toUpperCase()}
            </span>
            {m.isErrorState ? (
              <Tooltip content={m.errorTip} side="top" sideOffset={6}>
                <span className="inline-flex shrink-0 cursor-help items-center rounded-[5px] border border-orange-500/30 bg-orange-500/10 px-1.5 py-[1px] text-[11px] font-medium text-[#ea580c] dark:text-orange-400">
                  {m.statusMeta.label}
                </span>
              </Tooltip>
            ) : null}
            {m.udef?.agents ? <UpstreamVisibilityBadge agents={m.udef.agents} compact /> : null}
          </div>

          <div className="mt-0.5 flex min-w-0 items-center">
            {m.description ? (
              <span
                data-project-mcp-row-description={m.uname}
                title={m.description}
                className="min-w-0 flex-1 truncate text-[12.5px] text-ink-3"
              >
                {m.description}
              </span>
            ) : m.conciseTarget ? (
              <span
                data-project-mcp-row-fallback={m.uname}
                title={m.endpoint || m.conciseTarget}
                className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-3"
              >
                {m.conciseTarget}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <div className="hidden shrink-0 items-center gap-1.5 text-[11.5px] tabular-nums text-ink-3 sm:inline-flex">
          {m.isShared ? (
            <span title={m.sharedTooltip} className="inline-flex shrink-0 items-center gap-1">
              <SharedProjectDots boundProjects={m.boundProjects} projectMetaMap={projectMetaMap} />
              <span>
                {t('projects.servicesTab.sharedAcross', { count: m.boundProjects.length })}
              </span>
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <ProjectServiceToolsTokens toolCount={m.toolCount} srvTokens={m.srvTokens} />
          </span>
        </div>

        {!bulkMode ? (
          <ProjectServiceActions
            m={m}
            compact
            onOpenUpstream={onOpenUpstream}
            onRequestRemove={onRequestRemove}
          />
        ) : null}
      </div>
    </div>
  );
}
