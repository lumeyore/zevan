import {
  apiRequest,
  type BackupImportResult,
  type BackupMode,
  type ClearCallsResult,
} from '@/lib/api';
import type * as G from '@/lib/generated';
import {
  type CliPathStatus,
  getCliPathStatus,
  installCliToPath,
  uninstallCliFromPath,
} from '@/lib/tauri';

export type {
  GithubBackupConfig,
  RemoteBackupProvider,
  RemoteBackupSchedule,
  RemoteBackupUploadResult,
  RemoteSnapshotInfo,
  RemoteSyncStatus,
  RemoteSyncTrigger,
  S3BackupConfig,
  SkippedBackupSkill,
  UpdateRemoteBackupConfigPayload,
  WebdavBackupConfig,
} from '@/lib/generated';

export type { CliPathStatus };
export { getCliPathStatus, installCliToPath, uninstallCliFromPath };

export interface CliSkillTargetInfo {
  targetId: string;
  displayName: string;
  path: string;
}

export interface CliSkillStatus {
  skillId: string;
  installedInLibrary: boolean;
  installedInUniversal: boolean;
  libraryPath: string | null;
  universalPath: string | null;
  installedVersion: string | null;
  builtinVersion: string;
  upToDate: boolean;
  installedTargets?: CliSkillTargetInfo[];
  missingDedicatedTargets?: CliSkillTargetInfo[];
}

export type AutoSyncDebounceMinutes = 2 | 5 | 15;
export type RemoteScheduleKind = G.RemoteBackupScheduleKind;
export type ScheduleIntervalHours = 6 | 12 | 24;

export const REMOTE_BACKUP_MIN_UPLOAD_MB = 50;
export const REMOTE_BACKUP_MAX_UPLOAD_MB = 512;
export const REMOTE_BACKUP_DEFAULT_UPLOAD_MB = 128;
export const GITHUB_BACKUP_WARN_THRESHOLD_MB = 95;

type RemoteBackupConfigViewOverrideKeys =
  | 'maxUploadMb'
  | 'autoSyncEnabled'
  | 'autoSyncDebounceMinutes'
  | 'scheduleEnabled'
  | 'scheduleKind'
  | 'scheduleTime'
  | 'scheduleWeekday'
  | 'scheduleIntervalHours'
  | 'lastSyncAt'
  | 'lastSyncTrigger'
  | 'lastSyncStatus'
  | 'lastSyncError'
  | 'nextScheduledAt'
  | 'pendingAutoSyncAt';

export type RemoteBackupConfigView = Omit<
  G.RemoteBackupConfigView,
  RemoteBackupConfigViewOverrideKeys
> & {
  maxUploadMb?: number;
  autoSyncEnabled?: boolean;
  autoSyncDebounceMinutes?: AutoSyncDebounceMinutes;
  scheduleEnabled?: boolean;
  scheduleKind?: RemoteScheduleKind;
  scheduleTime?: string;
  scheduleWeekday?: number;
  scheduleIntervalHours?: ScheduleIntervalHours;
  lastSyncAt?: number | string | null;
  lastSyncTrigger?: G.RemoteSyncTrigger | null;
  lastSyncStatus?: G.RemoteSyncStatus | null;
  lastSyncError?: string | null;
  nextScheduledAt?: number | string | null;
  pendingAutoSyncAt?: number | string | null;
};

export interface RemoteBackupTestResult {
  ok: boolean;
  provider: G.RemoteBackupProvider;
  message: string;
  snapshotCount: number;
}

export interface RemoteSnapshotsListResponse {
  provider: G.RemoteBackupProvider;
  snapshots: G.RemoteSnapshotInfo[];
}

export interface RemoteBackupUploadPayload {
  includeSkills?: boolean;
  encrypt?: boolean;
  redactSecrets?: boolean;
  passphrase?: string;
}

export interface RemoteBackupRestorePayload {
  name: string;
  mode?: BackupMode;
  passphrase?: string;
}

