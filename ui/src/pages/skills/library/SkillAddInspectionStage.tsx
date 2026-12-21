import { ArrowLeft, CaretDown, CaretRight, Info } from '@phosphor-icons/react';
import { useState } from 'react';
import { MarketSourceIcon } from '@/components/market/MarketSourceIcon';
import { SkillSecurityWarningBox } from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Input } from '@/components/ui/input';
import type { TranslateFn } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { parseCommaTags } from '@/lib/skill-boundary';
import type {
  CommitSkillSelectionInput,
  SkillClientDto,
  SkillImportCandidateDto,
  SkillImportInspectionDto,
  SkillInstallConflictDto,
  SkillSecurityWarningDto,
} from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import {
  type InstallDestinationOption,
  type InstallDestinationOutcome,
  type SkillInstallProjectTarget,
  SkillInstallTargetPicker,
} from './SkillInstallTargetPicker';
import { SkillSummaryText } from './SkillSummaryText';
import {
  formatBytesShort,
  formatGitInspectFallbackReason,
  validateSkillDirNameInput,
} from './skill-helpers';

export interface CandidateDraft {
  checked: boolean;
  dirNameOverride: string;
  variantNote: string;
  extraTags: string;
}

export const createCandidateDraft = (dirName: string): CandidateDraft => ({
  checked: true,
  dirNameOverride: dirName,
  variantNote: '',
  extraTags: '',
});

/** Validate selected candidate drafts and map them into commit payload selections */
export function buildCandidateCommitSelections(
  selectedCandidates: readonly SkillImportCandidateDto[],
  drafts: Record<string, CandidateDraft>,
  t: TranslateFn,
): { selections: CommitSkillSelectionInput[]; error: null } | { selections: null; error: string } {
  const seenNames = new Set<string>();
  const selections: CommitSkillSelectionInput[] = [];
  for (const cand of selectedCandidates) {
    const draft = drafts[cand.subpath];
    const rawOverride = draft?.dirNameOverride.trim() ?? '';
    const effectiveName = rawOverride || cand.dirName;
    const nameErr = validateSkillDirNameInput(effectiveName, t);
    if (nameErr) return { selections: null, error: nameErr };
    const dedupeKey = effectiveName.toLowerCase();
    if (seenNames.has(dedupeKey)) {
      return {
        selections: null,
        error: t('skills.add.duplicateDirNameError', { name: effectiveName }),
      };
    }
    seenNames.add(dedupeKey);
    selections.push({
      subpath: cand.subpath,
      dirNameOverride: rawOverride && rawOverride !== cand.dirName ? rawOverride : null,
      variantNote: draft?.variantNote.trim() || null,
      extraTags: parseCommaTags(draft?.extraTags ?? ''),
    });
  }
  return { selections, error: null };
}

const SMALL_BADGE_CLS = 'h-4.5 rounded-[5px] px-1.5 text-[0.65625rem]';
const CANDIDATE_FIELDS = [
  ['dirNameOverride', 'skills.add.dirNameOverridePlaceholder', true],
  ['variantNote', 'skills.add.variantNoteInputPlaceholder', false],
  ['extraTags', 'skills.add.extraTagsPlaceholder', false],
] as const;

export interface SkillAddLockedSource {
  id: string;
  name: string;
  homepage?: string;
}

export interface SkillAddInspectionStageProps {
  inspection: SkillImportInspectionDto;
  drafts: Record<string, CandidateDraft>;
  securityWarnings: readonly SkillSecurityWarningDto[];
  securityAck: boolean;
  isLockedMarket?: boolean;
  lockedSource?: SkillAddLockedSource;
  onUpdateDraft: (subpath: string, patch: Partial<CandidateDraft>) => void;
  onToggleSecurityAck: (checked: boolean) => void;
  onBackToSource?: () => void;
  /** Whether post-commit direct installation picker is enabled. */
  showInstallPicker: boolean;
  clients: readonly SkillClientDto[];
  projects: readonly SkillInstallProjectTarget[];
  selectedTargetKeys: ReadonlySet<string>;
  onToggleTargetKey: (key: string) => void;
  /** Non-empty after library import finishes and per-target installs have started. */
  installOutcomes: ReadonlyMap<string, InstallDestinationOutcome>;
  installingTargets: boolean;
  onRetryTarget: (option: InstallDestinationOption) => void;
  onResolveConflict: (
    option: InstallDestinationOption,
    conflict: SkillInstallConflictDto,
    skillId?: string,
  ) => void;
}

