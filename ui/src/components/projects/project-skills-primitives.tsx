import {
  ArrowSquareIn,
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  CheckCircle,
  DownloadSimple,
  Eye,
  FolderOpen,
  GitBranch,
  PuzzlePiece,
  Trash,
  WarningCircle,
  Wrench,
} from '@phosphor-icons/react';
import type React from 'react';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tooltip } from '@/components/motion/tooltip';
import { SkillIcon, type SkillRowActionItem } from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';
import styles from './project-skills.module.css';
import {
  type ProjectGitExcludePresentation,
  type ProjectGitExcludeReportCompat,
  type ProjectSkillClassification,
  type ProjectSkillCountState,
  type ProjectSkillEntryInput,
  type ProjectSkillManagementState,
  type ProjectSkillOrigin,
  resolveVisibleProjectSkillBadges,
} from './project-skills-model';

const BADGE_BASE_CLS = 'rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] font-normal whitespace-nowrap';
const ICON_SM_CLS = 'size-3.5 shrink-0';

const ORIGIN_COPY_KEYS: Record<Exclude<ProjectSkillOrigin, 'unknown'>, MessageKey> = {
  repo_native: 'skills.project.originRepoNative',
  library_installed: 'skills.project.originLibraryInstalled',
  local_added: 'skills.project.originLocalAdded',
};

const MANAGEMENT_COPY_KEYS: Record<ProjectSkillManagementState, MessageKey> = {
  managed: 'skills.project.statusManaged',
  in_library_copy: 'skills.project.statusInLibrary',
  different_in_library: 'skills.project.statusDiffersFromLibrary',
  unmanaged: 'skills.project.statusUnmanaged',
};

export interface ProjectCardSkillsEntryProps {
  projectId: string;
  projectName: string;
  countState: ProjectSkillCountState;
  onOpenProjectSkills: (projectId: string) => void;
  className?: string;
}

/** Render clickable project card skills counter */
export function ProjectCardSkillsEntry({
  projectId,
  projectName,
  countState,
  onOpenProjectSkills,
  className,
}: ProjectCardSkillsEntryProps) {
  const { t, plural } = useI18n();
  const isLoading = countState.phase === 'loading';

  const label = isLoading
    ? t('projects.list.skillsLoading')
    : countState.phase === 'ready' && countState.count !== null
      ? plural(countState.count, {
          one: t('projects.list.skillsCountOne'),
          other: t('projects.list.skillsCountOther'),
        })
      : t('projects.list.skillsEntryFallback');

  const handleActivate = (event: React.MouseEvent | React.KeyboardEvent) => {
    event.stopPropagation();
    if ('key' in event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
    }
    onOpenProjectSkills(projectId);
  };

  const hasSkills = countState.phase === 'ready' && (countState.count ?? 0) > 0;

  return (
    <button
      type="button"
      data-testid={`project-card-skills-entry-${projectId}`}
      data-skills-phase={countState.phase}
      data-skills-populated={hasSkills ? 'true' : 'false'}
      aria-busy={isLoading || undefined}
      aria-label={t('projects.list.skillsEntryAria', { project: projectName })}
      onClick={handleActivate}
      onKeyDown={handleActivate}
      className={cn(
        styles.cardSkillsEntry,
        hasSkills ? styles.cardSkillsEntryActive : styles.cardSkillsEntryEmpty,
        'zv-focus-ring tabular-nums',
        isLoading && 'opacity-75',
        className,
      )}
    >
      <PuzzlePiece
        className={cn('size-3 shrink-0', hasSkills ? 'text-status-ink' : 'text-ink-3')}
        aria-hidden="true"
      />
      <span>{label}</span>
    </button>
  );
}

export interface ProjectSkillOriginBadgesProps {
  classification: ProjectSkillClassification;
  installMode?: string | null;
  variantNote?: string | null;
  hideManagementWhenUnambiguous?: boolean;
  gitExcludeReport?: ProjectGitExcludeReportCompat | null;
  isOwnedManaged?: boolean;
}

