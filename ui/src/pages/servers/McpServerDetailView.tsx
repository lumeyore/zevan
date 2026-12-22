import { ArrowLeft, DotsThree, NoteBlank, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SchemeCTabIndicator } from '@/components/motion/tab-motion';
import { ProjectScopePopover } from '@/components/project-scope-popover';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import { getPopoverMotionProps } from '@/components/ui/overlays';
import { IconPickerDialog, UpstreamIconButton } from '@/components/upstream-icon';
import { UpstreamToolsPanel } from '@/components/upstream-tools-panel';
import { UpstreamVisibilityPopover } from '@/components/upstream-visibility-editor';
import type { ProjectScope, ServiceOverridesListResponse, UpstreamToolItem } from '@/lib/api';
import { formatTokensK, formatTokensTooltip, getUpstreamStatusMeta } from '@/lib/format';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { useTheme } from '@/lib/theme';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import { NoteEditDialog } from '@/pages/skills/library/SkillNoteDialog';
import { McpDetailConfigTab } from './McpDetailConfigTab';
import { McpDetailRuntimeTab } from './McpDetailRuntimeTab';
import { resolveUpstreamNote, type UpstreamDetailV3 } from './mcp-v3-api';
import {
  formatMcpTransportLabel,
  isManagedMcpService,
  type McpProjectMeta,
} from './mcp-v3-helpers';

export type McpDetailTab = 'tools' | 'runtime' | 'config';

export interface McpServerDetailViewProps {
  detail: UpstreamDetailV3;
  projects: readonly McpProjectMeta[];
  activeTab: McpDetailTab;
  onTabChange: (tab: McpDetailTab) => void;
  checkedTools: Record<string, boolean>;
  toolSyncState: 'idle' | 'saving' | 'saved';
  hasPendingToolSave: boolean;
  serviceOverrides: ServiceOverridesListResponse | null;
  liveServiceTokens: number;
  lifecycleBusy: 'start' | 'sleep' | 'restart' | null;
  reconnecting: boolean;
  togglingEnabled: boolean;
  savingIcon: boolean;
  deleting: boolean;
  cleaningOrphaned: boolean;
  onBack: () => void;
  onReconnect: () => void;
  onSleepOrWake: () => void;
  onToggleEnabled: (nextEnabled: boolean) => void;
  onSaveScope: (nextScope: ProjectScope) => Promise<boolean>;
  onSaveVisibility: (nextAgents: { only: string[] }) => Promise<void>;
  onSaveIcon: (nextIcon: string | undefined) => Promise<void>;
  onSaveNote?: (nextNote: string) => Promise<boolean>;
  onOpenFullEditor: () => void;
  onDelete: () => Promise<void>;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onBulkToggleTools: (enableAll: boolean) => void;
  onDisableTools: (toolNames: string[]) => void;
  onCleanOrphanedOverrides: () => Promise<void>;
  onRefreshDetail: () => Promise<void>;
}