/** Inspection preview stage with candidate selection, security acknowledgment, and optional target install picker. */
export function SkillAddInspectionStage({
  inspection,
  drafts,
  securityWarnings,
  securityAck,
  isLockedMarket = false,
  lockedSource,
  onUpdateDraft,
  onToggleSecurityAck,
  onBackToSource,
  showInstallPicker,
  clients,
  projects,
  selectedTargetKeys,
  onToggleTargetKey,
  installOutcomes,
  installingTargets,
  onRetryTarget,
  onResolveConflict,
}: SkillAddInspectionStageProps) {
  const { t } = useI18n();
  const [targetsExpanded, setTargetsExpanded] = useState(selectedTargetKeys.size > 0);
  const inInstallResultStage = installOutcomes.size > 0;

  if (inInstallResultStage) {
    return (
      <div data-add-install-results="true" className="space-y-3">
        <div className="space-y-0.5">
          <div className="text-[0.8125rem] font-semibold text-foreground">
            {t('skills.add.installResultTitle')}
          </div>
          <p className="text-[0.75rem] text-ink-3">{t('skills.add.installResultDesc')}</p>
        </div>

        <SkillInstallTargetPicker
          clients={clients}
          projects={projects}
          selectedKeys={selectedTargetKeys}
          onToggleKey={onToggleTargetKey}
          disabled={installingTargets}
          outcomes={installOutcomes}
          onRetryTarget={onRetryTarget}
          onResolveConflict={onResolveConflict}
        />
      </div>
    );
  }

  const sourceName = lockedSource?.name?.trim() || inspection.sourceRef?.trim() || '';
  const fileRef = inspection.sourceRef?.trim() || '';
  const showFileRef = Boolean(
    lockedSource?.name?.trim() && fileRef && fileRef !== lockedSource.name.trim(),
  );

  return (
    <div data-add-inspection-stage="true" className="space-y-3">
      {isLockedMarket ? (
        <div
          data-locked-source-bar="true"
          data-locked-source-id={lockedSource?.id}
          className="flex items-center justify-between gap-2 rounded-[7px] border border-border bg-card-subtle px-2.5 py-1.5 text-[0.75rem]"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-ink-3">{t('market.lockedSourcePrefix')}</span>
            <MarketSourceIcon
              sourceId={lockedSource?.id}
              homepage={lockedSource?.homepage}
              className="size-3.5"
            />
            {sourceName ? (
              <span className="truncate font-medium text-foreground">{sourceName}</span>
            ) : null}
            {showFileRef ? (
              <span className="truncate font-mono text-[0.6875rem] text-ink-3">{fileRef}</span>
            ) : null}
          </div>
          <span
            data-locked-source-badge="true"
            className="shrink-0 rounded-[5px] bg-emerald-500/12 px-1.5 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
          >
            {t('market.lockedBadge')}
          </span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <span className="text-[0.78125rem] font-semibold text-foreground">
            {t('skills.add.candidatesTitle', { count: inspection.candidates.length })}
          </span>
          {!isLockedMarket && inspection.sourceRef ? (
            <div className="truncate font-mono text-[0.6875rem] text-ink-3">
              {inspection.sourceRef}
            </div>
          ) : null}
        </div>
        {onBackToSource ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-add-change-source="true"
            onClick={onBackToSource}
          >
            <ArrowLeft className="size-3.5" />
            <span>{t('skills.add.backToSource')}</span>
          </Button>
        ) : null}
      </div>

      {inspection.fallbackReason ? (
        <div
          data-add-fallback-banner="true"
          className="flex items-start gap-2 rounded-[8px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[0.75rem] text-amber-800 dark:text-amber-300"
        >
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {formatGitInspectFallbackReason(inspection.fallbackReason, t) ??
              t('skills.add.fallbackBanner', { reason: inspection.fallbackReason })}
          </span>
        </div>
      ) : null}

      <div className="space-y-2">
        {inspection.candidates.map((cand) => {
          const draft = drafts[cand.subpath] ?? createCandidateDraft(cand.dirName);
          return (
            <div
              key={cand.subpath}
              data-add-candidate={cand.subpath}
              className="space-y-2 rounded-[8px] border border-border bg-card-subtle p-2.5"
            >
              <div className="flex items-start gap-2">
                <Checkbox
                  checked={draft.checked}
                  data-add-candidate-check={cand.subpath}
                  onCheckedChange={(checked) =>
                    onUpdateDraft(cand.subpath, { checked: Boolean(checked) })
                  }
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[0.8125rem] font-semibold text-foreground">
                      {cand.displayName || cand.dirName}
                    </span>
                    {cand.displayName && cand.displayName !== cand.dirName ? (
                      <span className="truncate font-mono text-[0.6875rem] text-ink-3">
                        {cand.dirName}
                      </span>
                    ) : null}
                    <Badge variant="outline" className={`${SMALL_BADGE_CLS} tabular-nums`}>
                      {cand.fileCount} · {formatBytesShort(cand.totalBytes)}
                    </Badge>
                    {cand.warnings.length > 0 ? (
                      <Badge variant="warning" className={SMALL_BADGE_CLS}>
                        {cand.warnings.length}
                      </Badge>
                    ) : null}
                  </div>
                  {cand.description ? <SkillSummaryText text={cand.description} /> : null}
                </div>
              </div>

              {draft.checked ? (
                <div className="grid grid-cols-1 gap-1.5 pl-6 sm:grid-cols-3">
                  {CANDIDATE_FIELDS.map(([key, placeholderKey, mono]) => (
                    <Input
                      key={key}
                      value={draft[key]}
                      placeholder={t(placeholderKey)}
                      onChange={(e) => onUpdateDraft(cand.subpath, { [key]: e.target.value })}
                      className={cn('h-7 px-2 text-[0.71875rem]', mono && 'font-mono')}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <SkillSecurityWarningBox
        warnings={[...securityWarnings]}
        boxAttr="data-add-security-warnings"
        title={t('skills.add.securityTitle', { count: securityWarnings.length })}
        description={t('skills.add.securityDesc')}
        className="space-y-2"
        listWrapperClassName="max-h-28 overflow-y-auto rounded-[6px] border border-border bg-card p-2"
        itemClassName="text-[0.6875rem]"
        hintClassName="text-ink-2"
      >
        <div
          onClick={() => onToggleSecurityAck(!securityAck)}
          className="mt-2 flex cursor-pointer items-center gap-2 text-[0.75rem] font-medium text-foreground select-none"
        >
          <Checkbox
            aria-label={t('skills.add.securityAck')}
            checked={securityAck}
            data-add-security-ack="true"
            onClick={(e) => e.stopPropagation()}
            onCheckedChange={(checked) => onToggleSecurityAck(Boolean(checked))}
          />
          <span>{t('skills.add.securityAck')}</span>
        </div>
      </SkillSecurityWarningBox>

      {showInstallPicker ? (
        <div
          data-add-install-picker-section="true"
          className="space-y-2 rounded-[8px] border border-border bg-card-subtle/40 p-2.5"
        >
          <button
            type="button"
            aria-expanded={targetsExpanded}
            data-add-install-picker-toggle="true"
            onClick={() => setTargetsExpanded((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 text-left text-[0.75rem] font-medium text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
          >
            <span className="inline-flex items-center gap-1.5">
              {targetsExpanded ? (
                <CaretDown className="size-3.5 text-ink-3" />
              ) : (
                <CaretRight className="size-3.5 text-ink-3" />
              )}
              <span>{t('skills.add.installTargetsTitle')}</span>
            </span>
            {selectedTargetKeys.size > 0 ? (
              <Badge variant="secondary" className={`${SMALL_BADGE_CLS} tabular-nums`}>
                {selectedTargetKeys.size}
              </Badge>
            ) : null}
          </button>

          {targetsExpanded ? (
            <div className="space-y-2 pt-1">
              <p className="text-[0.71875rem] text-ink-3">{t('skills.add.installTargetsDesc')}</p>
              <SkillInstallTargetPicker
                clients={clients}
                projects={projects}
                selectedKeys={selectedTargetKeys}
                onToggleKey={onToggleTargetKey}
                disabled={installingTargets}
                compact
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