/** Resolves project skill status dot styling and tooltip key (`null` for idle unmanaged local skills). */
export function resolveProjectSkillCardDot(classification: ProjectSkillClassification): {
  labelKey: MessageKey;
  dotClassName: string;
  status: string;
} | null {
  if (classification.healthAlert === 'broken') {
    return {
      labelKey: 'skills.project.statusBroken',
      dotClassName: 'bg-destructive',
      status: 'broken',
    };
  }
  if (classification.healthAlert === 'stale') {
    return {
      labelKey: 'skills.project.statusStale',
      dotClassName: 'bg-amber-500',
      status: 'stale',
    };
  }
  if (classification.management === 'different_in_library') {
    return {
      labelKey: 'skills.project.statusDiffersFromLibrary',
      dotClassName: 'bg-amber-500',
      status: 'stale',
    };
  }
  if (classification.management === 'managed' || classification.management === 'in_library_copy') {
    return {
      labelKey:
        classification.management === 'managed'
          ? 'skills.project.statusManaged'
          : 'skills.project.statusInLibrary',
      dotClassName: 'bg-[#19c5b1]',
      status: 'active',
    };
  }
  return null;
}

/** Shared skill artwork, keeping project-specific health colors. */
export function ProjectSkillLeadingMark({
  sourceUrl,
  logoId,
  name,
  description,
  inRepoGroup = false,
  card,
  classification,
}: {
  sourceUrl?: string | null;
  logoId?: string | null;
  name?: string | null;
  description?: string | null;
  inRepoGroup?: boolean;
  card?: boolean;
  classification: ProjectSkillClassification;
}) {
  const { t } = useI18n();
  const cardDot = resolveProjectSkillCardDot(classification);
  const dotClass = card ? undefined : (cardDot?.dotClassName ?? 'bg-zinc-400/80 dark:bg-zinc-500');

  return (
    <SkillIcon
      project
      variant={card ? 'card' : 'bare'}
      sourceUrl={sourceUrl}
      logoId={logoId}
      name={name}
      description={description}
      inRepoGroup={inRepoGroup}
      disabled={classification.healthAlert === 'broken'}
      statusDot={
        card && cardDot
          ? {
              label: t(cardDot.labelKey),
              dotClassName: cardDot.dotClassName,
              status: cardDot.status,
            }
          : undefined
      }
      dotClassName={dotClass}
    />
  );
}

/** Render separated origin, anomaly management, and health alert badges */
export function ProjectSkillOriginBadges({
  classification,
  installMode,
  variantNote,
  hideManagementWhenUnambiguous = true,
  gitExcludeReport,
  isOwnedManaged = false,
}: ProjectSkillOriginBadgesProps) {
  const { t } = useI18n();
  const visibility = resolveVisibleProjectSkillBadges(classification, {
    hideManagementWhenUnambiguous,
    installMode,
    isOwnedManaged,
    gitExcludeReport,
  });

  const hasAnyBadge =
    visibility.showOriginBadge ||
    visibility.showManagementBadge ||
    visibility.healthAlert !== null ||
    visibility.showGitExcludeAlert ||
    visibility.showIndependentCopyBadge ||
    Boolean(variantNote);

  if (!hasAnyBadge) {
    return null;
  }

  const originKey =
    visibility.showOriginBadge && classification.origin !== 'unknown'
      ? ORIGIN_COPY_KEYS[classification.origin]
      : null;

  return (
    <span className={styles.skillRowMetaStrip}>
      {originKey && (
        <Badge
          variant="outline"
          data-origin={classification.origin}
          className={cn(BADGE_BASE_CLS, 'border-border bg-card-subtle/70 text-ink-3')}
        >
          {t(originKey)}
        </Badge>
      )}

      {visibility.showManagementBadge && (
        <Badge
          variant={visibility.isAnomalyManagement ? 'warning' : 'outline'}
          data-management={classification.management}
          className={cn(
            BADGE_BASE_CLS,
            visibility.isAnomalyManagement
              ? 'font-medium'
              : 'border-border/80 bg-transparent text-ink-3',
          )}
        >
          {t(MANAGEMENT_COPY_KEYS[classification.management])}
        </Badge>
      )}

      {visibility.healthAlert === 'stale' && (
        <Badge variant="warning" data-health="stale" className={cn(BADGE_BASE_CLS, 'font-medium')}>
          {t('skills.project.statusStale')}
        </Badge>
      )}

      {visibility.healthAlert === 'broken' && (
        <Badge variant="danger" data-health="broken" className={cn(BADGE_BASE_CLS, 'font-medium')}>
          {t('skills.project.statusBroken')}
        </Badge>
      )}

      {visibility.showGitExcludeAlert && (
        <Tooltip
          content={visibility.gitExcludeFailureReason ?? t('skills.project.gitExcludeFailedDetail')}
          side="top"
        >
          <Badge
            variant="danger"
            data-git-exclude-alert="failed"
            className={cn(BADGE_BASE_CLS, 'cursor-help font-medium')}
          >
            {t('skills.project.gitExcludeFailedNotice')}
          </Badge>
        </Tooltip>
      )}

      {visibility.showIndependentCopyBadge && (
        <Badge variant="outline" className={cn(BADGE_BASE_CLS, 'border-border text-ink-3')}>
          {t('skills.common.independentCopy')}
        </Badge>
      )}

      {variantNote && (
        <Badge variant="outline" className={cn(BADGE_BASE_CLS, 'border-border text-ink-2')}>
          {variantNote}
        </Badge>
      )}
    </span>
  );
}

