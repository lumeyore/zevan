import { PencilSimple } from '@phosphor-icons/react';
import { ItemNotePill } from '@/components/item-note-strip';
import { Tooltip } from '@/components/motion/tooltip';
import { McpBulkCheckbox, McpCardBody, McpSemanticIcon } from '@/components/semantic-icon-badge';
import { Button } from '@/components/ui/button';
import {
  ClientVisibilityIcons,
  resolveVisibilityIconSummary,
} from '@/components/upstream-status-badge';
import type { ProjectScope } from '@/lib/api';
import {
  formatMemoryBytes,
  formatTokensK,
  formatUpstreamEndpoint,
  getUpstreamStatusMeta,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import { McpQuickActionStrip } from './McpQuickActionStrip';
import {
  extractUpstreamLastError,
  resolveUpstreamNote,
  type UpstreamSummaryV3,
} from './mcp-v3-api';
import {
  formatConciseMcpTargetSummary,
  formatMcpTransportLabel,
  isManagedMcpService,
  type McpProjectMeta,
} from './mcp-v3-helpers';

export interface McpServiceItemProps {
  service: UpstreamSummaryV3;
  projects: readonly McpProjectMeta[];
  projectMetaMap: ReadonlyMap<string, McpProjectMeta>;
  bulkMode: boolean;
  selected: boolean;
  stripOpen: boolean;
  busy?: boolean;
  onStripOpenChange: (next: boolean) => void;
  onToggleSelect: (name: string) => void;
  onOpenDetail: (service: UpstreamSummaryV3, initialTab: 'tools' | 'runtime') => void;
  onSleepOrWake: (service: UpstreamSummaryV3) => void;
  onReconnect: (service: UpstreamSummaryV3) => void;
  onSaveScope: (service: UpstreamSummaryV3, nextScope: ProjectScope) => Promise<boolean>;
  onSaveClients: (service: UpstreamSummaryV3, nextAgents: { only: string[] }) => Promise<boolean>;
  onToggleEnable: (service: UpstreamSummaryV3) => void;
  onEditNote?: (service: UpstreamSummaryV3) => void;
  onClearNote?: (service: UpstreamSummaryV3) => void;
}

const OFFLINE_BTN_CLS =
  'h-5 rounded-[5px] border-orange-500/35 bg-[var(--zv-card-inner)] px-1.5 text-[11.5px] hover:bg-surface-hover';
const SCOPE_CHIP_CLS =
  'inline-flex h-5 shrink-0 items-center rounded-[5px] border border-border bg-card-subtle px-1.5 font-medium text-ink-2';

function ScopeAndClientFooter({
  service,
  projectMetaMap,
  compact = false,
  card = false,
}: {
  service: UpstreamSummaryV3;
  projectMetaMap: ReadonlyMap<string, McpProjectMeta>;
  compact?: boolean;
  card?: boolean;
}) {
  const { locale } = useI18n();
  const text = useMcpV3Text(locale);
  const scope = resolveUpstreamProjectScope(service);
  const vis = resolveVisibilityIconSummary(service.agents, compact ? 2 : 4);

  const maxProjects = compact ? 1 : 2;
  const visibleProjects = scope.mode === 'selected' ? scope.projects.slice(0, maxProjects) : [];
  const overflowProjects =
    scope.mode === 'selected' ? Math.max(0, scope.projects.length - maxProjects) : 0;

  const chipCls = card ? 'zv-mcp-tag' : SCOPE_CHIP_CLS;

  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-1',
        compact ? 'flex-nowrap overflow-hidden' : 'flex-wrap gap-1.5',
        !card && 'text-xs',
      )}
    >
      {scope.mode === 'all' ? (
        <span className={chipCls}>{text.groups.global}</span>
      ) : scope.mode === 'selected' && visibleProjects.length > 0 ? (
        <>
          {visibleProjects.map((pid) => {
            const meta = projectMetaMap.get(pid);
            return (
              <span key={pid} className={cn(chipCls, 'max-w-[6.75rem] min-w-0 shrink gap-1')}>
                <span
                  aria-hidden="true"
                  className="size-[5px] shrink-0 rounded-full"
                  style={{ backgroundColor: resolveProjectColorHex(meta?.color) }}
                />
                <span className="truncate">{meta?.name?.trim() || pid}</span>
              </span>
            );
          })}
          {overflowProjects > 0 ? (
            <Tooltip
              content={scope.projects
                .map((pid) => projectMetaMap.get(pid)?.name?.trim() || pid)
                .join(' · ')}
              side="top"
              sideOffset={6}
            >
              <span className={cn(chipCls, 'px-1 tabular-nums text-ink-3')}>
                +{overflowProjects}
              </span>
            </Tooltip>
          ) : null}
        </>
      ) : (
        <span
          className={cn(
            'inline-flex h-5 shrink-0 items-center rounded-[5px] border border-dashed px-1.5 font-medium text-ink-3',
            card
              ? 'border-black/[0.12] bg-white/80 text-[11px] dark:border-white/[0.14] dark:bg-[#18191d]/80'
              : 'border-border',
          )}
        >
          {text.groups.unassigned}
        </span>
      )}

      {vis.kind === 'only' && vis.total > 0 ? (
        <Tooltip content={vis.tooltip || text.card.restrictedClientsTip} side="top" sideOffset={6}>
          <span
            data-mcp-restricted-clients={service.name}
            className="inline-flex shrink-0 items-center gap-1 border-l border-border pl-1.5"
          >
            <ClientVisibilityIcons items={vis.visible} overflow={vis.overflow} size="xs" />
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}

function McpMetricsReadout({
  service,
  showMemory,
  memBytes,
  toolsCountText,
  attrName,
  className,
}: {
  service: UpstreamSummaryV3;
  showMemory: boolean;
  memBytes: number;
  toolsCountText: string;
  attrName: 'data-mcp-card-metrics' | 'data-mcp-row-metrics';
  className: string;
}) {
  return (
    <span {...{ [attrName]: service.name }} className={className}>
      <span className="truncate">{toolsCountText}</span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0 font-mono text-[11.5px]">
        {formatTokensK(service.estimatedTokens)}
      </span>
      {showMemory ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{formatMemoryBytes(memBytes)}</span>
        </>
      ) : null}
    </span>
  );
}

