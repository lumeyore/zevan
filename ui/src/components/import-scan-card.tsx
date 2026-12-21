import { ArrowRight, CaretDown, MagnifyingGlass } from '@phosphor-icons/react';
import { PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { DesktopSwitch } from '@/components/desktop-switch';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { FieldError, Textarea } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface ImportScanCardProps {
  includeUserFiles: boolean;
  onIncludeUserFilesChange: (checked: boolean) => void;
  scanState: ButtonState;
  onScan: () => void;
  extraDirsOpen: boolean;
  onToggleExtraDirs: () => void;
  projectRootsText: string;
  onProjectRootsTextChange: (value: string) => void;
  hasScanResult: boolean;
  managedCheckError: string | null;
}

/** Renders the local MCP config scan controls and expandable project roots input */
export function ImportScanCard({
  includeUserFiles,
  onIncludeUserFilesChange,
  scanState,
  onScan,
  extraDirsOpen,
  onToggleExtraDirs,
  projectRootsText,
  onProjectRootsTextChange,
  hasScanResult,
  managedCheckError,
}: ImportScanCardProps) {
  const { t } = useI18n();
  const extraDirCount = projectRootsText.split(/\r?\n/).filter((s) => s.trim()).length;

  return (
    <>
      <section className="space-y-3 rounded-[11px] border border-border bg-card-subtle p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[0.875rem] font-semibold text-foreground">
            {t('import.card.scanTitle')}
          </h2>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-[0.75rem] select-none">
              <DesktopSwitch
                checked={includeUserFiles}
                onCheckedChange={onIncludeUserFilesChange}
                ariaLabel={t('import.card.includeUserAria')}
              />
              <span className="text-foreground">{t('import.card.includeUserLabel')}</span>
            </div>
            <StatefulButton
              size="sm"
              state={scanState}
              loadingText={t('import.card.scanning')}
              successText={t('import.scan.doneTitle')}
              errorText={t('import.scan.failedTitle')}
              icon={<MagnifyingGlass className="size-3.5" />}
              onClick={onScan}
              className="h-8 rounded-[8px] px-3.5 text-[0.78125rem]"
            >
              {t('import.card.scanBtn')}
            </StatefulButton>
          </div>
        </div>

        <div className="border-t border-border/70 pt-2.5">
          <button
            type="button"
            aria-expanded={extraDirsOpen}
            onClick={onToggleExtraDirs}
            className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer select-none"
          >
            <CaretDown
              weight="bold"
              className={cn(
                'size-3 transition-transform duration-150',
                !extraDirsOpen && '-rotate-90',
              )}
            />
            <span>{t('import.card.extraDirs')}</span>
            {extraDirCount > 0 && (
              <span className="text-[0.6875rem] tabular-nums text-ink-3">({extraDirCount})</span>
            )}
          </button>
          {extraDirsOpen && (
            <div className="mt-2">
              <Textarea
                rows={3}
                value={projectRootsText}
                onChange={(e) => onProjectRootsTextChange(e.target.value)}
                placeholder={t('import.card.extraDirsPlaceholder')}
                className="bg-card"
              />
            </div>
          )}
        </div>
        {!hasScanResult && <FieldError message={managedCheckError} />}
      </section>

      {!hasScanResult && (
        <p className="px-1 text-[0.75rem] tabular-nums text-ink-3">
          {t('import.card.supportedClientsSummary', { count: PRESET_CLIENT_OPTIONS.length })}
        </p>
      )}
    </>
  );
}

/** Renders the lightweight navigation guide pointing users to local skill discovery */
export function ImportLocalSkillsGuide({
  onNavigateToLocalSkills,
}: {
  onNavigateToLocalSkills?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1 text-[0.75rem] text-ink-3">
      <span>{t('import.localSkillsHint')}</span>
      {onNavigateToLocalSkills ? (
        <button
          type="button"
          onClick={onNavigateToLocalSkills}
          className="inline-flex items-center gap-1 font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer"
        >
          <span>{t('import.goToLocalSkills')}</span>
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </button>
      ) : (
        <span className="font-medium text-ink-2">{t('import.goToLocalSkills')}</span>
      )}
    </div>
  );
}