/** Full-width 3-tab immersive MCP service detail workbench */
export function McpServerDetailView({
  detail,
  projects,
  activeTab,
  onTabChange,
  checkedTools,
  toolSyncState,
  hasPendingToolSave,
  serviceOverrides,
  liveServiceTokens,
  lifecycleBusy,
  reconnecting,
  togglingEnabled,
  savingIcon,
  deleting,
  cleaningOrphaned,
  onBack,
  onReconnect,
  onSleepOrWake,
  onToggleEnabled,
  onSaveScope,
  onSaveVisibility,
  onSaveIcon,
  onSaveNote,
  onOpenFullEditor,
  onDelete,
  onToggleTool,
  onBulkToggleTools,
  onDisableTools,
  onCleanOrphanedOverrides,
  onRefreshDetail,
}: McpServerDetailViewProps) {
  const { locale, t, plural } = useI18n();
  const text = useMcpV3Text(locale);
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const reduce = useReducedMotion() ?? false;

  const [toolSearch, setToolSearch] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [playgroundTool, setPlaygroundTool] = useState<UpstreamToolItem | null>(null);
  const [overrideTool, setOverrideTool] = useState<UpstreamToolItem | null>(null);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false);
  const [cleanOrphanedOpen, setCleanOrphanedOpen] = useState(false);

  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useDismiss(moreMenuOpen, () => setMoreMenuOpen(false), moreMenuRef, {
    ignore: (target) => Boolean(moreBtnRef.current?.contains(target)),
  });

  useEffect(() => {
    void detail.serviceId;
    setToolSearch('');
    setExpandedTools({});
    setPlaygroundTool(null);
    setOverrideTool(null);
    setNoteDialogOpen(false);
    setMoreMenuOpen(false);
    setDeleteConfirmOpen(false);
    setDisableConfirmOpen(false);
    setCleanOrphanedOpen(false);
  }, [detail.serviceId]);

  const isManaged = isManagedMcpService({
    transport: detail.definition.transport,
    managed: detail.lifecycle.managed,
    definition: detail.definition,
  });
  const health = resolveUpstreamHealth({
    enabled: detail.definition.enabled,
    status: detail.status,
    health: detail.health,
  });
  const isOffline = health === 'offline';
  const isDisabled = health === 'disabled';
  const isRunning =
    health === 'running' ||
    detail.instances.length > 0 ||
    detail.status === 'running' ||
    detail.status === 'starting';
  const statusMeta = getUpstreamStatusMeta(
    isDisabled ? 'disabled' : detail.status,
    detail.definition.transport,
    isManaged,
    locale,
  );
  const transportLabel = formatMcpTransportLabel(
    {
      transport: detail.definition.transport,
      managed: detail.lifecycle.managed,
      definition: detail.definition,
    },
    text,
  );
  const projectScope = resolveUpstreamProjectScope(detail);
  const serviceNote = resolveUpstreamNote(detail);
  const upstreamKey = `${detail.scope}/${detail.name}`;

  const totalToolsCount = detail.tools.length;
  const enabledToolsCount = detail.tools.filter((item) =>
    Boolean(checkedTools[item.originalName]),
  ).length;

  const boundProjectLabels =
    projectScope.mode === 'selected' && projectScope.projects.length > 0
      ? projectScope.projects.map((pid) => projects.find((p) => p.id === pid)?.name || pid)
      : [];
  const boundProjectsHint =
    boundProjectLabels.length > 0
      ? t(
          boundProjectLabels.length === 1
            ? 'upstreams.deleteConfirm.boundProjectsOne'
            : 'upstreams.deleteConfirm.boundProjectsOther',
          {
            count: boundProjectLabels.length,
            projects: boundProjectLabels.join(t('upstreams.visibility.listSeparator')),
          },
        )
      : null;
  const deleteConfirmDescription = boundProjectsHint ? (
    <span className="flex flex-col gap-1.5">
      <span className="font-medium text-foreground">{boundProjectsHint}</span>
      <span>{text.detail.deleteConfirmDesc}</span>
    </span>
  ) : (
    text.detail.deleteConfirmDesc
  );

  const detailTabOrder: readonly McpDetailTab[] = ['tools', 'runtime', 'config'];

  return (
    <div
      data-mcp-detail-view={detail.name}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-card"
    >
      {/* Pinned detail identity header + 36px frameless underline tab bar */}
      <header className="shrink-0 bg-white dark:bg-card">
        <div className="flex flex-col gap-2.5 px-5 pt-3.5 pb-2 md:px-6">
          {/* Top Bar: Back + identity + primary lifecycle controls + overflow menu */}
          <div
            data-testid="upstream-detail-header"
            className="flex flex-wrap items-center justify-between gap-2.5"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-mcp-detail-back="true"
                onClick={onBack}
                className="h-7 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
              >
                <ArrowLeft className="size-3.5" />
                <span>{text.actions.back}</span>
              </Button>

              <UpstreamIconButton
                icon={detail.definition.icon}
                size="sm"
                showEditBadge
                disabled={savingIcon}
                onClick={() => setIconPickerOpen(true)}
              />

              <h2 className="truncate font-mono text-[0.9375rem] font-semibold text-foreground">
                {detail.name}
              </h2>

              <span
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-[6px] border border-border bg-card-subtle px-2 py-0.5 text-[11.5px]',
                  isOffline
                    ? 'border-orange-500/35 bg-orange-500/10 font-medium text-[#c2410c] dark:text-orange-400'
                    : 'text-ink-2',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn('size-[6px] rounded-full', statusMeta.dotClass)}
                />
                <span>{statusMeta.label}</span>
              </span>

              <span className="shrink-0 rounded-[5px] bg-card-subtle px-1.5 py-0.5 text-[11.5px] font-medium text-ink-3">
                {transportLabel}
              </span>

              {onSaveNote ? (
                <button
                  type="button"
                  data-mcp-detail-note="true"
                  aria-label={
                    serviceNote ? t('upstreams.note.editAction') : t('upstreams.note.addAction')
                  }
                  title={serviceNote || t('upstreams.note.addAction')}
                  onClick={() => setNoteDialogOpen(true)}
                  className={cn(
                    'inline-flex h-5 max-w-[220px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] transition-colors zv-focus-ring',
                    serviceNote
                      ? 'bg-[#f4f5f7] font-medium text-[#475569] hover:bg-[#eaedf1] dark:bg-white/[0.06] dark:text-slate-300 dark:hover:bg-white/[0.1]'
                      : 'border border-dashed border-border text-ink-3 hover:border-border-strong hover:text-foreground',
                  )}
                >
                  {serviceNote ? (
                    <>
                      <NoteBlank
                        weight="regular"
                        aria-hidden="true"
                        className="size-3 shrink-0 text-ink-3"
                      />
                      <span className="truncate">{serviceNote}</span>
                      <PencilSimple aria-hidden="true" className="size-2.5 shrink-0 text-ink-3" />
                    </>
                  ) : (
                    <>
                      <Plus aria-hidden="true" className="size-2.5 shrink-0" />
                      <span>{t('upstreams.note.addBtn')}</span>
                    </>
                  )}
                </button>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {!isDisabled ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={reconnecting || Boolean(lifecycleBusy)}
                  data-mcp-detail-reconnect="true"
                  onClick={onReconnect}
                  className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
                >
                  {text.actions.reconnect}
                </Button>
              ) : null}

              {isManaged && !isDisabled ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={Boolean(lifecycleBusy)}
                  data-mcp-detail-sleep="true"
                  onClick={onSleepOrWake}
                  className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
                >
                  {isRunning ? text.actions.sleep : text.actions.wake}
                </Button>
              ) : null}

              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={togglingEnabled}
                data-mcp-detail-toggle-enable="true"
                onClick={() => {
                  if (!isDisabled && isRunning) {
                    setDisableConfirmOpen(true);
                    return;
                  }
                  onToggleEnabled(isDisabled);
                }}
                className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
              >
                {isDisabled ? text.actions.enable : text.actions.disable}
              </Button>

              <div className="relative">
                <Button
                  ref={moreBtnRef}
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-label={text.actions.moreActions}
                  aria-expanded={moreMenuOpen}
                  data-mcp-detail-more="true"
                  onClick={() => setMoreMenuOpen((prev) => !prev)}
                  className="size-7 rounded-[7px] px-0"
                >
                  <DotsThree weight="bold" className="size-4" />
                </Button>

                <AnimatePresence>
                  {moreMenuOpen ? (
                    <motion.div
                      key="mcp-detail-more-menu"
                      ref={moreMenuRef}
                      role="menu"
                      {...getPopoverMotionProps(reduce)}
                      className="origin-top-right absolute top-full right-0 z-40 mt-1.5 w-40 overflow-hidden rounded-[9px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-lg"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onOpenFullEditor();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12px] text-foreground hover:bg-surface-hover"
                      >
                        <PencilSimple className="size-3.5 text-ink-2" />
                        <span>{text.actions.editConfig}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-mcp-detail-delete-menu="true"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setDeleteConfirmOpen(true);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12px] text-destructive hover:bg-destructive/10"
                      >
                        <Trash className="size-3.5" />
                        <span>{text.actions.deleteService}</span>
                      </button>
                    </motion.div>
                  ) : null}
                </AnimatePresence>
              </div>
            </div>
          </div>

          {/* Compact sub-bar: inline editable Scope & Client Visibility + folded token metric */}
          <div
            data-testid="upstream-detail-header-row2"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-border bg-card-subtle/75 px-3 py-2 text-[13px]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-ink-3">{text.detail.scopeLabel}</span>
                <ProjectScopePopover
                  upstreamKey={upstreamKey}
                  projectScope={projectScope}
                  projects={projects}
                  onSave={onSaveScope}
                />
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-ink-3">{text.detail.clientVisibilityLabel}</span>
                <UpstreamVisibilityPopover
                  upstreamKey={upstreamKey}
                  agents={detail.definition.agents}
                  isDark={isDark}
                  onSave={onSaveVisibility}
                />
              </div>
            </div>

            <div
              title={formatTokensTooltip(liveServiceTokens)}
              className="font-mono text-[11.5px] font-medium tabular-nums text-ink-2"
            >
              {formatTokensK(liveServiceTokens)}
            </div>
          </div>
        </div>

        {/* 44px frameless underline tab bar */}
        <div
          data-mcp-detail-tabs="true"
          className="zv-header-bar flex h-[44px] shrink-0 items-stretch justify-between gap-3 px-5 md:px-6"
        >
          <div
            role="tablist"
            aria-label={detail.name}
            onKeyDown={(e) => {
              const idx = detailTabOrder.indexOf(activeTab);
              if (idx < 0) return;
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                onTabChange(detailTabOrder[(idx + 1) % detailTabOrder.length]);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                onTabChange(
                  detailTabOrder[(idx - 1 + detailTabOrder.length) % detailTabOrder.length],
                );
              } else if (e.key === 'Home') {
                e.preventDefault();
                onTabChange(detailTabOrder[0]);
              } else if (e.key === 'End') {
                e.preventDefault();
                onTabChange(detailTabOrder[detailTabOrder.length - 1]);
              }
            }}
            className="flex items-stretch gap-6"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'tools'}
              data-mcp-detail-tab="tools"
              onClick={() => onTabChange('tools')}
              className="zv-tab-btn zv-focus-ring"
            >
              <span>{text.detail.tabTools}</span>
              <span data-mcp-detail-tab-count="tools" className="zv-tab-count">
                {totalToolsCount === 0 ? '0' : `${enabledToolsCount}/${totalToolsCount}`}
              </span>
              {activeTab === 'tools' ? <SchemeCTabIndicator layoutId="zv-tab-mcp-detail" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'runtime'}
              data-mcp-detail-tab="runtime"
              onClick={() => onTabChange('runtime')}
              className="zv-tab-btn zv-focus-ring"
            >
              <span>{text.detail.tabRuntime}</span>
              {isOffline ? (
                <span
                  aria-hidden="true"
                  className="size-[6px] rounded-full bg-[#ea580c] dark:bg-orange-500"
                />
              ) : null}
              {activeTab === 'runtime' ? (
                <SchemeCTabIndicator layoutId="zv-tab-mcp-detail" />
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'config'}
              data-mcp-detail-tab="config"
              onClick={() => onTabChange('config')}
              className="zv-tab-btn zv-focus-ring"
            >
              <span>{text.detail.tabConfig}</span>
              {activeTab === 'config' ? <SchemeCTabIndicator layoutId="zv-tab-mcp-detail" /> : null}
            </button>
          </div>
        </div>
      </header>

      <div
        role="tabpanel"
        className={cn(
          'zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] px-5 py-4 md:px-6',
          playgroundTool && 'pb-80',
        )}
      >
        <div key={activeTab} className="zv-tab-enter mx-auto w-full">
          {activeTab === 'tools' ? (
            <UpstreamToolsPanel
              detail={detail}
              checkedTools={checkedTools}
              expandedTools={expandedTools}
              toolSearch={toolSearch}
              toolSyncState={toolSyncState}
              hasPendingToolSave={hasPendingToolSave}
              serviceOverrides={serviceOverrides}
              testingToolName={playgroundTool?.originalName ?? null}
              onToolSearchChange={setToolSearch}
              onToggleExpand={(toolName) =>
                setExpandedTools((prev) => ({ ...prev, [toolName]: !prev[toolName] }))
              }
              onOpenOverride={setOverrideTool}
              onOpenPlayground={setPlaygroundTool}
              onToggleTool={onToggleTool}
              onBulkToggleTools={onBulkToggleTools}
              onDisableTools={onDisableTools}
              onRequestCleanOrphaned={() => setCleanOrphanedOpen(true)}
              onTestConnection={onReconnect}
              onPinnedChanged={() => void onRefreshDetail()}
            />
          ) : activeTab === 'runtime' ? (
            <McpDetailRuntimeTab
              detail={detail}
              active={activeTab === 'runtime'}
              reconnecting={reconnecting}
              onReconnect={onReconnect}
              onRefreshDetail={onRefreshDetail}
            />
          ) : (
            <McpDetailConfigTab detail={detail} onOpenFullEditor={onOpenFullEditor} />
          )}
        </div>
      </div>

      {/* Single-tool playground */}
      <ToolPlaygroundCard
        open={playgroundTool !== null}
        onOpenChange={(open) => {
          if (!open) setPlaygroundTool(null);
        }}
        scope={detail.scope}
        upstreamName={detail.name}
        upstreamTitle={detail.definition.title}
        upstreamDisabled={isDisabled}
        tool={playgroundTool}
        isToolAllowed={playgroundTool ? Boolean(checkedTools[playgroundTool.originalName]) : true}
        onAfterRun={() => void onRefreshDetail()}
      />

      <IconPickerDialog
        open={iconPickerOpen}
        onOpenChange={setIconPickerOpen}
        serviceName={detail.name}
        value={detail.definition.icon}
        saving={savingIcon}
        onSave={async (nextIcon) => {
          await onSaveIcon(nextIcon);
          setIconPickerOpen(false);
        }}
      />

      {onSaveNote ? (
        <NoteEditDialog
          open={noteDialogOpen}
          targetKey={upstreamKey}
          title={t(
            serviceNote ? 'upstreams.note.dialogTitleEdit' : 'upstreams.note.dialogTitleAdd',
            { name: detail.name },
          )}
          description={t('upstreams.note.hint')}
          placeholder={t('upstreams.note.placeholder')}
          initialValue={serviceNote}
          clearLabel={t('upstreams.note.clearBtn')}
          onOpenChange={setNoteDialogOpen}
          onSave={onSaveNote}
        />
      ) : null}

      <ToolOverrideDialog
        open={overrideTool !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setOverrideTool(null);
        }}
        scope={detail.scope}
        upstreamName={detail.name}
        tool={overrideTool}
        onSaved={() => void onRefreshDetail()}
      />

      <ConfirmDialog
        open={cleanOrphanedOpen}
        onOpenChange={setCleanOrphanedOpen}
        title={t('upstreams.page.confirmCleanTitle')}
        description={plural(
          serviceOverrides?.orphanedCount ?? 0,
          {
            one: t('upstreams.page.confirmCleanDescOne'),
            other: t('upstreams.page.confirmCleanDescOther'),
          },
          {
            name: detail.name,
            count: serviceOverrides?.orphanedCount ?? 0,
          },
        )}
        confirmText={t('upstreams.page.confirmCleanBtn')}
        busyText={t('upstreams.page.cleaningBtn')}
        busy={cleaningOrphaned}
        onConfirm={async () => {
          await onCleanOrphanedOverrides();
          setCleanOrphanedOpen(false);
        }}
      />

      <ConfirmDialog
        open={disableConfirmOpen}
        onOpenChange={setDisableConfirmOpen}
        title={t('upstreams.page.confirmDisableTitle', {
          name: detail.definition.title || detail.name,
        })}
        description={t('upstreams.page.confirmDisableDesc')}
        confirmText={t('upstreams.page.confirmDisableBtn')}
        busyText={t('upstreams.page.disablingBtn')}
        busy={togglingEnabled}
        onConfirm={() => {
          setDisableConfirmOpen(false);
          onToggleEnabled(false);
        }}
      />

      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={fmtMcpText(text.detail.deleteConfirmTitle, { name: detail.name })}
        description={deleteConfirmDescription}
        confirmText={text.detail.deleteConfirmBtn}
        cancelText={text.actions.cancel}
        destructive
        busy={deleting}
        onConfirm={async () => {
          await onDelete();
          setDeleteConfirmOpen(false);
        }}
      />
    </div>
  );
}