function useMcpServiceMeta(props: McpServiceItemProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);
  const { service, bulkMode, onToggleSelect, onOpenDetail } = props;
  const isManaged = isManagedMcpService(service);
  const health = resolveUpstreamHealth(service);
  const isOffline = health === 'offline';
  const isDisabled = health === 'disabled';
  const statusMeta = getUpstreamStatusMeta(
    isDisabled ? 'disabled' : service.status,
    service.transport,
    isManaged,
    locale,
  );
  const transportLabel = formatMcpTransportLabel(service, text);
  const note = resolveUpstreamNote(service);
  const noteActionLabel = note ? t('upstreams.note.editAction') : t('upstreams.note.addAction');
  const description = (service.description ?? service.definition.description ?? '').trim();
  const endpoint = formatUpstreamEndpoint(service.definition);
  const conciseTarget = formatConciseMcpTargetSummary(service.definition);
  const lastError = extractUpstreamLastError(service);
  const memBytes = service.lifecycle?.memoryBytes ?? 0;
  const showMemory = isManaged && health === 'running' && memBytes > 0;
  const toolsCountText = fmtMcpText(text.card.toolsCount, {
    enabled: service.exposedTools,
    total: service.totalTools,
  });
  const handleActivate = () => {
    if (bulkMode) {
      onToggleSelect(service.name);
      return;
    }
    onOpenDetail(service, isOffline ? 'runtime' : 'tools');
  };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleActivate();
    }
  };
  return {
    text,
    health,
    isOffline,
    isDisabled,
    statusMeta,
    transportLabel,
    note,
    noteActionLabel,
    description,
    endpoint,
    conciseTarget,
    lastError,
    memBytes,
    showMemory,
    toolsCountText,
    handleActivate,
    handleKeyDown,
  };
}

