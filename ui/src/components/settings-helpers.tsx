import type { RuntimeDraftValues } from '@/components/settings-runtime-card';
import type { AppConfig, BackupDiffBucket } from '@/lib/api';
import { translate } from '@/lib/locale-store';

const DEFAULT_REPOSITORY_URL = 'https://github.com/lumeyore/zevan';

/** Resolve normalized version string and repository URL for the Settings About section */
export function resolveSettingsAboutMeta(
  data: { version?: string | null; repositoryUrl?: string | null },
  updateInfo: { currentVersion?: string | null } | null,
  fallbackVersion: string,
): { currentVersion: string; repositoryUrl: string } {
  const currentVersion = (data.version || updateInfo?.currentVersion || fallbackVersion).replace(
    /^v/i,
    '',
  );
  const repositoryUrl = (data.repositoryUrl || DEFAULT_REPOSITORY_URL).replace(/\/+$/, '');
  return { currentVersion, repositoryUrl };
}

/** Count fields where the runtime settings form draft differs from persisted config */
export function countDirtyRuntimeFields(drafts: RuntimeDraftValues, cfg: AppConfig): number {
  return (
    Number(drafts.listen !== cfg.listen) +
    Number(drafts.retentionDays !== String(cfg.callLogRetentionDays)) +
    Number(drafts.recordPayloads !== cfg.recordCallPayloads) +
    Number(drafts.freezeSessionTools !== cfg.freezeSessionTools) +
    Number(drafts.onDemandToolDiscovery !== (cfg.onDemandToolDiscovery ?? false))
  );
}

/** Format byte count as MB string */
export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Extract YYYY-MM-DD segment from a release date string */
export function formatReleaseDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : trimmed;
}

/** Validates local loopback listen address and port range. */
export function validateListenAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return translate('settings.validate.listenRequired');
  const match = /^127\.0\.0\.1:(\d+)$/.exec(trimmed);
  if (!match) return translate('settings.validate.listenLoopback');
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return translate('settings.validate.listenPortRange');
  }
  return null;
}

/** Validates integer runtime settings against optional min/max bounds. */
export function validateIntSetting(
  raw: string,
  min: number,
  max: number | null,
  label: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return translate('settings.validate.intRequired', { label });
  if (!/^\d+$/.test(trimmed)) return translate('settings.validate.intInteger', { label });
  const num = Number(trimmed);
  if (max !== null && (num < min || num > max)) {
    return translate('settings.validate.intRange', { label, min, max });
  }
  if (num < min) return translate('settings.validate.intMin', { label, min });
  return null;
}

/** Build filename for exported backup archive */
export function buildBackupFileName(): string {
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `zevan-backup-${yyyy}${mm}${dd}.json`;
}

/** Count total items across added, overwritten, and skipped backup diff lists */
export function countBackupBucketEntries(bucket: BackupDiffBucket): number {
  return bucket.added.length + bucket.overwritten.length + bucket.skipped.length;
}

/** Render diff details for a single backup import category */
export function renderDiffGroup(title: string, bucket: BackupDiffBucket) {
  const total = countBackupBucketEntries(bucket);
  return (
    <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[0.75rem] font-semibold text-foreground">{title}</span>
        <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] tabular-nums">
          <span className="rounded-[6px] bg-emerald-500/12 px-1.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
            {translate('settings.backup.diff.addedCount', { count: bucket.added.length })}
          </span>
          <span className="rounded-[6px] bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
            {translate('settings.backup.diff.overwrittenCount', {
              count: bucket.overwritten.length,
            })}
          </span>
          <span className="rounded-[6px] bg-secondary px-1.5 py-0.5 font-medium text-ink-2">
            {translate('settings.backup.diff.skippedCount', { count: bucket.skipped.length })}
          </span>
        </div>
      </div>

      {total === 0 ? (
        <div className="text-[0.71875rem] text-ink-3">
          {translate('settings.backup.diff.emptyBucket')}
        </div>
      ) : (
        <div className="space-y-1.5 text-[0.71875rem]">
          {bucket.added.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">
                {translate('settings.backup.diff.addedPrefix')}
              </span>
              {bucket.added.map((item) => (
                <span
                  key={`add-${item}`}
                  className="rounded-[6px] border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-emerald-700 dark:text-emerald-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.overwritten.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">
                {translate('settings.backup.diff.overwrittenPrefix')}
              </span>
              {bucket.overwritten.map((item) => (
                <span
                  key={`over-${item}`}
                  className="rounded-[6px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-amber-700 dark:text-amber-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.skipped.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">
                {translate('settings.backup.diff.skippedPrefix')}
              </span>
              {bucket.skipped.map((item) => (
                <span
                  key={`skip-${item}`}
                  className="rounded-[6px] border border-border bg-card px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-2"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