export interface RemoteBackupRestoreResult {
  ok: boolean;
  snapshotName: string;
  emergencyBackupPath: string;
  importResult: BackupImportResult;
}

export interface RemoteBackupDeleteResult {
  ok: boolean;
  name: string;
}

export interface RemoteBackupFormDraft {
  provider: G.RemoteBackupProvider;
  schedule: G.RemoteBackupSchedule;
  keepCount: number;
  includeSkills: boolean;
  encrypt: boolean;
  redactSecrets: boolean;
  maxUploadMb: number;
  skipSkillOverMb: number | null;
  autoSyncEnabled: boolean;
  autoSyncDebounceMinutes: AutoSyncDebounceMinutes;
  scheduleEnabled: boolean;
  scheduleKind: RemoteScheduleKind;
  scheduleTime: string;
  scheduleWeekday: number;
  scheduleIntervalHours: ScheduleIntervalHours;
  webdav: G.WebdavBackupConfig;
  s3: G.S3BackupConfig;
  githubRepoSlug: string;
  githubBranch: string;
  githubPath: string;
  passwordInput: string;
  clearPassword: boolean;
  secretKeyInput: string;
  clearSecretKey: boolean;
  tokenInput: string;
  clearToken: boolean;
  passphraseInput: string;
  clearPassphrase: boolean;
}

export interface RemoteBackupPolicyPatch {
  enabled?: boolean;
  schedule?: G.RemoteBackupSchedule;
  keepCount?: number;
  maxUploadMb?: number;
  skipSkillOverMb?: number | null;
  autoSyncEnabled?: boolean;
  autoSyncDebounceMinutes?: AutoSyncDebounceMinutes;
  scheduleEnabled?: boolean;
  scheduleKind?: RemoteScheduleKind;
  scheduleTime?: string;
  scheduleWeekday?: number;
  scheduleIntervalHours?: ScheduleIntervalHours;
}

/** Clamp remote backup upload limit into the supported 50..=512 MB range */
export function clampRemoteBackupUploadMb(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.min(
      REMOTE_BACKUP_MAX_UPLOAD_MB,
      Math.max(REMOTE_BACKUP_MIN_UPLOAD_MB, Math.round(val)),
    );
  }
  return REMOTE_BACKUP_DEFAULT_UPLOAD_MB;
}

function normalizeSkipSkillOverMb(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const rounded = Math.round(val);
  if (rounded <= 0) return null;
  return Math.min(REMOTE_BACKUP_MAX_UPLOAD_MB, rounded);
}

function normalizeDebounceMinutes(val: unknown): AutoSyncDebounceMinutes {
  return val === 2 || val === 5 || val === 15 ? val : 5;
}

function normalizeIntervalHours(val: unknown): ScheduleIntervalHours {
  return val === 6 || val === 12 || val === 24 ? val : 12;
}

function normalizeScheduleKind(
  val: unknown,
  legacySchedule?: G.RemoteBackupSchedule,
): RemoteScheduleKind {
  if (val === 'daily' || val === 'weekly' || val === 'interval') return val;
  if (legacySchedule === 'weekly' || legacySchedule === 'interval') return legacySchedule;
  return 'daily';
}

function normalizeScheduleTime(val: unknown): string {
  return typeof val === 'string' && /^\d{2}:\d{2}$/.test(val.trim()) ? val.trim() : '02:00';
}

function normalizeWeekday(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const rounded = Math.round(val);
    if (rounded >= 1 && rounded <= 7) return rounded;
  }
  return 7;
}

function deriveLegacySchedule(
  scheduleEnabled: boolean,
  scheduleKind: RemoteScheduleKind,
): G.RemoteBackupSchedule {
  if (!scheduleEnabled) return 'off';
  return scheduleKind;
}

