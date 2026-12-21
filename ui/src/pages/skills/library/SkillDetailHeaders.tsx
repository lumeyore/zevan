import {
  ArrowCircleUp,
  ArrowLeft,
  ArrowsClockwise,
  ArrowUpRight,
  Check,
  ClockCounterClockwise,
  Export,
  FolderOpen,
  GitBranch,
  GithubLogo,
  PencilSimple,
  Plus,
  Trash,
  X,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Tooltip } from '@/components/motion/tooltip';
import { AgentIconStrip, SkillIcon, SkillRemovableTagChip } from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';
import type { SkillClientDto, SkillSummaryDto, SkillTagDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import type { SkillLibraryDetailTab } from './SkillDetailView';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';
import { SKILL_NOTE_MAX_LEN } from './SkillNoteDialog';
import {
  buildClientStripTargets,
  buildSkillProjectStripTargets,
  formatSourceLabel,
  getSharedBadgeState,
} from './skill-helpers';
import { formatGitRepoLabel, resolveSkillWebUrl } from './skill-repo-groups';
import type { useSkillLibraryActions } from './use-skill-library-actions';

type SkillActionsController = ReturnType<typeof useSkillLibraryActions>;
const DETAIL_BADGE_CLS = 'h-5 rounded-[5px] px-1.5 text-[0.6875rem]';
const PILL_BASE_CLS = `inline-flex items-center gap-1 border transition-colors cursor-pointer ${DETAIL_BADGE_CLS}`;
const DASHED_PILL_CLS = `${PILL_BASE_CLS} border-dashed border-border text-ink-3 hover:border-border-strong hover:text-foreground`;
const PULL_UPDATE_BTN_CLS =
  'border-blue-200/80 bg-blue-50/80 text-blue-600 hover:bg-blue-100/80 dark:border-blue-800/60 dark:bg-blue-950/50 dark:text-blue-400 dark:hover:bg-blue-900/50';

function GitSourceMiniIcon({ webUrl }: { webUrl: string }) {
  let isGitHub = false;
  try {
    isGitHub = new URL(webUrl).hostname.toLowerCase() === 'github.com';
  } catch {
    isGitHub = false;
  }
  const Icon = isGitHub ? GithubLogo : GitBranch;
  return <Icon aria-hidden="true" className="size-3 shrink-0 text-ink-3" />;
}

function BackTitleHeaderRow({
  backLabel,
  title,
  dirNameSubtitle,
  sourceUrl,
  logoId,
  onBack,
  badges,
  actions,
}: {
  backLabel: string;
  title: string;
  dirNameSubtitle?: string | null;
  sourceUrl?: string | null;
  logoId?: string | null;
  onBack: () => void;
  badges?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-[min(100%,14rem)] flex-1 flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-detail-back="true"
          onClick={onBack}
          className="h-7 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
        >
          <ArrowLeft className="size-3.5" />
          <span>{backLabel}</span>
        </Button>
        <SkillIcon sourceUrl={sourceUrl} logoId={logoId} />
        <h2
          data-detail-title="true"
          className="min-w-0 max-w-full truncate text-[0.9375rem] font-semibold text-foreground"
        >
          {title}
        </h2>
        {dirNameSubtitle ? (
          <span className="min-w-0 max-w-full truncate font-mono text-[0.71875rem] text-ink-3">
            {dirNameSubtitle}
          </span>
        ) : null}
        {badges}
      </div>
      <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5">{actions}</div>
    </div>
  );
}

/** Fixed underline tab navigation strip shared below the managed skill detail header */
export function SkillDetailTabList({
  filesCount,
  targetsCount,
  versionsCount,
  staleCount,
  brokenCount,
}: {
  filesCount: number;
  targetsCount: number;
  versionsCount: number;
  staleCount: number;
  brokenCount: number;
}) {
  const { t } = useI18n();
  const detailTabs = [
    ['files', t('skills.detail.tabFiles'), filesCount, null],
    [
      'targets',
      t('skills.detail.tabTargets'),
      targetsCount,
      staleCount > 0 ? 'bg-amber-500' : brokenCount > 0 ? 'bg-destructive' : null,
    ],
    ['versions', t('skills.detail.tabVersions'), versionsCount, null],
  ] as const;

  return (
    <div className="shrink-0">
      <TabsList className="min-w-full justify-start gap-6 px-5">
        {detailTabs.map(([tabKey, label, count, dotCls]) => (
          <TabsTrigger
            key={tabKey}
            value={tabKey}
            data-detail-tab={tabKey}
            className="min-h-[44px] px-1 py-2 text-[14px]"
          >
            <span>{label}</span>
            <span data-detail-tab-count={tabKey} className="zv-tab-count ml-1.5 tabular-nums">
              {count}
            </span>
            {dotCls ? (
              <span aria-hidden="true" className={`ml-1.5 size-[6px] rounded-full ${dotCls}`} />
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </div>
  );
}

interface SkillDetailHeaderProps {
  skill: SkillSummaryDto;
  latestVersionNum: number | null;
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  staleCount: number;
  syncingAll: boolean;
  updatingGit: boolean;
  actions: SkillActionsController;
  backLabel?: string;
  onBack: () => void;
  onEditingNoteChange: (editing: boolean) => void;
  onSaveNote: (nextNote: string) => Promise<boolean>;
  onSyncAllStale: () => void;
  onGitUpdateAction: () => void;
  onOpenInstallModal: () => void;
  onOpenDeleteSkill: () => void;
  onOpenTagModal: () => void;
  onRemoveTag?: (tag: SkillTagDto) => void;
  onRequestTabChange: (tab: SkillLibraryDetailTab) => void;
}

/** Header bar for central-library skill detail surfacing summary, source, version, clients, and install actions */
export function SkillDetailHeader({
  skill,
  latestVersionNum,
  targets,
  projects,
  sharedTargetPath,
  staleCount,
  syncingAll,
  updatingGit,
  actions,
  onBack,
  onEditingNoteChange,
  onSaveNote,
  onSyncAllStale,
  onGitUpdateAction,
  onOpenInstallModal,
  onOpenDeleteSkill,
  onOpenTagModal,
  onRemoveTag,
  onRequestTabChange,
}: SkillDetailHeaderProps) {
  const { t } = useI18n();
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const sharedState = getSharedBadgeState(skill);
  const stripTargets = buildClientStripTargets(skill, targets);
  const displayTitle = skill.displayName?.trim() || skill.dirName;
  const dirSubtitle = displayTitle !== skill.dirName ? skill.dirName : null;
  const isGitSkill = skill.sourceType === 'git';
  const sourceWebUrl = isGitSkill ? resolveSkillWebUrl(skill, true) : null;
  const sourceRepoLabel = isGitSkill ? formatGitRepoLabel(skill.sourceRef) : null;
  const isSharedAdopted =
    skill.sourceType === 'adopted' &&
    ['shared', 'universal'].includes((skill.sourceRef ?? '').trim().toLowerCase());

  const setEditing = (next: boolean) => {
    setEditingNote(next);
    onEditingNoteChange(next);
  };

  const commitNote = async () => {
    if (savingNote) return;
    setSavingNote(true);
    try {
      if (await onSaveNote(noteDraft.trim())) setEditing(false);
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <header data-skill-detail-header="true" className="zv-header-bar shrink-0 space-y-2 px-5 py-3">
      {/* Row 1: Identity, source, version, variant note, and primary actions */}
      <BackTitleHeaderRow
        backLabel={t('common.back')}
        title={displayTitle}
        dirNameSubtitle={dirSubtitle}
        sourceUrl={skill.sourceType === 'git' ? skill.sourceRef : null}
        logoId={skill.logoId}
        onBack={onBack}
        badges={
          <>
            {isGitSkill && sourceWebUrl && sourceRepoLabel ? (
              <Tooltip delay={0} content={sourceWebUrl} side="top" sideOffset={6}>
                <button
                  type="button"
                  data-detail-source-badge="true"
                  data-detail-source-link="true"
                  onClick={() => void actions.openSourceUrl(sourceWebUrl)}
                  className="inline-flex h-[22px] max-w-[16rem] shrink-0 items-center gap-1 rounded-[6px] border border-border/70 bg-card-subtle px-2 font-mono text-[11px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                >
                  <GitSourceMiniIcon webUrl={sourceWebUrl} />
                  <span className="truncate">{sourceRepoLabel}</span>
                  <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                </button>
              </Tooltip>
            ) : !isSharedAdopted ? (
              <Badge variant="outline" data-detail-source-badge="true" className={DETAIL_BADGE_CLS}>
                {formatSourceLabel(skill, t, targets)}
              </Badge>
            ) : null}

            {latestVersionNum !== null ? (
              <button
                type="button"
                data-detail-version-badge="true"
                onClick={() => onRequestTabChange('versions')}
                className={`${PILL_BASE_CLS} border-border bg-card-subtle font-mono tabular-nums text-ink-2 hover:bg-surface-hover hover:text-foreground`}
              >
                <ClockCounterClockwise className="size-3 text-ink-3" />
                <span>{t('skills.detail.versionBadge', { num: latestVersionNum })}</span>
              </button>
            ) : null}

            {editingNote ? (
              <div className="flex items-center gap-1">
                <Input
                  value={noteDraft}
                  maxLength={SKILL_NOTE_MAX_LEN}
                  disabled={savingNote}
                  data-detail-note-input="true"
                  placeholder={t('skills.detail.notePlaceholder')}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposingEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitNote();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setEditing(false);
                    }
                  }}
                  className="h-6.5 w-40 px-2 text-[0.71875rem]"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={t('common.save')}
                  disabled={savingNote}
                  onClick={() => void commitNote()}
                  className="size-6.5 px-0"
                >
                  <Check className="size-3" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={t('common.cancel')}
                  disabled={savingNote}
                  onClick={() => setEditing(false)}
                  className="size-6.5 px-0"
                >
                  <X className="size-3" />
                </Button>
              </div>
            ) : (
              <button
                type="button"
                aria-label={skill.variantNote ? t('skills.detail.editNoteAria') : undefined}
                data-detail-edit-note="true"
                onClick={() => {
                  setNoteDraft(skill.variantNote ?? '');
                  setEditing(true);
                }}
                className={cn(
                  skill.variantNote
                    ? `${PILL_BASE_CLS} border-border bg-secondary font-medium text-secondary-foreground hover:bg-surface-hover`
                    : DASHED_PILL_CLS,
                )}
              >
                <span>{skill.variantNote || t('skills.detail.addNoteBtn')}</span>
                {skill.variantNote ? <PencilSimple className="size-2.5 text-ink-3" /> : null}
              </button>
            )}
          </>
        }
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-detail-add-location="true"
              onClick={onOpenInstallModal}
            >
              <Export className="size-3.5" />
              <span>{t('skills.install.addLocationBtn')}</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="xs"
              data-detail-open-dir="true"
              onClick={() => void actions.openDirectory(skill.libraryDir)}
            >
              <FolderOpen className="size-3.5" />
              <span>{t('skills.common.openDir')}</span>
            </Button>

            {staleCount > 0 ? (
              <Button
                type="button"
                size="xs"
                disabled={syncingAll}
                data-detail-sync-stale="true"
                onClick={onSyncAllStale}
              >
                <ArrowsClockwise className="size-3.5" />
                <span>{t('skills.detail.syncStaleBtn', { count: staleCount })}</span>
              </Button>
            ) : null}

            {skill.sourceType === 'git' ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={updatingGit}
                data-detail-git-update="true"
                onClick={onGitUpdateAction}
                className={skill.hasUpstreamUpdate ? PULL_UPDATE_BTN_CLS : undefined}
              >
                {skill.hasUpstreamUpdate ? (
                  <ArrowCircleUp
                    weight="regular"
                    aria-hidden="true"
                    className={cn('size-3.5', updatingGit && 'animate-pulse')}
                  />
                ) : (
                  <ArrowsClockwise
                    weight="regular"
                    aria-hidden="true"
                    className={cn('size-3.5', updatingGit && 'animate-spin')}
                  />
                )}
                <span>
                  {skill.hasUpstreamUpdate
                    ? t('skills.detail.pullUpdateBtn')
                    : t('skills.detail.checkUpdateBtn')}
                </span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="destructive"
              size="xs"
              data-detail-delete-skill="true"
              onClick={onOpenDeleteSkill}
            >
              <Trash className="size-3.5" />
              <span>{t('skills.common.deleteSkill')}</span>
            </Button>
          </>
        }
      />

      {/* Row 2: Tags + Shared directory + Client strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
        <div className="flex min-w-[120px] flex-1 flex-wrap items-center gap-1.5">
          {skill.tags.map((tag) => (
            <SkillRemovableTagChip
              key={tag.id}
              tagId={tag.id}
              name={tag.name}
              variant="detail"
              onRemove={onRemoveTag ? () => onRemoveTag(tag) : undefined}
            />
          ))}
          <button
            type="button"
            data-detail-manage-tags="true"
            onClick={onOpenTagModal}
            className={`${DASHED_PILL_CLS} hover:bg-surface-hover`}
          >
            <Plus className="size-2.5" />
            <span>{t('skills.detail.addTagBtn').replace(/^\+\s*/, '')}</span>
          </button>
        </div>

        <div className="flex min-w-0 max-w-full items-center justify-end">
          <AgentIconStrip
            targets={stripTargets}
            sharedState={sharedState.active ? 'on' : 'off'}
            sharedStatus={sharedState.status}
            sharedPath={sharedTargetPath}
            sharedBusy={actions.isSharedBusy(skill.id)}
            onToggleShared={() => void actions.toggleShared(skill)}
            disabled={actions.isSkillBusy(skill.id)}
            onToggleClient={(target) => void actions.toggleClient(skill, target)}
            onToggleAll={(allActive) => void actions.toggleAllClients(skill, allActive)}
            onOpenInstallTargets={() => onRequestTabChange('targets')}
            projectTargets={projects ? buildSkillProjectStripTargets(skill, projects) : undefined}
            onToggleProject={
              projects ? (project) => void actions.toggleProject(skill, project) : undefined
            }
          />
        </div>
      </div>
    </header>
  );
}
