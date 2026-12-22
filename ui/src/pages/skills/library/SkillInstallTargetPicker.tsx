import { ArrowsClockwise, CheckCircle, Folders, WarningCircle } from '@phosphor-icons/react';
import { ClientAvatar } from '@/components/client-icon';
import { UniversalDirIcon } from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import type { ProjectSummary } from '@/lib/api';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import { doesClientReadGlobalUniversal } from '@/lib/skill-boundary';
import type { SkillClientDto, SkillInstallConflictDto, SkillInstallDto } from '@/lib/skills-api';
import type { DirectInstallTargetInput, PerTargetInstallResultDto } from '@/lib/skills-v030-api';
import { cn } from '@/lib/utils';
import { SHARED_TARGET_ID } from './skill-helpers';

export type InstallDestinationKind = 'shared' | 'client' | 'project';

export interface InstallDestinationOption {
  key: string;
  targetKind: InstallDestinationKind;
  targetId: string;
  targetClientId?: string | null;
  label: string;
  subtitle: string;
  iconId?: string | null;
  readsShared?: boolean;
  alreadyInstalled?: boolean;
}

export type InstallDestinationStatus =
  | 'pending'
  | 'installing'
  | 'succeeded'
  | 'conflict'
  | 'failed';

export interface InstallDestinationOutcome {
  key: string;
  label: string;
  status: InstallDestinationStatus;
  error?: string | null;
  conflict?: SkillInstallConflictDto | null;
  skillId?: string;
}

export type SkillInstallProjectTarget = Pick<ProjectSummary, 'id' | 'name' | 'root'> & {
  color?: string | null;
};

const INSTALL_ERROR_CODE_KEYS = {
  git_exclude_failed: 'skills.install.errorGitExcludeFailed',
  git_tracked_conflict: 'skills.install.errorGitTrackedConflict',
  target_not_found: 'skills.install.errorTargetNotFound',
  install_conflict: 'skills.install.errorConflict',
  validation_failed: 'skills.install.errorValidationFailed',
} as const;

/** Maps a picker option to a v0.3.0 direct-install target payload. */
export function toDirectInstallTarget(
  option: InstallDestinationOption,
  forceOverwrite = false,
): DirectInstallTargetInput {
  return {
    targetKind: option.targetKind,
    targetId: option.targetId,
    targetClientId:
      option.targetKind === 'project' ? option.targetClientId?.trim() || 'shared' : null,
    mode: null,
    forceOverwrite,
  };
}

/** Formats a per-target install failure into localized user-facing copy. */
export function formatInstallTargetError(
  result: PerTargetInstallResultDto,
  t: TranslateFn,
): string {
  const message = result.errorMessage?.trim();
  if (message) return message;
  const codeKey = result.errorCode
    ? INSTALL_ERROR_CODE_KEYS[result.errorCode as keyof typeof INSTALL_ERROR_CODE_KEYS]
    : undefined;
  return t(codeKey ?? 'skills.install.errorFailed');
}

export interface SkillInstallTargetPickerProps {
  /** Shared and client targets returned by `listSkillClients` or `listSkills`. */
  clients: readonly SkillClientDto[];
  /** Registered projects returned by `listProjects`. */
  projects: readonly SkillInstallProjectTarget[];
  /** Currently installed records for the skill, used to badge existing locations. */
  existingInstalls?: readonly SkillInstallDto[];
  /** Selected destination keys (`shared:shared`, `client:<id>`, `project:<id>`). */
  selectedKeys: ReadonlySet<string>;
  /** Toggles one destination key. */
  onToggleKey: (key: string) => void;
  /** Disables selection while commit or install runs. */
  disabled?: boolean;
  /** Optional per-target execution outcomes for inline status and single-target retry. */
  outcomes?: ReadonlyMap<string, InstallDestinationOutcome>;
  /** Retries a single failed destination without repeating library import. */
  onRetryTarget?: (option: InstallDestinationOption) => void;
  /** Opens overwrite confirmation for a single conflicting destination. */
  onResolveConflict?: (
    option: InstallDestinationOption,
    conflict: SkillInstallConflictDto,
    skillId?: string,
  ) => void;
  /** Optional compact container height for embedding inside Add Skill preview. */
  compact?: boolean;
  /** Optional client ID to visually de-emphasize as the originating source. */
  sourceClientId?: string | null;
}

/** Builds a stable composite key for a shared, client, or project install destination. */
export function buildInstallDestinationKey(kind: InstallDestinationKind, targetId: string): string {
  return `${kind}:${targetId}`;
}