export interface ProjectGitExcludeNoticeProps {
  presentation: ProjectGitExcludePresentation;
  className?: string;
}

/** Render contextual Git exclusion status and tooltip details */
export function ProjectGitExcludeNotice({ presentation, className }: ProjectGitExcludeNoticeProps) {
  const { t } = useI18n();

  if (presentation.status === 'not_git_repo' || presentation.status === 'exclude_disabled') {
    return null;
  }

  if (presentation.status === 'excluded_active' && presentation.showLocalOnlyBanner) {
    return (
      <div
        role="status"
        data-git-exclude-status="excluded_active"
        className={cn(
          'flex items-center gap-1.5 rounded-[7px] border border-border bg-card-subtle/80 px-2.5 py-1.5 text-[0.75rem] text-ink-2',
          className,
        )}
      >
        <CheckCircle
          className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">{t('skills.project.gitLocalOnlyNotice')}</span>
        <InfoTooltip
          content={
            <span className="block space-y-1">
              <span className="block">{t('skills.project.gitLocalOnlyTooltip')}</span>
            </span>
          }
          ariaLabel={t('skills.project.gitLocalOnlyTooltipAria')}
        />
      </div>
    );
  }

  if (presentation.status === 'git_tracked') {
    return (
      <div
        role="alert"
        data-git-exclude-status="git_tracked"
        className={cn(
          'flex items-start gap-2 rounded-[7px] border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[0.75rem] text-foreground',
          className,
        )}
      >
        <GitBranch
          className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-0.5">
          <div className="font-medium">{t('skills.project.gitTrackedNotice')}</div>
          <p className="text-[0.71875rem] text-ink-2">{t('skills.project.gitTrackedDetail')}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-git-exclude-status="exclude_failed"
      className={cn(
        'flex items-start gap-2 rounded-[7px] border border-destructive/35 bg-destructive/8 px-2.5 py-2 text-[0.75rem] text-destructive',
        className,
      )}
    >
      <WarningCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">
        <div className="font-medium">
          {presentation.reason
            ? t('skills.project.gitExcludeFailedWithReason', {
                reason: presentation.reason,
              })
            : t('skills.project.gitExcludeFailedNotice')}
        </div>
        <p className="text-[0.71875rem] text-foreground/85">
          {t('skills.project.gitExcludeFailedDetail')}
        </p>
      </div>
    </div>
  );
}

export interface AccessibleLineSummaryProps {
  text: string;
  fallbackText: string;
  onActivate?: () => void;
  className?: string;
}

/** Render single-line summary with hover and keyboard focus tooltip */
export function AccessibleLineSummary({
  text,
  fallbackText,
  onActivate,
  className,
}: AccessibleLineSummaryProps) {
  const { t } = useI18n();
  const cleanText = text.trim();

  if (!cleanText) {
    return (
      <p className={cn('truncate font-sans text-[12px] text-ink-3', className)}>{fallbackText}</p>
    );
  }

  return (
    <Tooltip content={cleanText} side="bottom" align="start">
      <button
        type="button"
        title={cleanText}
        aria-label={t('skills.project.summaryFullTextAria', { text: cleanText })}
        onClick={onActivate}
        className={cn(
          styles.skillRowSummaryButton,
          'zv-focus-ring font-sans rounded-[4px]',
          className,
        )}
      >
        {cleanText}
      </button>
    </Tooltip>
  );
}

export type DirectionalActionIntent = 'import_to_library' | 'install_to_project';

export interface DirectionalActionButtonProps {
  intent: DirectionalActionIntent;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  variant?: 'default' | 'outline';
  className?: string;
}

/** Render action button with directional icon and destination label */
export function DirectionalActionButton({
  intent,
  label,
  onClick,
  disabled = false,
  variant = 'outline',
  className,
}: DirectionalActionButtonProps) {
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={disabled}
      onClick={onClick}
      data-action-intent={intent}
      className={cn(
        'h-7 shrink-0 whitespace-nowrap rounded-[7px] px-2.5 text-[0.75rem]',
        className,
      )}
    >
      {intent === 'import_to_library' ? (
        <DownloadSimple className={ICON_SM_CLS} aria-hidden="true" />
      ) : (
        <ArrowSquareIn className={ICON_SM_CLS} aria-hidden="true" />
      )}
      <span>{label}</span>
    </Button>
  );
}