/** Fill safe defaults for newly introduced auto-sync and schedule fields on older responses */
export function normalizeRemoteBackupConfig(
  raw: Partial<RemoteBackupConfigView> | null | undefined,
): RemoteBackupConfigView {
  const defaults = createDefaultRemoteBackupConfig();
  if (!raw) return defaults;
  const legacySchedule: G.RemoteBackupSchedule =
    raw.schedule === 'daily' ||
    raw.schedule === 'weekly' ||
    raw.schedule === 'interval' ||
    raw.schedule === 'off'
      ? raw.schedule
      : defaults.schedule;
  const scheduleEnabled = raw.scheduleEnabled ?? legacySchedule !== 'off';
  const scheduleKind = normalizeScheduleKind(raw.scheduleKind, legacySchedule);
  return {
    ...defaults,
    ...raw,
    schedule: legacySchedule,
    maxUploadMb: clampRemoteBackupUploadMb(raw.maxUploadMb),
    skipSkillOverMb: normalizeSkipSkillOverMb(raw.skipSkillOverMb),
    autoSyncEnabled: raw.autoSyncEnabled ?? false,
    autoSyncDebounceMinutes: normalizeDebounceMinutes(raw.autoSyncDebounceMinutes),
    scheduleEnabled,
    scheduleKind,
    scheduleTime: normalizeScheduleTime(raw.scheduleTime),
    scheduleWeekday: normalizeWeekday(raw.scheduleWeekday),
    scheduleIntervalHours: normalizeIntervalHours(raw.scheduleIntervalHours),
    webdav: { ...defaults.webdav, ...(raw.webdav ?? {}) },
    s3: { ...defaults.s3, ...(raw.s3 ?? {}) },
    github: { ...defaults.github, ...(raw.github ?? {}) },
  };
}

export function createDefaultRemoteBackupConfig(): RemoteBackupConfigView {
  return {
    enabled: false,
    provider: 'webdav',
    schedule: 'off',
    keepCount: 10,
    includeSkills: false,
    encrypt: true,
    redactSecrets: true,
    maxUploadMb: REMOTE_BACKUP_DEFAULT_UPLOAD_MB,
    skipSkillOverMb: null,
    autoSyncEnabled: false,
    autoSyncDebounceMinutes: 5,
    scheduleEnabled: false,
    scheduleKind: 'daily',
    scheduleTime: '02:00',
    scheduleWeekday: 7,
    scheduleIntervalHours: 12,
    webdav: { url: '', username: '', basePath: '/zevan-backups' },
    s3: {
      endpoint: '',
      region: 'auto',
      bucket: '',
      prefix: 'zevan-backups/',
      accessKeyId: '',
      pathStyle: false,
    },
    github: { owner: '', repo: '', branch: 'main', path: 'zevan-backups' },
    lastBackupAt: null,
    lastBackupError: null,
    lastSyncAt: null,
    lastSyncTrigger: null,
    lastSyncStatus: 'idle',
    lastSyncError: null,
    nextScheduledAt: null,
    pendingAutoSyncAt: null,
    hasPassword: false,
    hasSecretKey: false,
    hasToken: false,
    hasPassphrase: false,
  };
}

/** Format GitHub owner and repo into a single owner/repo slug */
export function formatGithubRepoSlug(github: G.GithubBackupConfig): string {
  const owner = github.owner.trim();
  const repo = github.repo.trim();
  if (!owner && !repo) return '';
  if (!repo) return owner;
  if (!owner) return repo;
  return `${owner}/${repo}`;
}

/** Parse owner/repo slug into separate owner and repo fields */
export function parseGithubRepoSlug(raw: string): { owner: string; repo: string } {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return { owner: '', repo: '' };
  const parts = cleaned
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return { owner: parts[0] ?? '', repo: '' };
  return { owner: parts[0], repo: parts[1] };
}

/** Check whether remote backup is enabled and active provider has minimum connection fields */
export function isRemoteBackupConfigured(cfg: RemoteBackupConfigView | null): boolean {
  if (!cfg?.enabled) return false;
  if (cfg.provider === 'webdav') return cfg.webdav.url.trim().length > 0;
  if (cfg.provider === 's3') {
    return cfg.s3.endpoint.trim().length > 0 && cfg.s3.bucket.trim().length > 0;
  }
  return cfg.github.owner.trim().length > 0 && cfg.github.repo.trim().length > 0;
}

