import type { AppConfig, BackupDiffBucket } from '@/lib/api';
import { translate } from '@/lib/locale-store';

export interface RuntimeDraftValues {
  listen: string;
  retentionDays: string;
  recordPayloads: boolean;
  freezeSessionTools: boolean;
  onDemandToolDiscovery: boolean;
}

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

interface DiffBucketCountsLike {
  added: unknown[];
  overwritten: unknown[];
}

interface BackupImportSummarySource {
  global: DiffBucketCountsLike;
  projectUpstreams: DiffBucketCountsLike;
  projects: DiffBucketCountsLike;
  skills?: DiffBucketCountsLike | null;
}

/** Serialize a backup bundle object to JSON and trigger browser download */
export function downloadBackupJsonFile(bundle: unknown, fileName: string): void {
  const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Count changed services, projects, and skills from a backup import result */
export function summarizeBackupImportCounts(res: BackupImportSummarySource): {
  services: number;
  projects: number;
  skills: number;
} {
  return {
    services:
      res.global.added.length +
      res.global.overwritten.length +
      res.projectUpstreams.added.length +
      res.projectUpstreams.overwritten.length,
    projects: res.projects.added.length + res.projects.overwritten.length,
    skills: res.skills ? res.skills.added.length + res.skills.overwritten.length : 0,
  };
}

export interface BackupPreviewDiffLike<TBucket> {
  global: TBucket;
  projects: TBucket;
  projectUpstreams: TBucket;
  skills?: TBucket | null;
}

/** Build ordered diff groups for backup import preview including optional skill records */
export function buildBackupDiffEntries<TBucket>(
  preview: BackupPreviewDiffLike<TBucket>,
  labels: { global: string; projects: string; projectUpstreams: string; skills: string },
  projectUpstreamTotal: number,
  skillsTotal: number,
): Array<{ label: string; bucket: TBucket }> {
  const entries: Array<{ label: string; bucket: TBucket }> = [
    { label: labels.global, bucket: preview.global },
    { label: labels.projects, bucket: preview.projects },
  ];
  if (projectUpstreamTotal > 0) {
    entries.push({ label: labels.projectUpstreams, bucket: preview.projectUpstreams });
  }
  if (preview.skills && skillsTotal > 0) {
    entries.push({ label: labels.skills, bucket: preview.skills });
  }
  return entries;
}

/** Format export toast description with optional bundled skills count suffix */
export function formatBackupExportDesc(args: {
  plainDesc: string;
  redactedDesc: string;
  redact: boolean;
  skillsCount: number;
  skillsSuffix: string;
}): string {
  const base = args.redact ? args.redactedDesc : args.plainDesc;
  return args.skillsCount > 0 ? `${base}${args.skillsSuffix}` : base;
}

/** Execute backup export download flow and compute localized summary description */
export async function exportAndDownloadBackup(args: {
  redact: boolean;
  includeSkills: boolean;
  exporter: (opts: { redact: boolean; includeSkills: boolean }) => Promise<{
    skills?: { skills: unknown[] } | null;
  }>;
  buildDesc: (file: string, skillsCount: number) => string;
}): Promise<string> {
  const bundle = await args.exporter({
    redact: args.redact,
    includeSkills: args.includeSkills,
  });
  const fileName = buildBackupFileName();
  downloadBackupJsonFile(bundle, fileName);
  return args.buildDesc(fileName, bundle.skills?.skills.length ?? 0);
}

/** Persist a partial skills config update and return success status */
export async function saveSkillsPatchWithToast(args: {
  patch: Record<string, unknown>;
  persist: (
    merge: (current: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<unknown>;
  isMounted: () => boolean;
  onSuccess: () => void;
  showSaved: () => void;
  showFailed: (err: unknown) => void;
}): Promise<boolean> {
  try {
    await args.persist((current) => ({ ...current, ...args.patch }));
    if (!args.isMounted()) return false;
    args.showSaved();
    args.onSuccess();
    return true;
  } catch (err: unknown) {
    if (args.isMounted()) args.showFailed(err);
    return false;
  }
}

/** Render all populated backup import diff groups in display order */
export function renderBackupPreviewDiffGroups(
  preview: BackupPreviewDiffLike<Parameters<typeof renderDiffGroup>[1]>,
  labels: { global: string; projects: string; projectUpstreams: string; skills: string },
) {
  const projectUpstreamTotal = countBackupBucketEntries(preview.projectUpstreams);
  const skillsTotal = preview.skills ? countBackupBucketEntries(preview.skills) : 0;
  return buildBackupDiffEntries(preview, labels, projectUpstreamTotal, skillsTotal).map((item) =>
    renderDiffGroup(item.label, item.bucket),
  );
}

/** Render the merge/overwrite mode selector inside the backup import dialog */
export function BackupImportModeControl(args: {
  ariaLabel: string;
  importMode: 'merge' | 'overwrite';
  disabled: boolean;
  mergeLabel: string;
  overwriteLabel: string;
  mergeDesc: string;
  overwriteDesc: string;
  onSelect: (mode: 'merge' | 'overwrite') => void;
}) {
  return (
    <div className="space-y-1.5">
      <div
        role="radiogroup"
        aria-label={args.ariaLabel}
        className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5 dark:border-white/[0.11] dark:bg-[#0f1015]"
      >
        {(
          [
            ['merge', args.mergeLabel],
            ['overwrite', args.overwriteLabel],
          ] as const
        ).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={args.importMode === mode}
            disabled={args.disabled}
            onClick={() => args.onSelect(mode)}
            className={`rounded-[6px] px-3 py-1.5 text-[0.75rem] font-medium transition-colors cursor-pointer select-none ${
              args.importMode === mode
                ? 'bg-card text-foreground dark:bg-[#2a2e39] dark:text-[#f4f5f7]'
                : 'text-ink-2 hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="text-[0.71875rem] text-ink-3">
        {args.importMode === 'merge' ? args.mergeDesc : args.overwriteDesc}
      </div>
    </div>
  );
}

/** Render the redacted placeholder warning banner for backup import preview */
export function renderBackupRedactedNotice(args: {
  icon: ReturnType<typeof renderDiffGroup>;
  prefix: string;
  suffix: string;
}) {
  return (
    <div className="flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.75rem] leading-relaxed text-amber-800 dark:text-amber-200">
      {args.icon}
      <span>
        {args.prefix}
        <code className="rounded-[6px] bg-amber-500/15 px-1 py-0.5 font-mono text-[0.6875rem]">
          &lt;REDACTED&gt;
        </code>
        {args.suffix}
      </span>
    </div>
  );
}