/** Restore focus to trigger element when dialog closes */
export function useReturnFocusOnClose(
  open: boolean,
  explicitTriggerRef?: RefObject<HTMLElement | null>,
) {
  const capturedTriggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      capturedTriggerRef.current =
        explicitTriggerRef?.current ??
        (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
    } else if (!open && wasOpenRef.current) {
      const target = explicitTriggerRef?.current ?? capturedTriggerRef.current;
      capturedTriggerRef.current = null;
      if (target && typeof target.focus === 'function') {
        const restore = () => {
          if (typeof target.isConnected === 'boolean' && !target.isConnected) return;
          target.focus();
        };
        if (typeof queueMicrotask === 'function') {
          queueMicrotask(restore);
        } else {
          restore();
        }
      }
    }
    wasOpenRef.current = open;
  }, [explicitTriggerRef, open]);
}

export interface StableDialogTabItem<T extends string = string> {
  id: T;
  label: string;
  icon?: ReactNode;
}

export interface StableActionDialogShellProps<T extends string = string> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  tabs?: readonly StableDialogTabItem<T>[];
  activeTab?: T;
  onTabChange?: (tab: T) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  contentClassName?: string;
  bodyClassName?: string;
  footer?: ReactNode;
  children?: ReactNode;
}

/** Render dialog shell with pinned header, tabs, scrollable body, and footer */
export function StableActionDialogShell<T extends string = string>({
  open,
  onOpenChange,
  title,
  description,
  tabs,
  activeTab,
  onTabChange,
  returnFocusRef,
  contentClassName,
  bodyClassName,
  footer,
  children,
}: StableActionDialogShellProps<T>) {
  useReturnFocusOnClose(open, returnFocusRef);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onOpenChange(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={handleKeyDown}
        className={cn(styles.dialogShell, 'max-w-[560px] rounded-[12px]', contentClassName)}
      >
        <div className={styles.dialogPinnedHeader} data-dialog-region="header">
          <DialogHeader>
            <DialogTitle className="font-sans">{title}</DialogTitle>
            {description && (
              <DialogDescription className="font-sans">{description}</DialogDescription>
            )}
          </DialogHeader>
        </div>

        {tabs && tabs.length > 0 && onTabChange && (
          <div role="tablist" data-dialog-region="tabs" className={styles.dialogPinnedTabs}>
            {tabs.map((tab) => {
              const active = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active ? 'true' : 'false'}
                  onClick={() => onTabChange(tab.id)}
                  className={cn(styles.dialogTabButton, 'zv-focus-ring')}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        )}

        <div data-dialog-region="body" className={cn(styles.dialogScrollBody, bodyClassName)}>
          {children}
        </div>

        {footer && (
          <div data-dialog-region="footer" className={styles.dialogPinnedFooter}>
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

const ROW_CTA_CLS = 'h-6 shrink-0 whitespace-nowrap rounded-[6px] px-2 text-[11.5px]';

/** Builds the unified overflow menu items shared by ProjectSkillCard and ProjectSkillRow */
export function buildProjectSkillMenuItems(params: {
  entry: ProjectSkillEntryInput;
  classification: ProjectSkillClassification;
  pathExpanded: boolean;
  t: (key: MessageKey) => string;
  onViewDetails: (entry: ProjectSkillEntryInput) => void;
  onOpenDirectory: (path: string) => void;
  onTogglePath: () => void;
  onRemove?: (entry: ProjectSkillEntryInput) => void;
}): SkillRowActionItem[] {
  const {
    entry,
    classification,
    pathExpanded,
    t,
    onViewDetails,
    onOpenDirectory,
    onTogglePath,
    onRemove,
  } = params;
  return [
    {
      id: 'view-details',
      label: t('skills.common.viewDetails'),
      icon: <Eye className={ICON_SM_CLS} aria-hidden="true" />,
      onClick: () => onViewDetails(entry),
    },
    {
      id: 'open-dir',
      label: t('skills.common.openSkillDir'),
      icon: <FolderOpen className={ICON_SM_CLS} aria-hidden="true" />,
      onClick: () => onOpenDirectory(entry.path),
    },
    {
      id: 'toggle-path',
      label: t(pathExpanded ? 'skills.project.hidePathAction' : 'skills.project.showPathAction'),
      icon: pathExpanded ? (
        <CaretDown className={ICON_SM_CLS} aria-hidden="true" />
      ) : (
        <CaretRight className={ICON_SM_CLS} aria-hidden="true" />
      ),
      onClick: onTogglePath,
    },
    ...(classification.canRemoveFromProject && onRemove
      ? [
          {
            id: 'remove',
            label: t('skills.common.remove'),
            icon: <Trash className={ICON_SM_CLS} aria-hidden="true" />,
            dividerBefore: true,
            danger: true,
            onClick: () => onRemove(entry),
          },
        ]
      : []),
  ];
}

/** Renders the contextual primary action button shared by ProjectSkillCard and ProjectSkillRow */
export function ProjectSkillPrimaryCta({
  entry,
  classification,
  busy,
  stopPropagation = false,
  onSync,
  onRepair,
  onImportToLibrary,
}: {
  entry: ProjectSkillEntryInput;
  classification: ProjectSkillClassification;
  busy: boolean;
  stopPropagation?: boolean;
  onSync?: (entry: ProjectSkillEntryInput) => void;
  onRepair?: (entry: ProjectSkillEntryInput) => void;
  onImportToLibrary: (entry: ProjectSkillEntryInput) => void;
}) {
  const { t } = useI18n();
  if (classification.healthAlert === 'stale' && entry.isManaged && onSync) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        className={cn(ROW_CTA_CLS, 'border-amber-500/35')}
        onClick={(e) => {
          if (stopPropagation) e.stopPropagation();
          onSync(entry);
        }}
      >
        <ArrowsClockwise className={ICON_SM_CLS} aria-hidden="true" />
        <span>{t('skills.common.syncLatest')}</span>
      </Button>
    );
  }
  if (classification.healthAlert === 'broken' && entry.isManaged && onRepair) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        className={cn(ROW_CTA_CLS, 'border-destructive/35 text-destructive')}
        onClick={(e) => {
          if (stopPropagation) e.stopPropagation();
          onRepair(entry);
        }}
      >
        <Wrench className={ICON_SM_CLS} aria-hidden="true" />
        <span>{t('skills.common.fixLink')}</span>
      </Button>
    );
  }
  if (classification.canImportToLibrary) {
    return (
      <DirectionalActionButton
        intent="import_to_library"
        disabled={busy}
        label={t('skills.common.adoptToLibrary')}
        onClick={() => onImportToLibrary(entry)}
        className={ROW_CTA_CLS}
      />
    );
  }
  return null;
}
