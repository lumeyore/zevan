import { ArrowRight, GitBranch, PuzzlePiece, Sparkle } from '@phosphor-icons/react';
import { OverviewSectionCard } from '@/components/overview-clients-card';
import { Button } from '@/components/ui/button';
import type { NavTab } from '@/components/zevan-glyph';
import type { UpstreamSummary } from '@/lib/api';
import { formatTokensK } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import type { OverviewIdleServer, OverviewSkillSummary } from '@/lib/overview-stats-api';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';

export interface OverviewActionablePromptsProps {
  skillSummary: OverviewSkillSummary | null;
  idleServers: readonly OverviewIdleServer[];
  upstreams?: readonly UpstreamSummary[];
  onNavigateTab: (tab: NavTab) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

/** Conditional optimization hints for unimported local skills, Git updates, and 30d idle servers */
export function OverviewActionablePrompts({
  skillSummary,
  idleServers,
  upstreams = [],
  onNavigateTab,
  onOpenUpstream,
}: OverviewActionablePromptsProps) {
  const resolveScope = (serverId: string) =>
    upstreams.find((u) => u.name === serverId)?.scope || 'global';
  const { locale } = useI18n();
  const { t3 } = useOverviewV3Text(locale);

  const unimportedCount = skillSummary?.unimportedCount ?? 0;
  const updatableCount = skillSummary?.updatableCount ?? 0;
  const idleWithTokens = idleServers.filter((srv) => srv.estimatedTokens > 0);
  const idleTotalTokens = idleWithTokens.reduce((sum, srv) => sum + srv.estimatedTokens, 0);

  const itemCount =
    (unimportedCount > 0 ? 1 : 0) +
    (updatableCount > 0 ? 1 : 0) +
    (idleWithTokens.length > 0 ? 1 : 0);

  if (itemCount === 0) return null;

  return (
    <div data-overview-actionable-prompts="" className="flex h-full flex-col">
      <OverviewSectionCard title={t3('promptsTitle')} count={itemCount} className="h-full flex-1">
        <div className="divide-y divide-border">
          {unimportedCount > 0 && (
            <div
              data-prompt-item="unimported-skills"
              className="flex items-center justify-between gap-3 px-[15px] py-2.5"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <PuzzlePiece className="mt-0.5 size-4 shrink-0 text-[var(--zv-icon-tile-fg)]" />
                <div className="min-w-0">
                  <div className="text-[0.78125rem] font-medium text-foreground">
                    {t3('promptUnimportedTitle', { count: unimportedCount })}
                  </div>
                  <p className="mt-0.5 text-[0.71875rem] text-ink-3">
                    {t3('promptUnimportedDesc')}
                  </p>
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                className="shrink-0"
                onClick={() => onNavigateTab('skills')}
              >
                {t3('promptActionOpenSkills')}
                <ArrowRight className="size-3" />
              </Button>
            </div>
          )}

          {updatableCount > 0 && (
            <div
              data-prompt-item="updatable-skills"
              className="flex items-center justify-between gap-3 px-[15px] py-2.5"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <GitBranch className="mt-0.5 size-4 shrink-0 text-[var(--zv-icon-tile-fg)]" />
                <div className="min-w-0">
                  <div className="text-[0.78125rem] font-medium text-foreground">
                    {t3('promptUpdatableTitle', { count: updatableCount })}
                  </div>
                  <p className="mt-0.5 text-[0.71875rem] text-ink-3">{t3('promptUpdatableDesc')}</p>
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                className="shrink-0"
                onClick={() => onNavigateTab('skills')}
              >
                {t3('promptActionOpenSkills')}
                <ArrowRight className="size-3" />
              </Button>
            </div>
          )}

          {idleWithTokens.length > 0 && (
            <div
              data-prompt-item="idle-servers"
              className="flex flex-col gap-2 px-[15px] py-2.5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <Sparkle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0">
                  <div className="text-[0.78125rem] font-medium text-foreground">
                    {t3('promptIdleTitle', { count: idleWithTokens.length })}
                  </div>
                  <p className="mt-0.5 text-[0.71875rem] text-ink-3">
                    {t3('promptIdleDesc', { tokens: formatTokensK(idleTotalTokens) })}
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {idleWithTokens.slice(0, 5).map((srv) => (
                      <button
                        key={srv.id}
                        type="button"
                        onClick={() => onOpenUpstream(resolveScope(srv.id), srv.id)}
                        className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.6875rem] tabular-nums text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                      >
                        <span>{srv.id}</span>
                        <span className="text-ink-3">{formatTokensK(srv.estimatedTokens)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                className="shrink-0 self-start sm:self-center"
                onClick={() =>
                  onOpenUpstream(resolveScope(idleWithTokens[0].id), idleWithTokens[0].id)
                }
              >
                {t3('promptActionInspect')}
                <ArrowRight className="size-3" />
              </Button>
            </div>
          )}
        </div>
      </OverviewSectionCard>
    </div>
  );
}