/** Build a compact one-line summary for the active remote backup endpoint */
export function formatRemoteEndpointSummary(cfg: RemoteBackupConfigView): string {
  if (cfg.provider === 'webdav') {
    const base = cfg.webdav.url.trim().replace(/\/+$/, '');
    const path = cfg.webdav.basePath.trim();
    if (!base) return '';
    return path ? `${base}/${path.replace(/^\/+/, '')}` : base;
  }
  if (cfg.provider === 's3') {
    const bucket = cfg.s3.bucket.trim();
    const prefix = cfg.s3.prefix.trim().replace(/^\/+/, '');
    if (!bucket) return cfg.s3.endpoint.trim();
    return prefix ? `s3://${bucket}/${prefix}` : `s3://${bucket}`;
  }
  const slug = formatGithubRepoSlug(cfg.github);
  if (!slug) return '';
  const branch = cfg.github.branch.trim() || 'main';
  return `github.com/${slug} (${branch})`;
}

/** Convert server remote backup config view into editable form draft state */
export function toRemoteBackupFormDraft(cfg: RemoteBackupConfigView): RemoteBackupFormDraft {
  const norm = normalizeRemoteBackupConfig(cfg);
  return {
    provider: norm.provider,
    schedule: norm.schedule,
    keepCount: norm.keepCount,
    includeSkills: norm.includeSkills,
    encrypt: norm.encrypt,
    redactSecrets: norm.redactSecrets,
    maxUploadMb: clampRemoteBackupUploadMb(norm.maxUploadMb),
    skipSkillOverMb: normalizeSkipSkillOverMb(norm.skipSkillOverMb),
    autoSyncEnabled: norm.autoSyncEnabled ?? false,
    autoSyncDebounceMinutes: norm.autoSyncDebounceMinutes ?? 5,
    scheduleEnabled: norm.scheduleEnabled ?? false,
    scheduleKind: norm.scheduleKind ?? 'daily',
    scheduleTime: norm.scheduleTime ?? '02:00',
    scheduleWeekday: norm.scheduleWeekday ?? 7,
    scheduleIntervalHours: norm.scheduleIntervalHours ?? 12,
    webdav: { ...norm.webdav },
    s3: { ...norm.s3 },
    githubRepoSlug: formatGithubRepoSlug(norm.github),
    githubBranch: norm.github.branch || 'main',
    githubPath: norm.github.path || 'zevan-backups',
    passwordInput: '',
    clearPassword: false,
    secretKeyInput: '',
    clearSecretKey: false,
    tokenInput: '',
    clearToken: false,
    passphraseInput: '',
    clearPassphrase: false,
  };
}

/** Resolve write-only secret patch: omit when unchanged, empty string only when explicitly cleared */
function resolveSecretPatch(input: string, clearFlag: boolean): string | undefined {
  if (input.length > 0) return input;
  if (clearFlag) return '';
  return undefined;
}