function McpServiceIcon({
  service,
  description,
  size,
  statusMeta,
  cardHealth,
}: {
  service: UpstreamSummaryV3;
  description: string;
  size: 'card' | 'row' | 'mcpCard';
  statusMeta: { dotClass: string; label: string };
  cardHealth?: string;
}) {
  return (
    <McpSemanticIcon
      name={service.name}
      icon={service.icon ?? service.definition?.icon}
      description={description}
      command={service.definition.command}
      args={service.definition.args}
      url={service.definition.url}
      transport={service.transport}
      size={size}
      disabled={!service.enabled}
      statusDot={{
        dotClass: statusMeta.dotClass,
        label: statusMeta.label,
        ...(cardHealth
          ? {
              attrs: {
                'data-mcp-card-status': service.name,
                'data-mcp-card-status-mode': cardHealth === 'running' ? 'dot-only' : 'dot-label',
              },
            }
          : {}),
      }}
    />
  );
}

function McpNoteEditButton({
  service,
  label,
  attrName,
  onEditNote,
}: {
  service: UpstreamSummaryV3;
  label: string;
  attrName: 'data-mcp-card-note-btn' | 'data-mcp-row-note-btn';
  onEditNote: (service: UpstreamSummaryV3) => void;
}) {
  return (
    <Tooltip delay={0} content={label} side="top" sideOffset={6}>
      <button
        type="button"
        aria-label={label}
        {...{ [attrName]: service.name }}
        onClick={(e) => {
          e.stopPropagation();
          onEditNote(service);
        }}
        className="zv-ghost-icon-btn zv-focus-ring inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
      >
        <PencilSimple aria-hidden="true" className="size-3" />
      </button>
    </Tooltip>
  );
}

function McpItemNotePill({
  service,
  note,
  label,
  variant,
  bulkMode,
  onEditNote,
  onClearNote,
}: {
  service: UpstreamSummaryV3;
  note: string;
  label: string;
  variant: 'card' | 'list';
  bulkMode: boolean;
  onEditNote?: (service: UpstreamSummaryV3) => void;
  onClearNote?: (service: UpstreamSummaryV3) => void;
}) {
  const interactive = !bulkMode && Boolean(onEditNote);
  const isCard = variant === 'card';
  return (
    <ItemNotePill
      note={note}
      interactive={interactive}
      showIcon={!isCard}
      ariaLabel={label}
      onEdit={onEditNote ? () => onEditNote(service) : undefined}
      onClear={!bulkMode && onClearNote ? () => onClearNote(service) : undefined}
      pillAttrs={{ 'data-mcp-note-pill': service.name }}
      textAttrName="data-mcp-note-text"
      clearAttrName="data-mcp-note-clear-btn"
      itemId={service.name}
      className={cn(
        'group/note zv-note-pill-base',
        isCard
          ? cn('zv-card-note-pill', interactive && 'zv-focus-ring cursor-pointer')
          : cn(
              'max-w-[180px] rounded-[5px] bg-card-inner text-[11px] text-ink-2',
              interactive && 'zv-focus-ring cursor-pointer hover:bg-surface-hover',
            ),
      )}
    />
  );
}

function McpItemQuickStrip({ props, bounded }: { props: McpServiceItemProps; bounded?: boolean }) {
  if (props.bulkMode) return null;
  return (
    <McpQuickActionStrip
      service={props.service}
      projects={props.projects}
      open={props.stripOpen}
      busy={props.busy}
      bounded={bounded}
      onOpenChange={props.onStripOpenChange}
      onSleepOrWake={props.onSleepOrWake}
      onReconnect={props.onReconnect}
      onSaveScope={props.onSaveScope}
      onSaveClients={props.onSaveClients}
      onToggleEnable={props.onToggleEnable}
    />
  );
}

