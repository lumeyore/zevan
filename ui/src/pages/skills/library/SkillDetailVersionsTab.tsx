import { ClockCounterClockwise, Trash } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SkillDiffViewer } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { formatTime, getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import {
  deleteSkillVersion,
  diffSkillVersion,
  restoreSkillVersion,
  type SkillFileDiffDto,
  type SkillVersionDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { parseUnifiedDiffToLines } from './skill-helpers';
import { formatSkillVersionNote, formatSkillVersionTrigger } from './skill-version-format';

export interface SkillDetailVersionsTabProps {
  skillId: string;
  versions: readonly SkillVersionDto[];
  onRestored: () => Promise<void> | void;
  onDeleted?: () => Promise<void> | void;
}

const EMPTY_TEXT_CLS = 'text-center text-[0.78125rem] text-ink-3';
const PANEL_HEADER_CLS = 'flex h-10 items-center justify-between border-b border-border';

/** Historical version timeline with line-level diffs against live files and one-click restore. */
export function SkillDetailVersionsTab({
  skillId,
  versions,
  onRestored,
  onDeleted,
}: SkillDetailVersionsTabProps) {
  const { t, locale } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(versions[0]?.id ?? null);
  const [diffs, setDiffs] = useState<SkillFileDiffDto[]>([]);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const isMounted = useIsMounted();
  const seqRef = useRef(0);

  useEffect(() => {
    if (versions.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !versions.some((v) => v.id === selectedId)) {
      setSelectedId(versions[0].id);
    }
  }, [versions, selectedId]);

  const selectedVersion = useMemo(
    () => versions.find((v) => v.id === selectedId) ?? versions[0] ?? null,
    [versions, selectedId],
  );

  const loadDiff = useCallback(
    async (versionId: string) => {
      const seq = ++seqRef.current;
      setLoadingDiff(true);
      try {
        const res = await diffSkillVersion(skillId, versionId);
        if (!isMounted() || seq !== seqRef.current) return;
        setDiffs(res.diffs);
      } catch (err) {
        if (!isMounted() || seq !== seqRef.current) return;
        setDiffs([]);
        appToast.error(t('skills.detail.loadFailed'), getErrorMessage(err));
      } finally {
        if (isMounted() && seq === seqRef.current) {
          setLoadingDiff(false);
        }
      }
    },
    [isMounted, skillId, t],
  );

  useEffect(() => {
    if (!selectedVersion) {
      setDiffs([]);
      return;
    }
    void loadDiff(selectedVersion.id);
  }, [selectedVersion, loadDiff]);

  const formatVersionTitle = (ver: SkillVersionDto): string =>
    t('skills.detail.versionHeader', {
      num: ver.versionNum,
      trigger: formatSkillVersionTrigger(ver, t),
    });

  const handleConfirmRestore = async () => {
    if (!selectedVersion || restoring) return;
    const version = selectedVersion;
    await runSkillTaskWithToast(
      t('skills.detail.restoreVersionFailed'),
      async () => {
        await restoreSkillVersion(skillId, version.id);
        setRestoreConfirmOpen(false);
        await onRestored();
        appToast.success(t('skills.detail.restoredToast', { num: version.versionNum }));
      },
      setRestoring,
    );
  };

  const handleConfirmDelete = async () => {
    if (!selectedVersion || deleting) return;
    const version = selectedVersion;
    const idx = versions.findIndex((item) => item.id === version.id);
    const nextId = idx >= 0 ? (versions[idx + 1]?.id ?? versions[idx - 1]?.id ?? null) : null;
    await runSkillTaskWithToast(
      t('skills.detail.deleteVersionFailed'),
      async () => {
        await deleteSkillVersion(skillId, version.id);
        setDeleteConfirmOpen(false);
        if (nextId) {
          setSelectedId(nextId);
        } else {
          seqRef.current += 1;
        }
        await (onDeleted ? onDeleted() : onRestored());
        appToast.success(t('skills.detail.versionDeletedToast', { num: version.versionNum }));
      },
      setDeleting,
    );
  };

  if (versions.length === 0) {
    return <div className={`px-5 py-12 ${EMPTY_TEXT_CLS}`}>{t('skills.detail.versionsEmpty')}</div>;
  }

  return (
    <div data-detail-versions-tab="true" className="px-5 py-4">
      <div className="grid min-h-[22rem] grid-cols-1 overflow-hidden rounded-[10px] border border-border bg-card md:grid-cols-[260px_1fr]">
        {/* Left snapshot timeline */}
        <aside className="flex flex-col border-b border-border bg-card-subtle/60 md:border-r md:border-b-0">
          <div className={`${PANEL_HEADER_CLS} px-3`}>
            <span className="text-[0.71875rem] font-semibold text-ink-2">
              {t('skills.detail.versionsTitle')}
            </span>
            <span data-versions-count="true" className="text-[0.6875rem] tabular-nums text-ink-3">
              {t('skills.detail.versionsCount', { count: versions.length })}
            </span>
          </div>

          <div className="flex-1 space-y-1 overflow-y-auto p-1.5">
            {versions.map((ver) => {
              const active = selectedVersion?.id === ver.id;
              const formattedNote = formatSkillVersionNote(ver.note, t);
              return (
                <button
                  key={ver.id}
                  type="button"
                  data-version-item={ver.id}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => setSelectedId(ver.id)}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded-[7px] border px-2.5 py-2 text-left transition-colors cursor-pointer',
                    active
                      ? 'border-border-strong bg-card text-foreground'
                      : 'border-transparent text-ink-2 hover:bg-surface-hover hover:text-foreground',
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[0.75rem] font-medium">
                    <span className="truncate">{formatVersionTitle(ver)}</span>
                  </div>
                  <span className="text-[0.6875rem] tabular-nums text-ink-3">
                    {formatTime(ver.createdAt, locale)}
                  </span>
                  {formattedNote ? (
                    <span className="truncate text-[0.71875rem] text-ink-2">{formattedNote}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </aside>

        {/* Right diff preview & restore */}
        <section className="flex min-w-0 flex-col bg-card">
          <div className={`${PANEL_HEADER_CLS} gap-2 px-3.5`}>
            <div className="flex min-w-0 items-center gap-2 text-[0.78125rem] font-medium text-foreground">
              <ClockCounterClockwise className="size-3.5 shrink-0 text-ink-3" />
              {selectedVersion ? (
                <span className="truncate">
                  {formatVersionTitle(selectedVersion)} ·{' '}
                  {formatTime(selectedVersion.createdAt, locale)}
                </span>
              ) : null}
            </div>

            {selectedVersion ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={restoring || deleting}
                  data-restore-version-btn="true"
                  onClick={() => setRestoreConfirmOpen(true)}
                  className="h-7"
                >
                  {t('skills.detail.restoreVersionBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={restoring || deleting}
                  data-delete-version-btn="true"
                  onClick={() => setDeleteConfirmOpen(true)}
                  className="h-7 border-border text-ink-2 hover:border-destructive/30 hover:bg-destructive/8 hover:text-destructive"
                >
                  <Trash className="size-3.5" aria-hidden="true" />
                  <span>{t('skills.detail.deleteVersionBtn')}</span>
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
            {loadingDiff ? (
              <div className={`py-10 ${EMPTY_TEXT_CLS}`}>{t('skills.detail.diffLoading')}</div>
            ) : diffs.length === 0 ? (
              <div
                className={`rounded-[8px] border border-border bg-card-subtle px-4 py-8 ${EMPTY_TEXT_CLS}`}
              >
                {t('skills.detail.diffIdenticalToLive')}
              </div>
            ) : (
              diffs.map((fileDiff) => (
                <SkillDiffViewer
                  key={fileDiff.relPath}
                  filePath={fileDiff.relPath}
                  oldLabel={t('skills.detail.liveDirLabel')}
                  newLabel={`v${selectedVersion?.versionNum ?? ''}`}
                  lines={parseUnifiedDiffToLines(fileDiff.unifiedDiff)}
                />
              ))
            )}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={restoreConfirmOpen}
        onOpenChange={setRestoreConfirmOpen}
        title={t('skills.detail.restoreConfirmTitle', {
          num: selectedVersion?.versionNum ?? '',
        })}
        description={t('skills.detail.restoreConfirmDesc')}
        confirmText={t('skills.detail.restoreVersionBtn')}
        busy={restoring}
        destructive={false}
        onConfirm={handleConfirmRestore}
      />

      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={t('skills.detail.deleteVersionConfirmTitle', {
          num: selectedVersion?.versionNum ?? '',
        })}
        description={t('skills.detail.deleteVersionConfirmDesc')}
        confirmText={t('skills.detail.deleteVersionConfirmBtn')}
        busy={deleting}
        destructive
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