/** Build PUT /api/v1/backup/remote/config payload preserving untouched secrets */
export function buildRemoteBackupUpdatePayload(
  draft: RemoteBackupFormDraft,
  enabled: boolean,
): G.UpdateRemoteBackupConfigPayload {
  const parsedGithub = parseGithubRepoSlug(draft.githubRepoSlug);
  const scheduleKind = normalizeScheduleKind(draft.scheduleKind, draft.schedule);
  const scheduleEnabled = draft.scheduleEnabled;
  const payload: G.UpdateRemoteBackupConfigPayload = {
    enabled,
    provider: draft.provider,
    schedule: deriveLegacySchedule(scheduleEnabled, scheduleKind),
    keepCount: draft.keepCount,
    includeSkills: draft.includeSkills,
    encrypt: draft.encrypt,
    redactSecrets: draft.redactSecrets,
    maxUploadMb: clampRemoteBackupUploadMb(draft.maxUploadMb),
    skipSkillOverMb: normalizeSkipSkillOverMb(draft.skipSkillOverMb) ?? 0,
    autoSyncEnabled: draft.autoSyncEnabled,
    autoSyncDebounceMinutes: normalizeDebounceMinutes(draft.autoSyncDebounceMinutes),
    scheduleEnabled,
    scheduleKind,
    scheduleTime: normalizeScheduleTime(draft.scheduleTime),
    scheduleWeekday: normalizeWeekday(draft.scheduleWeekday),
    scheduleIntervalHours: normalizeIntervalHours(draft.scheduleIntervalHours),
    webdav: {
      url: draft.webdav.url.trim(),
      username: draft.webdav.username.trim(),
      basePath: draft.webdav.basePath.trim() || '/zevan-backups',
    },
    s3: {
      endpoint: draft.s3.endpoint.trim(),
      region: draft.s3.region.trim() || 'auto',
      bucket: draft.s3.bucket.trim(),
      prefix: draft.s3.prefix.trim(),
      accessKeyId: draft.s3.accessKeyId.trim(),
      pathStyle: draft.s3.pathStyle,
    },
    github: {
      owner: parsedGithub.owner,
      repo: parsedGithub.repo,
      branch: draft.githubBranch.trim() || 'main',
      path: draft.githubPath.trim(),
    },
  };

  const password = resolveSecretPatch(draft.passwordInput, draft.clearPassword);
  if (password !== undefined) payload.password = password;
  const secretKey = resolveSecretPatch(draft.secretKeyInput, draft.clearSecretKey);
  if (secretKey !== undefined) payload.secretKey = secretKey;
  const token = resolveSecretPatch(draft.tokenInput, draft.clearToken);
  if (token !== undefined) payload.token = token;
  const passphrase = resolveSecretPatch(draft.passphraseInput, draft.clearPassphrase);
  if (passphrase !== undefined) payload.passphrase = passphrase;

  return payload;
}

/** Build policy-only update payload without touching any stored secrets */
export function buildRemotePolicyUpdatePayload(
  cfg: RemoteBackupConfigView,
  patch: RemoteBackupPolicyPatch,
): G.UpdateRemoteBackupConfigPayload {
  const norm = normalizeRemoteBackupConfig(cfg);
  const nextScheduleEnabled =
    patch.scheduleEnabled ??
    (patch.schedule !== undefined ? patch.schedule !== 'off' : (norm.scheduleEnabled ?? false));
  const nextScheduleKind =
    patch.scheduleKind ??
    (patch.schedule === 'weekly' || patch.schedule === 'interval' || patch.schedule === 'daily'
      ? patch.schedule
      : (norm.scheduleKind ?? 'daily'));
  const legacySchedule =
    patch.schedule ?? deriveLegacySchedule(nextScheduleEnabled, nextScheduleKind);

  return {
    enabled: patch.enabled ?? norm.enabled,
    provider: norm.provider,
    schedule: legacySchedule,
    keepCount: patch.keepCount ?? norm.keepCount,
    includeSkills: norm.includeSkills,
    encrypt: norm.encrypt,
    redactSecrets: norm.redactSecrets,
    maxUploadMb: clampRemoteBackupUploadMb(patch.maxUploadMb ?? norm.maxUploadMb),
    skipSkillOverMb:
      normalizeSkipSkillOverMb(
        patch.skipSkillOverMb !== undefined ? patch.skipSkillOverMb : norm.skipSkillOverMb,
      ) ?? 0,
    autoSyncEnabled: patch.autoSyncEnabled ?? norm.autoSyncEnabled ?? false,
    autoSyncDebounceMinutes: normalizeDebounceMinutes(
      patch.autoSyncDebounceMinutes ?? norm.autoSyncDebounceMinutes,
    ),
    scheduleEnabled: nextScheduleEnabled,
    scheduleKind: nextScheduleKind,
    scheduleTime: normalizeScheduleTime(patch.scheduleTime ?? norm.scheduleTime),
    scheduleWeekday: normalizeWeekday(patch.scheduleWeekday ?? norm.scheduleWeekday),
    scheduleIntervalHours: normalizeIntervalHours(
      patch.scheduleIntervalHours ?? norm.scheduleIntervalHours,
    ),
    webdav: { ...norm.webdav },
    s3: { ...norm.s3 },
    github: { ...norm.github },
  };
}