/** Builds grouped shared, client, and project destination options from API DTOs. */
export function buildInstallDestinationOptions(
  clients: readonly SkillClientDto[],
  projects: readonly SkillInstallProjectTarget[],
  existingInstalls: readonly SkillInstallDto[] = [],
  sharedLabel = 'Shared Directory',
): {
  shared: InstallDestinationOption[];
  clientOptions: InstallDestinationOption[];
  projectOptions: InstallDestinationOption[];
  all: InstallDestinationOption[];
} {
  const installedKeys = new Set<string>();
  for (const inst of existingInstalls) {
    if (inst.targetKind === 'shared' || inst.targetId === SHARED_TARGET_ID) {
      installedKeys.add(buildInstallDestinationKey('shared', SHARED_TARGET_ID));
    } else if (inst.targetKind === 'client') {
      installedKeys.add(buildInstallDestinationKey('client', inst.targetId));
    } else if (inst.targetKind === 'project') {
      installedKeys.add(buildInstallDestinationKey('project', inst.targetId));
    }
  }

  const shared: InstallDestinationOption[] = [];
  const clientOptions: InstallDestinationOption[] = [];
  for (const target of clients) {
    if (target.targetKind === 'shared' || target.id === SHARED_TARGET_ID) {
      const key = buildInstallDestinationKey('shared', SHARED_TARGET_ID);
      shared.push({
        key,
        targetKind: 'shared',
        targetId: SHARED_TARGET_ID,
        label: sharedLabel,
        subtitle: target.globalDir,
        alreadyInstalled: installedKeys.has(key),
      });
    } else {
      const key = buildInstallDestinationKey('client', target.id);
      clientOptions.push({
        key,
        targetKind: 'client',
        targetId: target.id,
        targetClientId: target.id,
        label: target.displayName || target.id,
        subtitle: target.globalDir,
        iconId: target.iconId || target.id,
        readsShared: doesClientReadGlobalUniversal(target),
        alreadyInstalled: installedKeys.has(key),
      });
    }
  }

  const projectOptions: InstallDestinationOption[] = projects.map((proj) => {
    const key = buildInstallDestinationKey('project', proj.id);
    return {
      key,
      targetKind: 'project',
      targetId: proj.id,
      targetClientId: SHARED_TARGET_ID,
      label: proj.name || proj.id,
      subtitle: proj.root,
      alreadyInstalled: installedKeys.has(key),
    };
  });

  return {
    shared,
    clientOptions,
    projectOptions,
    all: [...shared, ...clientOptions, ...projectOptions],
  };
}