/** ModelScope single-layer flat card for an MCP service in full-width browse grid */
export function McpServiceCard(props: McpServiceItemProps) {
  const {
    service,
    projectMetaMap,
    bulkMode,
    selected,
    stripOpen,
    busy,
    onOpenDetail,
    onReconnect,
    onEditNote,
    onClearNote,
  } = props;
  const {
    text,
    health,
    isOffline,
    isDisabled,
    statusMeta,
    transportLabel,
    note,
    noteActionLabel,
    description,
    endpoint,
    conciseTarget,
    lastError,
    memBytes,
    showMemory,
    toolsCountText,
    handleActivate,
    handleKeyDown,
  } = useMcpServiceMeta(props);

  return (
    <div
      role="button"
      tabIndex={0}
      data-mcp-card={service.name}
      data-mcp-selected={selected ? 'true' : 'false'}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={cn(
        'zv-mcp-card zv-focus-ring group relative z-0 cursor-pointer shadow-none',
        selected
          ? 'border-primary'
          : isOffline && 'border-orange-500/45 hover:border-orange-500/75',
        isDisabled && 'opacity-75 hover:opacity-100',
      )}
    >
      <McpCardBody
        titleRow={
          <>
            {bulkMode ? <McpBulkCheckbox checked={selected} /> : null}
            <span className={cn('zv-mcp-card-title', isDisabled && 'text-ink-2')}>
              {service.name}
            </span>
            <span
              data-mcp-protocol-pill={service.name}
              data-disabled={isDisabled ? 'true' : undefined}
              className="zv-mcp-proto-pill"
            >
              {transportLabel}
            </span>
          </>
        }
        tagsRow={
          <>
            <ScopeAndClientFooter service={service} projectMetaMap={projectMetaMap} compact card />
            {note ? (
              <McpItemNotePill
                service={service}
                note={note}
                label={noteActionLabel}
                variant="card"
                bulkMode={bulkMode}
                onEditNote={onEditNote}
                onClearNote={onClearNote}
              />
            ) : !bulkMode && onEditNote ? (
              <McpNoteEditButton
                service={service}
                label={noteActionLabel}
                attrName="data-mcp-card-note-btn"
                onEditNote={onEditNote}
              />
            ) : null}
          </>
        }
        icon={
          <McpServiceIcon
            service={service}
            description={description}
            size="mcpCard"
            statusMeta={statusMeta}
            cardHealth={health}
          />
        }
        body={
          isOffline ? (
            <div
              data-mcp-offline-strip={service.name}
              className="flex w-full items-center justify-between gap-1.5 rounded-[5px] border border-orange-500/35 bg-orange-500/[0.08] px-2 py-0.5 text-[11.5px] text-[#c2410c] dark:text-orange-300"
            >
              <span
                title={lastError || text.card.offlineFallbackError}
                className="min-w-0 flex-1 truncate"
              >
                {lastError || text.card.offlineFallbackError}
              </span>
              {!bulkMode ? (
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    data-mcp-inline-reconnect={service.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      onReconnect(service);
                    }}
                    className={cn(OFFLINE_BTN_CLS, 'text-foreground')}
                  >
                    {text.actions.reconnect}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-mcp-view-error={service.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenDetail(service, 'runtime');
                    }}
                    className={cn(OFFLINE_BTN_CLS, 'text-[#c2410c] dark:text-orange-300')}
                  >
                    {text.actions.viewError}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : description ? (
            <p
              data-mcp-card-description={service.name}
              title={description}
              className="zv-mcp-card-desc line-clamp-2"
            >
              {description}
            </p>
          ) : conciseTarget ? (
            <div
              data-mcp-card-fallback={service.name}
              title={endpoint || conciseTarget}
              className="zv-mcp-card-target"
            >
              {conciseTarget}
            </div>
          ) : null
        }
        footerAttrs={{ 'data-mcp-card-footer': service.name }}
        footer={
          <>
            <div
              className={cn(
                'flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden text-[11.5px] transition-opacity duration-75',
                stripOpen && 'pointer-events-none opacity-0',
              )}
            >
              <McpMetricsReadout
                service={service}
                showMemory={showMemory}
                memBytes={memBytes}
                toolsCountText={toolsCountText}
                attrName="data-mcp-card-metrics"
                className="inline-flex min-w-0 shrink items-center gap-1 truncate tabular-nums text-ink-3"
              />
            </div>
            <McpItemQuickStrip props={props} />
          </>
        }
      />
    </div>
  );
}

/** Compact 2-line borderless row representation of an MCP service */
export function McpServiceRow(props: McpServiceItemProps) {
  const {
    service,
    projectMetaMap,
    bulkMode,
    selected,
    stripOpen,
    onOpenDetail,
    onEditNote,
    onClearNote,
  } = props;
  const {
    text,
    isOffline,
    isDisabled,
    statusMeta,
    transportLabel,
    note,
    noteActionLabel,
    description,
    endpoint,
    conciseTarget,
    lastError,
    memBytes,
    showMemory,
    toolsCountText,
    handleActivate,
    handleKeyDown,
  } = useMcpServiceMeta(props);

  return (
    <div
      role="button"
      tabIndex={0}
      data-mcp-row={service.name}
      data-mcp-selected={selected ? 'true' : 'false'}
      data-row-selected={selected ? 'true' : undefined}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={cn(
        'zv-ms-list-row zv-focus-ring group relative z-0 cursor-pointer',
        selected
          ? 'border-primary'
          : isOffline && 'border-orange-500/45 hover:border-orange-500/75',
        isDisabled && 'opacity-72',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {bulkMode ? <McpBulkCheckbox checked={selected} /> : null}
        <McpServiceIcon
          service={service}
          description={description}
          size="row"
          statusMeta={statusMeta}
        />

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <div data-mcp-row-name-wrap={service.name} className="inline-flex min-w-0 items-center">
              <span className="truncate font-sans text-[13.5px] font-[550] tracking-[-0.01em] text-foreground">
                {service.name}
              </span>
            </div>
            <span className="shrink-0 rounded-[5px] bg-card-inner px-1.5 py-[1px] text-[11px] font-medium text-ink-3">
              {transportLabel}
            </span>
            <ScopeAndClientFooter service={service} projectMetaMap={projectMetaMap} compact />
            {note ? (
              <McpItemNotePill
                service={service}
                note={note}
                label={noteActionLabel}
                variant="list"
                bulkMode={bulkMode}
                onEditNote={onEditNote}
                onClearNote={onClearNote}
              />
            ) : null}
          </div>

          <div className="mt-0.5 flex min-w-0 items-center">
            {isOffline ? (
              <span
                data-mcp-row-error={service.name}
                title={lastError || text.card.offlineFallbackError}
                className="min-w-0 flex-1 truncate text-[12.5px] text-[#c2410c] dark:text-orange-300"
              >
                {lastError || text.card.offlineFallbackError}
              </span>
            ) : description ? (
              <span
                data-mcp-row-description={service.name}
                title={description}
                className="min-w-0 flex-1 truncate text-[12.5px] text-ink-3"
              >
                {description}
              </span>
            ) : conciseTarget ? (
              <span
                data-mcp-row-fallback={service.name}
                title={endpoint || conciseTarget}
                className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-3"
              >
                {conciseTarget}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="relative flex shrink-0 items-center gap-2">
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 transition-opacity duration-75',
            stripOpen && 'pointer-events-none opacity-0',
          )}
        >
          {!bulkMode && onEditNote && !note ? (
            <McpNoteEditButton
              service={service}
              label={noteActionLabel}
              attrName="data-mcp-row-note-btn"
              onEditNote={onEditNote}
            />
          ) : null}
          {isOffline && !bulkMode ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-mcp-view-error={service.name}
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail(service, 'runtime');
              }}
              className="h-6 rounded-[6px] border-orange-500/35 px-2 text-[11px] text-[#c2410c] dark:text-orange-300"
            >
              {text.actions.viewError}
            </Button>
          ) : null}
          <McpMetricsReadout
            service={service}
            showMemory={showMemory}
            memBytes={memBytes}
            toolsCountText={toolsCountText}
            attrName="data-mcp-row-metrics"
            className="hidden shrink-0 items-center gap-1 text-[11.5px] tabular-nums text-ink-3 md:inline-flex"
          />
        </div>
        <McpItemQuickStrip props={props} bounded={false} />
      </div>
    </div>
  );
}