/** Format epoch seconds, epoch ms, or ISO timestamp into concise local YYYY-MM-DD HH:mm */
export function formatSyncTimestamp(value?: number | string | null): string | null {
  if (value === null || value === undefined || value === '') return null;
  let date: Date;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else {
    date = new Date(value);
  }
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Format snapshot byte size cleanly in B / KB / MB / GB */
export function formatSnapshotBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/** Format ISO snapshot timestamp into concise local YYYY-MM-DD HH:mm */
export function formatSnapshotTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Fetch built-in zevan-cli skill installation status */
export function getCliSkillStatus(): Promise<CliSkillStatus> {
  return apiRequest<CliSkillStatus>('/cli/status');
}

/** Install or update the built-in zevan-cli skill across the universal directory and detected dedicated clients */
export function installCliSkill(): Promise<CliSkillStatus> {
  return apiRequest<CliSkillStatus>('/cli/install-skill', { method: 'POST' });
}

/** Fetch redacted remote backup configuration and secret presence flags */
export async function getRemoteBackupConfig(): Promise<RemoteBackupConfigView> {
  const raw = await apiRequest<Partial<RemoteBackupConfigView>>('/backup/remote/config');
  return normalizeRemoteBackupConfig(raw);
}

/** Save remote backup configuration and optional write-only secret patches */
export async function updateRemoteBackupConfig(
  payload: G.UpdateRemoteBackupConfigPayload,
): Promise<RemoteBackupConfigView> {
  const raw = await apiRequest<Partial<RemoteBackupConfigView>>('/backup/remote/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return normalizeRemoteBackupConfig(raw);
}

/** Test connectivity against an optional draft payload without persisting it first */
export function testRemoteBackupConnection(
  payload?: G.UpdateRemoteBackupConfigPayload,
): Promise<RemoteBackupTestResult> {
  return apiRequest<RemoteBackupTestResult>('/backup/remote/test', {
    method: 'POST',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

/** List remote snapshots from the active provider */
export function listRemoteSnapshots(): Promise<RemoteSnapshotsListResponse> {
  return apiRequest<RemoteSnapshotsListResponse>('/backup/remote/snapshots');
}

/** Upload a new remote snapshot to the active provider */
export function uploadRemoteSnapshot(
  payload?: RemoteBackupUploadPayload,
): Promise<G.RemoteBackupUploadResult> {
  return apiRequest<G.RemoteBackupUploadResult>('/backup/remote/upload', {
    method: 'POST',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

/** Restore a remote snapshot after writing a local emergency backup */
export function restoreRemoteSnapshot(
  payload: RemoteBackupRestorePayload,
): Promise<RemoteBackupRestoreResult> {
  return apiRequest<RemoteBackupRestoreResult>('/backup/remote/restore', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** Delete a remote snapshot by filename */
export function deleteRemoteSnapshot(name: string): Promise<RemoteBackupDeleteResult> {
  return apiRequest<RemoteBackupDeleteResult>(
    `/backup/remote/snapshots/${encodeURIComponent(name)}`,
    { method: 'DELETE' },
  );
}

/** Clear local call logs, passing resetStats=true only when explicitly opted in */
export function clearSettingsCallLogs(resetStats: boolean): Promise<ClearCallsResult> {
  const qs = resetStats ? '?resetStats=true' : '';
  return apiRequest<ClearCallsResult>(`/calls${qs}`, { method: 'DELETE' });
}
