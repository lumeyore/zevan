import { Lightning, PencilSimple } from '@phosphor-icons/react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { ProjectScopePopover } from '@/components/project-scope-popover';
import { Button } from '@/components/ui/button';
import { UpstreamIconButton } from '@/components/upstream-icon';
import { UpstreamStatusBadge } from '@/components/upstream-status-badge';
import { UpstreamVisibilityPopover } from '@/components/upstream-visibility-editor';
import type { ProjectScope, ProjectSummary, UpstreamDetail } from '@/lib/api';
import { useCacheProtectionState } from '@/lib/cache-protection';
import { formatTokensK, formatTokensTooltip, SERVICE_TOKEN_WARN_THRESHOLD } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveUpstreamProjectScope } from '@/lib/upstream-groups';
import { cn } from '@/lib/utils';

export interface UpstreamDetailHeaderProps {
  detail: UpstreamDetail;
  projectItems: ReadonlyArray<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  isDark: boolean;
  liveServiceTokens: number;
  savingIcon: boolean;
  testBtnState: ButtonState;
  togglingEnabled: boolean;
  onOpenIconPicker: () => void;
  onSaveProjectScope: (nextScope: ProjectScope) => Promise<boolean>;
  onSaveVisibility: (nextAgents: { only: string[] }) => Promise<void>;
  onTest: () => void;
  onEdit: () => void;
  onToggleEnabled: (checked: boolean) => void;
}

/** Render fixed 2-tier detail header for an MCP service so actions never wrap onto a second line */
export function UpstreamDetailHeader({
  detail,
  projectItems,
  isDark,
  liveServiceTokens,
  savingIcon,
  testBtnState,
  togglingEnabled,
  onOpenIconPicker,
  onSaveProjectScope,
  onSaveVisibility,
  onTest,
  onEdit,
  onToggleEnabled,
}: UpstreamDetailHeaderProps) {
  const { t } = useI18n();
  const { onDemandToolDiscovery } = useCacheProtectionState();
  const upstreamKey = `${detail.scope}/${detail.name}`;
  const baseTokenTip = formatTokensTooltip(
    liveServiceTokens,
    t('upstreams.page.contextTooltipPrefix'),
  );
  const tokenTooltipContent = onDemandToolDiscovery ? (
    <span className="block space-y-1">
      <span className="block">{baseTokenTip}</span>
      <span className="block text-ink-3">{t('contextTokens.onDemandHint')}</span>
    </span>
  ) : (
    baseTokenTip
  );

  return (
    <div data-testid="upstream-detail-header" className="min-w-0 space-y-2.5">
      {/* Row 1: service identity and primary actions on a single unbroken line */}
      <div
        data-testid="upstream-detail-header-row1"
        className="flex items-center justify-between gap-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <UpstreamIconButton
            icon={detail.definition.icon}
            size="lg"
            disabled={savingIcon}
            ariaLabel={t('upstreams.page.changeIconAria', {
              name: detail.name,
            })}
            onClick={onOpenIconPicker}
          />
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[0.9375rem] font-semibold text-foreground">
              {detail.definition.title || detail.name}
            </h2>
            <UpstreamStatusBadge
              status={detail.status}
              transport={detail.definition.transport}
              managed={Boolean(detail.definition.managed?.enabled)}
              failure={detail.failure}
              side="bottom"
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <StatefulButton
            variant="outline"
            size="sm"
            state={testBtnState}
            loadingText={t('upstreams.page.testingBtn')}
            successText={t('upstreams.page.connectedBtn')}
            errorText={t('upstreams.page.failedBtn')}
            icon={<Lightning weight="regular" className="size-3.5" />}
            onClick={onTest}
          >
            {t('upstreams.tools.testConnection')}
          </StatefulButton>
          <Button variant="outline" size="sm" onClick={onEdit}>
            <PencilSimple className="size-3.5" />
            {t('upstreams.page.editConfig')}
          </Button>
          <DesktopSwitch
            checked={detail.definition.enabled !== false}
            disabled={togglingEnabled}
            onCheckedChange={onToggleEnabled}
            ariaLabel={t('upstreams.page.toggleEnabledAria')}
          />
        </div>
      </div>

      {/* Row 2: metadata badges aligned cleanly below title without competing horizontally */}
      <div
        data-testid="upstream-detail-header-row2"
        className="flex flex-wrap items-center gap-1.5"
      >
        <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 font-mono text-[0.6875rem] font-medium text-ink-2">
          {detail.definition.transport.toUpperCase()}
        </span>
        <ProjectScopePopover
          upstreamKey={upstreamKey}
          projectScope={resolveUpstreamProjectScope(detail)}
          projects={projectItems}
          onSave={onSaveProjectScope}
        />
        <UpstreamVisibilityPopover
          upstreamKey={upstreamKey}
          agents={detail.definition.agents}
          isDark={isDark}
          onSave={onSaveVisibility}
        />
        <span className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-border bg-card px-2 font-mono text-[0.6875rem] font-medium tabular-nums text-ink-2">
          <span
            className={cn(
              detail.definition.enabled !== false &&
                liveServiceTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
                'text-amber-700 dark:text-amber-300',
            )}
          >
            {formatTokensK(liveServiceTokens)}
          </span>
          <InfoTooltip
            ariaLabel={t('upstreams.page.contextTooltipAria')}
            side="bottom"
            content={tokenTooltipContent}
          />
        </span>
      </div>

      {detail.definition.description?.trim() && (
        <p className="text-[0.75rem] leading-relaxed text-ink-2 break-words [overflow-wrap:anywhere]">
          {detail.definition.description.trim()}
        </p>
      )}
    </div>
  );
}