/** Multi-select destination picker covering shared directory, clients, and projects with per-target retry. */
export function SkillInstallTargetPicker({
  clients,
  projects,
  existingInstalls = [],
  selectedKeys,
  onToggleKey,
  disabled = false,
  outcomes,
  onRetryTarget,
  onResolveConflict,
  compact = false,
  sourceClientId = null,
}: SkillInstallTargetPickerProps) {
  const { t } = useI18n();
  const { shared, clientOptions, projectOptions, all } = buildInstallDestinationOptions(
    clients,
    projects,
    existingInstalls,
    t('skills.common.sharedDir'),
  );

  if (all.length === 0) {
    return (
      <div
        data-install-target-picker="empty"
        className="rounded-[8px] border border-border bg-card-subtle/60 px-3 py-4 text-center text-[0.75rem] text-ink-3"
      >
        {t('skills.install.noTargets')}
      </div>
    );
  }

  const renderLeadingIcon = (opt: InstallDestinationOption) => {
    if (opt.targetKind === 'shared') {
      return <UniversalDirIcon size={16} className="shrink-0 text-foreground" />;
    }
    if (opt.targetKind === 'project') {
      return (
        <span className="grid size-[18px] shrink-0 place-items-center rounded-[5px] border border-border bg-card text-ink-2">
          <Folders className="size-3" />
        </span>
      );
    }
    return <ClientAvatar name={opt.label} clientKind={opt.iconId || opt.targetId} size="xs" />;
  };

  const renderOutcomeBadge = (opt: InstallDestinationOption) => {
    const outcome = outcomes?.get(opt.key);
    if (!outcome) return null;
    if (outcome.status === 'succeeded') {
      return (
        <span
          data-install-outcome-status="succeeded"
          className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-emerald-500/12 px-1.5 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle className="size-3" />
          <span>{t('skills.install.statusSucceeded')}</span>
        </span>
      );
    }
    if (outcome.status === 'installing') {
      return (
        <Badge variant="secondary" className="h-5 shrink-0 rounded-[5px] px-1.5 text-[0.6875rem]">
          {t('skills.install.statusInstalling')}
        </Badge>
      );
    }
    if (outcome.status === 'conflict' && outcome.conflict) {
      return (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={disabled}
          data-install-target-conflict={opt.key}
          onClick={(e) => {
            e.stopPropagation();
            if (outcome.conflict) onResolveConflict?.(opt, outcome.conflict, outcome.skillId);
          }}
          className="h-6 shrink-0 border-amber-500/40 text-amber-700 dark:text-amber-300"
        >
          <WarningCircle className="size-3" />
          <span>{t('skills.install.resolveConflictBtn')}</span>
        </Button>
      );
    }
    if (outcome.status === 'failed') {
      return (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={disabled}
          data-install-target-retry={opt.key}
          onClick={(e) => {
            e.stopPropagation();
            onRetryTarget?.(opt);
          }}
          className="h-6 shrink-0 border-destructive/40 text-destructive"
        >
          <ArrowsClockwise className="size-3" />
          <span>{t('skills.install.retryTargetBtn')}</span>
        </Button>
      );
    }
    return null;
  };

  const renderGroup = (
    title: string,
    items: readonly InstallDestinationOption[],
    groupId: string,
  ) => {
    if (items.length === 0) return null;
    return (
      <div key={groupId} data-install-target-group={groupId} className="space-y-1">
        <div className="px-1 text-[0.6875rem] font-medium text-ink-3">{title}</div>
        <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border bg-card">
          {items.map((opt) => {
            const isInstalled = Boolean(opt.alreadyInstalled);
            const checked = isInstalled || selectedKeys.has(opt.key);
            const outcome = outcomes?.get(opt.key);
            const isSourceClient =
              opt.targetKind === 'client' && sourceClientId && opt.targetId === sourceClientId;
            const lockedRow = disabled || isInstalled || outcome?.status === 'succeeded';
            return (
              <div
                key={opt.key}
                data-install-target-option={opt.key}
                data-install-target-installed={isInstalled ? 'true' : undefined}
                aria-disabled={lockedRow || undefined}
                onClick={() => {
                  if (!lockedRow) onToggleKey(opt.key);
                }}
                className={cn(
                  'flex items-start justify-between gap-2.5 px-2.5 py-2 transition-colors',
                  isInstalled
                    ? 'cursor-not-allowed opacity-60'
                    : lockedRow
                      ? 'cursor-default opacity-80'
                      : 'cursor-pointer hover:bg-surface-hover',
                  isSourceClient && 'bg-card-subtle/40',
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <Checkbox
                    aria-label={opt.label}
                    checked={checked}
                    disabled={lockedRow}
                    data-install-target-check={opt.key}
                    className="mt-0.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                    onCheckedChange={() => {
                      if (!lockedRow) onToggleKey(opt.key);
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {renderLeadingIcon(opt)}
                      <span className="truncate text-[0.8125rem] font-medium text-foreground">
                        {opt.label}
                      </span>
                      {opt.alreadyInstalled ? (
                        <Badge
                          variant="secondary"
                          className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]"
                        >
                          {t('skills.install.alreadyInstalledBadge')}
                        </Badge>
                      ) : null}
                      {opt.readsShared ? (
                        <Badge
                          variant="outline"
                          className="h-4.5 rounded-[5px] px-1.5 text-[0.65625rem] text-ink-3"
                        >
                          {t('skills.install.readsSharedBadge')}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-ink-3">
                      {opt.subtitle}
                    </div>
                    {outcome?.status === 'failed' && outcome.error ? (
                      <div
                        role="alert"
                        data-install-target-error={opt.key}
                        className="mt-1 break-words text-[0.71875rem] text-destructive"
                      >
                        {outcome.error}
                      </div>
                    ) : null}
                  </div>
                </div>
                {renderOutcomeBadge(opt)}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div
      data-install-target-picker="true"
      className={cn('space-y-2.5 overflow-y-auto pr-0.5', compact ? 'max-h-48' : 'max-h-72')}
    >
      {renderGroup(t('skills.install.sectionShared'), shared, 'shared')}
      {renderGroup(t('skills.install.sectionClients'), clientOptions, 'clients')}
      {renderGroup(t('skills.install.sectionProjects'), projectOptions, 'projects')}
    </div>
  );
}
