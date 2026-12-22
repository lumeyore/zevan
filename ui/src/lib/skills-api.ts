import { apiRequest, sendJson } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import type * as G from '@/lib/generated';
import { normalizeStoredSkillGroupKey } from '@/lib/skill-repo-groups';
import {
  openSkillPath as desktopOpenSkillPath,
  pickSkillArchive as desktopPickSkillArchive,
  revealDirectory as desktopRevealDirectory,
  isTauriDesktop,
  pickProjectDirectory,
} from '@/lib/tauri';
import { appToast } from '@/lib/toast';

export type {
  AdoptGroupActionDto,
  AdoptSeparateItemDto,
  AdoptSkillsPayload,
  AdoptSkillsResponse,
  BackupBundle,
  BackupDiffBucket,
  BatchDeleteSkillsPayload,
  BatchInstallSharedPayload,
  BatchInstallSharedResponse,
  BatchUpdateSkillTagsPayload,
  CheckSkillUpdatesResponse,
  ClientInstalledViewDto,
  CommitSkillImportPayload,
  CommitSkillImportResponse,
  CommitSkillSelectionDto,
  CompareSkillDriftPayload,
  CreateBlankSkillPayload,
  DeleteSkillFileResponse,
  DriftResolutionDto,
  InspectArchiveSkillPayload,
  InspectGitSkillPayload,
  InspectLocalSkillPayload,
  InstalledClientsOverviewResponse,
  InstallSkillPayload,
  InstallSkillResponse,
  MigrateSkillToSharedPayload,
  MigrateSkillToSharedResponse,
  MigrateToSharedOutcome,
  ProjectSkillsResponse,
  PullSkillUpdateResponse,
  RemoveUnmanagedSkillPayload,
  RenameSkillTagPayload,
  ResolveSkillDriftPayload,
  ResolveSkillDriftResponse,
  RestoreSkillVersionResponse,
  SaveSkillFilePayload,
  SaveSkillFileResponse,
  ScanConflictVariantDto,
  ScannedInstalledEntryDto,
  ScannedSkillGroupDto,
  ScanSkillsResponse,
  SetSkillGroupNotePayload,
  SetSkillGroupNoteResponse,
  SetSkillTagsPayload,
  SkillBackupRecord,
  SkillClientDto,
  SkillClientsResponse,
  SkillDetailResponse,
  SkillDriftDiffResponse,
  SkillFileContentDto,
  SkillFileDiffDto,
  SkillFileNodeDto,
  SkillImportCandidateDto,
  SkillImportInspectionDto,
  SkillInstallConflictDto,
  SkillInstallDto,
  SkillInstallMode,
  SkillScopeConflictDto,
  SkillSecurityWarningDto,
  SkillSummaryDto,
  SkillsBackupBundle,
  SkillsConfig,
  SkillsListResponse,
  SkillTagDto,
  SkillTagsListResponse,
  SkillTagWithCountDto,
  SkillUpdateStatusDto,
  SkillVersionDiffResponse,
  SkillVersionDto,
  SyncAllStalePayload,
  SyncStaleSkillsResponse,
  ToggleAllClientsPayload,
  ToggleAllClientsResponse,
  UninstallSkillPayload,
  UnmanagedFilesResponse,
  UnmanagedSkillLocationDto,
  UpdateSkillMetaPayload,
  UpsertSkillClientOverridePayload,
} from '@/lib/generated';
export * from '@/lib/skills-v030-api';
export { isTauriDesktop };

/** Input accepted by `createBlankSkill` with defaults applied to optional fields. */
export type CreateBlankSkillInput = Omit<G.CreateBlankSkillPayload, 'description' | 'tags'> & {
  description?: string;
  tags?: string[];
};

/** Input accepted by `saveSkillFile` with `createOnly` defaulting to `false`. */
export type SaveSkillFileInput = Omit<G.SaveSkillFilePayload, 'createOnly'> & {
  createOnly?: boolean;
};

/** Input accepted by `installSkill` with `forceOverwrite` defaulting to `false`. */
export type InstallSkillInput = Omit<G.InstallSkillPayload, 'forceOverwrite'> & {
  forceOverwrite?: boolean;
};

/** Input accepted by `batchInstallSkillsShared` with `forceOverwrite` defaulting to `false`. */
export type BatchInstallSharedInput = Omit<G.BatchInstallSharedPayload, 'forceOverwrite'> & {
  forceOverwrite?: boolean;
};

/** Input accepted by `batchUpdateSkillTags` with `addTags`/`removeTags` defaulting to empty arrays. */
export type BatchUpdateSkillTagsInput = Omit<
  G.BatchUpdateSkillTagsPayload,
  'addTags' | 'removeTags'
> & {
  addTags?: string[];
  removeTags?: string[];
};

/** Selection item accepted by `commitSkillImport` with `extraTags` defaulting to empty array. */
export type CommitSkillSelectionInput = Omit<G.CommitSkillSelectionDto, 'extraTags'> & {
  extraTags?: string[];
};

/** Input accepted by `commitSkillImport`. */
export interface CommitSkillImportInput {
  stagingId: string;
  selections: CommitSkillSelectionInput[];
}

/** Input accepted by `upsertSkillClientOverride` with `resetToDefault` defaulting to `false`. */
export type UpsertSkillClientOverrideInput = Omit<
  G.UpsertSkillClientOverridePayload,
  'resetToDefault'
> & {
  resetToDefault?: boolean;
};

/** Options accepted by `exportBackupWithSkills`. */
export interface ExportBackupWithSkillsOptions {
  redact?: boolean;
  includeSkills?: boolean;
}

/** Request payload accepted by `PUT /api/v1/skills/unmanaged/file`. */
export interface WriteExternalSkillFilePayload {
  dir: string;
  path: string;
  content: string;
}

/** Canonical `GET /api/v1/skills` payload including skill group notes */
export type SkillsListResponseWithGroupNotes = G.SkillsListResponse;

/** Response payload for `PUT /api/v1/skills/group-notes` */
export type PutSkillGroupNoteResponse = G.SetSkillGroupNoteResponse;

let cachedSkillGroupNotes: Record<string, string> = {};
let hasLoadedSkillGroupNotes = false;
const skillGroupNoteListeners = new Set<() => void>();

function notifySkillGroupNoteListeners(): void {
  for (const listener of skillGroupNoteListeners) listener();
}

function normalizeSkillGroupNotesMap(raw?: Record<string, string> | null): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!raw) return normalized;
  for (const [key, value] of Object.entries(raw)) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) continue;
    normalized[normalizeStoredSkillGroupKey(key)] = trimmed;
  }
  return normalized;
}

let noteEpoch = 0;

/** Replaces the shared in-memory skill group notes snapshot and notifies subscribers */
export function syncSkillGroupNotesCache(raw?: Record<string, string> | null): void {
  noteEpoch++;
  cachedSkillGroupNotes = normalizeSkillGroupNotesMap(raw);
  hasLoadedSkillGroupNotes = true;
  notifySkillGroupNoteListeners();
}

/** Clears the shared in-memory skill group notes cache */
export function resetSkillGroupNotesCache(): void {
  noteEpoch++;
  cachedSkillGroupNotes = {};
  hasLoadedSkillGroupNotes = false;
  notifySkillGroupNoteListeners();
}

/** Returns the latest shared skill group notes snapshot */
export function getCachedSkillGroupNotes(): Readonly<Record<string, string>> {
  return cachedSkillGroupNotes;
}

/** Reports whether the shared skill group notes cache has been populated */
export function hasCachedSkillGroupNotes(): boolean {
  return hasLoadedSkillGroupNotes;
}

/** Subscribes a listener to shared skill group notes changes */
export function subscribeSkillGroupNotes(listener: () => void): () => void {
  skillGroupNoteListeners.add(listener);
  return () => {
    skillGroupNoteListeners.delete(listener);
  };
}

function skillPath(skillId: string, suffix = ''): string {
  return `/skills/${encodeURIComponent(skillId)}${suffix}`;
}

/** List all central library skills, tags, group notes, and resolved client/shared directory targets */
export async function listSkills(isCurrent?: () => boolean): Promise<G.SkillsListResponse> {
  const epoch = ++noteEpoch;
  const res = await apiRequest<G.SkillsListResponse>('/skills');
  if (epoch === noteEpoch && (isCurrent?.() ?? true) && res && typeof res === 'object') {
    syncSkillGroupNotesCache(res.groupNotes ?? {});
  }
  return res;
}

/** Save or clear a local-only note for one canonical skill group key */
export async function putSkillGroupNote(
  groupKey: string,
  note: string | null,
): Promise<G.SetSkillGroupNoteResponse> {
  const canonicalKey = normalizeStoredSkillGroupKey(groupKey);
  const trimmed = note?.trim() ? note.trim() : null;
  const res = await sendJson<G.SetSkillGroupNoteResponse>('/skills/group-notes', 'PUT', {
    groupKey: canonicalKey,
    note: trimmed,
  } satisfies G.SetSkillGroupNotePayload);
  if (res && typeof res === 'object' && res.groupNotes) {
    syncSkillGroupNotesCache(res.groupNotes);
  } else {
    const next = { ...cachedSkillGroupNotes };
    if (trimmed) next[canonicalKey] = trimmed;
    else delete next[canonicalKey];
    syncSkillGroupNotesCache(next);
  }
  return res;
}

/** Fetch full metadata, file tree, and historical versions for one library skill. */
export function fetchSkillDetail(skillId: string): Promise<G.SkillDetailResponse> {
  return apiRequest<G.SkillDetailResponse>(skillPath(skillId));
}

/** Create a blank skill directory with starter `SKILL.md` in the central library. */
export function createBlankSkill(payload: CreateBlankSkillInput): Promise<G.SkillSummaryDto> {
  return sendJson<G.SkillSummaryDto>('/skills/blank', 'POST', {
    ...payload,
    description: payload.description ?? '',
    tags: payload.tags ?? [],
  } satisfies G.CreateBlankSkillPayload);
}

/** Update display name, variant note, or description in SQLite without rewriting disk files. */
export function updateSkillMeta(
  skillId: string,
  payload: G.UpdateSkillMetaPayload,
): Promise<G.SkillSummaryDto> {
  return sendJson<G.SkillSummaryDto>(skillPath(skillId), 'PUT', payload);
}

/** Delete a library skill and remove all managed links, copies, and `.git/info/exclude` entries. */
export function deleteSkill(skillId: string): Promise<G.OkResponse> {
  return apiRequest<G.OkResponse>(skillPath(skillId), { method: 'DELETE' });
}

/** Batch delete multiple library skills and clean up their managed targets. */
export function batchDeleteSkills(payload: G.BatchDeleteSkillsPayload): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/skills/batch-delete', 'POST', payload);
}

/** Batch install multiple selected library skills into the shared `~/.agents/skills` directory. */
export function batchInstallSkillsShared(
  payload: BatchInstallSharedInput,
): Promise<G.BatchInstallSharedResponse> {
  return sendJson<G.BatchInstallSharedResponse>('/skills/batch-install-shared', 'POST', {
    ...payload,
    forceOverwrite: payload.forceOverwrite ?? false,
  } satisfies G.BatchInstallSharedPayload);
}

/** Read a single file inside a library skill directory with strict containment validation. */
export function readSkillFile(
  skillId: string,
  path: string,
): Promise<G.SaveSkillFileResponse['file']> {
  const qs = new URLSearchParams({ path });
  return apiRequest<G.SaveSkillFileResponse['file']>(
    skillPath(skillId, `/files/read?${qs.toString()}`),
  );
}

/** Write or create a file inside a library skill directory and record an `edit` snapshot. */
export function saveSkillFile(
  skillId: string,
  payload: SaveSkillFileInput,
): Promise<G.SaveSkillFileResponse> {
  return sendJson<G.SaveSkillFileResponse>(skillPath(skillId, '/files'), 'PUT', {
    ...payload,
    createOnly: payload.createOnly ?? false,
  } satisfies G.SaveSkillFilePayload);
}

/** Create a brand-new file inside a library skill directory, failing if it already exists. */
export function createSkillFile(
  skillId: string,
  path: string,
  content = '',
): Promise<G.SaveSkillFileResponse> {
  return saveSkillFile(skillId, { path, content, createOnly: true });
}

/** Delete a non-root file inside a library skill directory and record an `edit` snapshot. */
export function deleteSkillFile(skillId: string, path: string): Promise<G.DeleteSkillFileResponse> {
  const qs = new URLSearchParams({ path });
  return apiRequest<G.DeleteSkillFileResponse>(skillPath(skillId, `/files?${qs.toString()}`), {
    method: 'DELETE',
  });
}

/** Install a library skill into shared, client, or registered project target. */
export function installSkill(
  skillId: string,
  payload: InstallSkillInput,
): Promise<G.InstallSkillResponse> {
  return sendJson<G.InstallSkillResponse>(skillPath(skillId, '/install'), 'POST', {
    ...payload,
    forceOverwrite: payload.forceOverwrite ?? false,
  } satisfies G.InstallSkillPayload);
}

/** Remove a tracked skill installation without deleting the central library skill files. */
export function uninstallSkill(
  skillId: string,
  payload: G.UninstallSkillPayload,
): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>(skillPath(skillId, '/uninstall'), 'POST', payload);
}

/** Toggle installation across the shared directory and clients that do not read shared dir. */
export function toggleAllSkillClients(
  skillId: string,
  payload: G.ToggleAllClientsPayload,
): Promise<G.ToggleAllClientsResponse> {
  return sendJson<G.ToggleAllClientsResponse>(skillPath(skillId, '/install-all'), 'POST', payload);
}

/** Sync all stale independent-copy installations for one skill or across the entire library. */
export function syncStaleSkills(
  payload: G.SyncAllStalePayload = {},
): Promise<G.SyncStaleSkillsResponse> {
  return sendJson<G.SyncStaleSkillsResponse>('/skills/sync-stale', 'POST', payload);
}

/** Repair a broken managed symlink/junction installation by its install record ID. */
export function repairSkillInstall(installId: string): Promise<G.InstallSkillResponse> {
  return sendJson<G.InstallSkillResponse>(
    `/skills/installs/${encodeURIComponent(installId)}/repair`,
    'POST',
  );
}

/** Sync a stale independent-copy installation by its install record ID. */
export function syncSkillInstall(installId: string): Promise<G.InstallSkillResponse> {
  return sendJson<G.InstallSkillResponse>(
    `/skills/installs/${encodeURIComponent(installId)}/sync`,
    'POST',
  );
}

/** Fetch recorded historical version snapshots for a library skill. */
export async function listSkillVersions(skillId: string): Promise<G.SkillVersionDto[]> {
  const detail = await fetchSkillDetail(skillId);
  return detail.versions;
}

/** Compute line diffs between a historical version snapshot and live files or another version. */
export function diffSkillVersion(
  skillId: string,
  versionId: string,
  againstVersionId?: string | null,
): Promise<G.SkillVersionDiffResponse> {
  const qs = new URLSearchParams();
  if (againstVersionId) {
    qs.set('againstVersionId', againstVersionId);
  }
  const suffix = qs.toString();
  return apiRequest<G.SkillVersionDiffResponse>(
    skillPath(
      skillId,
      `/versions/${encodeURIComponent(versionId)}/diff${suffix ? `?${suffix}` : ''}`,
    ),
  );
}

/** Restore a skill to a historical snapshot after creating a `pre_restore` backup snapshot. */
export function restoreSkillVersion(
  skillId: string,
  versionId: string,
): Promise<G.RestoreSkillVersionResponse> {
  return sendJson<G.RestoreSkillVersionResponse>(
    skillPath(skillId, `/versions/${encodeURIComponent(versionId)}/restore`),
    'POST',
  );
}

/** Delete a single historical version snapshot without modifying live library skill files. */
export function deleteSkillVersion(
  skillId: string,
  versionId: string | number,
): Promise<G.OkResponse> {
  return apiRequest<G.OkResponse>(
    skillPath(skillId, `/versions/${encodeURIComponent(String(versionId))}`),
    { method: 'DELETE' },
  );
}

/** List all local-DB skill tags with associated skill counts. */
export function listSkillTags(): Promise<G.SkillTagsListResponse> {
  return apiRequest<G.SkillTagsListResponse>('/skills/tags');
}

/** Replace all tags attached to a skill, creating any missing tag names inline in SQLite. */
export function setSkillTags(
  skillId: string,
  payload: G.SetSkillTagsPayload,
): Promise<G.SkillSummaryDto> {
  return sendJson<G.SkillSummaryDto>(skillPath(skillId, '/tags'), 'PUT', payload);
}

/** Batch add or remove local-DB tags across multiple library skills, creating missing tags inline. */
export function batchUpdateSkillTags(payload: BatchUpdateSkillTagsInput): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/skills/tags/batch', 'PUT', {
    ...payload,
    addTags: payload.addTags ?? [],
    removeTags: payload.removeTags ?? [],
  } satisfies G.BatchUpdateSkillTagsPayload);
}

/** Rename a global local-DB skill tag across all skills. */
export function renameSkillTag(
  tagId: string,
  payload: G.RenameSkillTagPayload,
): Promise<G.SkillTagDto> {
  return sendJson<G.SkillTagDto>(`/skills/tags/${encodeURIComponent(tagId)}`, 'PUT', payload);
}

/** Delete a global local-DB skill tag and detach it from all skills. */
export function deleteSkillTag(tagId: string): Promise<G.OkResponse> {
  return apiRequest<G.OkResponse>(`/skills/tags/${encodeURIComponent(tagId)}`, {
    method: 'DELETE',
  });
}

/** Stage and inspect a remote Git repository URL or `owner/repo` shorthand before import. */
export function inspectGitSkills(
  payload: G.InspectGitSkillPayload,
): Promise<G.SkillImportInspectionDto> {
  return sendJson<G.SkillImportInspectionDto>('/skills/inspect/git', 'POST', payload);
}

/** Stage and inspect a local skill folder or collection directory before import. */
export function inspectLocalSkills(
  payload: G.InspectLocalSkillPayload,
): Promise<G.SkillImportInspectionDto> {
  return sendJson<G.SkillImportInspectionDto>('/skills/inspect/local', 'POST', payload);
}

/** Stage and inspect a `.zip` or `.skill` archive from disk path or base64 content before import. */
export function inspectArchiveSkills(
  payload: G.InspectArchiveSkillPayload,
): Promise<G.SkillImportInspectionDto> {
  return sendJson<G.SkillImportInspectionDto>('/skills/inspect/archive', 'POST', payload);
}

/** Commit user-selected staged import candidates into the central skill library */
export function commitSkillImport(
  payload: CommitSkillImportInput,
): Promise<G.CommitSkillImportResponse> {
  const body: G.CommitSkillImportPayload = {
    stagingId: payload.stagingId,
    selections: payload.selections.map((item) => ({
      subpath: item.subpath,
      dirNameOverride: item.dirNameOverride,
      variantNote: item.variantNote,
      extraTags: item.extraTags ?? [],
    })),
  };
  return sendJson<G.CommitSkillImportResponse>('/skills/import/commit', 'POST', body);
}

/** Delete an uncommitted skill import staging directory when the user cancels or closes the modal */
export async function cancelSkillImportStaging(stagingId: string): Promise<void> {
  const trimmed = stagingId.trim();
  if (!trimmed) return;
  try {
    await apiRequest<unknown>(`/skills/import/staging/${encodeURIComponent(trimmed)}`, {
      method: 'DELETE',
    });
  } catch {
    // Ignore network or already-cleaned 404 responses during modal teardown
  }
}

/** Check all Git-sourced library skills for upstream commit updates. */
export function checkSkillUpdates(): Promise<G.CheckSkillUpdatesResponse> {
  return sendJson<G.CheckSkillUpdatesResponse>('/skills/updates/check', 'POST');
}

/** Pull latest upstream Git files, authorizing replacement only for a confirmed content hash. */
export function pullSkillUpdate(
  skillId: string,
  checkedContentHash?: string,
): Promise<G.PullSkillUpdateResponse> {
  const query = checkedContentHash ? `?${new URLSearchParams({ checkedContentHash })}` : '';
  return sendJson<G.PullSkillUpdateResponse>(skillPath(skillId, `/update${query}`), 'POST');
}

/** Scan shared, client global, and registered project directories for adoptable skills. */
export function scanInstalledSkills(): Promise<G.ScanSkillsResponse> {
  return sendJson<G.ScanSkillsResponse>('/skills/scan', 'POST');
}

/** Variant item choice with optional source link replacement flag defaulting to `false`. */
export type AdoptSeparateItemInput = {
  path: string;
  variantNote?: string | null;
  replaceOriginalWithLink?: boolean;
};

/** Per-group adoption action with optional sync and source link flags defaulting to `false`. */
export type AdoptGroupActionInput =
  | {
      strategy: 'pick_source';
      dirName: string;
      chosenPath: string;
      variantNote?: string | null;
      syncOthers?: boolean;
      replaceOriginalWithLink?: boolean;
    }
  | {
      strategy: 'keep_separate';
      dirName: string;
      items: Array<AdoptSeparateItemInput>;
    }
  | { strategy: 'skip' };

/** Backward-compatible request input accepted by `adoptSkills`. */
export type AdoptSkillsInput = {
  actions: Array<AdoptGroupActionInput>;
};

/** Request input for migrating a client skill directory to the universal shared directory. */
export type MigrateSkillToSharedInput = Omit<G.MigrateSkillToSharedPayload, 'forceOverwrite'> & {
  forceOverwrite?: boolean;
};

/** Adopt scanned external skills into the central library using per-group conflict resolutions. */
export function adoptSkills(payload: AdoptSkillsInput): Promise<G.AdoptSkillsResponse> {
  const normalized: G.AdoptSkillsPayload = {
    actions: payload.actions.map((action) => {
      if (action.strategy === 'pick_source') {
        return {
          ...action,
          syncOthers: action.syncOthers ?? false,
          replaceOriginalWithLink: action.replaceOriginalWithLink ?? false,
        };
      }
      if (action.strategy === 'keep_separate') {
        return {
          ...action,
          items: action.items.map((item) => ({
            ...item,
            replaceOriginalWithLink: item.replaceOriginalWithLink ?? false,
          })),
        };
      }
      return action;
    }),
  };
  return sendJson<G.AdoptSkillsResponse>('/skills/adopt', 'POST', normalized);
}

/** Migrate a client skill directory into the universal shared skills directory. */
export function migrateSkillToShared(
  payload: MigrateSkillToSharedInput,
): Promise<G.MigrateSkillToSharedResponse> {
  const normalized: G.MigrateSkillToSharedPayload = {
    ...payload,
    forceOverwrite: payload.forceOverwrite ?? false,
  };
  return sendJson<G.MigrateSkillToSharedResponse>('/skills/migrate-to-shared', 'POST', normalized);
}

/** Fetch per-client installed skill inventories for the cross-client Local Skills view. */
export function listInstalledSkillClients(): Promise<G.InstalledClientsOverviewResponse> {
  return apiRequest<G.InstalledClientsOverviewResponse>('/skills/installed');
}

/** List shared and built-in/custom skill client targets with directory override status. */
export function listSkillClients(): Promise<G.SkillClientsResponse> {
  return apiRequest<G.SkillClientsResponse>('/skills/clients');
}

/** Update shared/built-in client directory overrides or create a custom skill client target. */
export function upsertSkillClientOverride(
  payload: UpsertSkillClientOverrideInput,
): Promise<G.SkillClientDto> {
  return sendJson<G.SkillClientDto>('/skills/clients/override', 'PUT', {
    ...payload,
    resetToDefault: payload.resetToDefault ?? false,
  } satisfies G.UpsertSkillClientOverridePayload);
}

/** Delete a user-defined custom skill client target. */
export function deleteCustomSkillClient(clientId: string): Promise<G.OkResponse> {
  return apiRequest<G.OkResponse>(`/skills/clients/${encodeURIComponent(clientId)}`, {
    method: 'DELETE',
  });
}

/** Compare line diffs between an unmanaged external directory and a matching library skill. */
export function compareSkillDrift(
  payload: G.CompareSkillDriftPayload,
): Promise<G.SkillDriftDiffResponse> {
  return sendJson<G.SkillDriftDiffResponse>('/skills/drift/compare', 'POST', payload);
}

/** Resolve version drift between an unmanaged directory and a central library skill. */
export function resolveSkillDrift(
  payload: G.ResolveSkillDriftPayload,
): Promise<G.ResolveSkillDriftResponse> {
  return sendJson<G.ResolveSkillDriftResponse>('/skills/drift/resolve', 'POST', payload);
}

/** List all files inside a read-only unmanaged skill directory bounded by known roots. */
export function listUnmanagedSkillFiles(dir: string): Promise<G.UnmanagedFilesResponse> {
  const qs = new URLSearchParams({ dir });
  return apiRequest<G.UnmanagedFilesResponse>(`/skills/unmanaged/files?${qs.toString()}`);
}

/** Read a single file from an unmanaged skill directory for read-only preview. */
export function readUnmanagedSkillFile(dir: string, path: string): Promise<G.SkillFileContentDto> {
  const qs = new URLSearchParams({ dir, path });
  return apiRequest<G.SkillFileContentDto>(`/skills/unmanaged/read?${qs.toString()}`);
}

/** Write or create a UTF-8 text file inside an external skill directory bounded by known roots. */
export function writeExternalSkillFile(
  dirPath: string,
  relPath: string,
  content: string,
): Promise<G.SkillFileContentDto> {
  return sendJson<G.SkillFileContentDto>('/skills/unmanaged/file', 'PUT', {
    dir: dirPath,
    path: relPath,
    content,
  } satisfies WriteExternalSkillFilePayload);
}

/** Move an unmanaged global/client skill folder to the OS Recycle Bin. */
export function removeUnmanagedSkill(
  payload: G.RemoveUnmanagedSkillPayload,
): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/skills/unmanaged/remove', 'POST', payload);
}

/** Count admitted entries without loading project details. */
export function fetchProjectSkillCounts(signal: AbortSignal) {
  return apiRequest<Record<string, number | null>>('/skills/project-counts', { signal });
}

/** Scan skill directories and NTFS junction redirections for one registered project. */
export function fetchProjectSkills(projectId: string): Promise<G.ProjectSkillsResponse> {
  return apiRequest<G.ProjectSkillsResponse>(`/projects/${encodeURIComponent(projectId)}/skills`);
}

/** Export a configuration backup bundle with optional central skill library archive bundling. */
export function exportBackupWithSkills(
  options: ExportBackupWithSkillsOptions = {},
): Promise<G.BackupBundle> {
  const qs = new URLSearchParams({
    redact: options.redact === false ? 'false' : 'true',
  });
  if (options.includeSkills) {
    qs.set('includeSkills', 'true');
  }
  return apiRequest<G.BackupBundle>(`/backup/export?${qs.toString()}`);
}

/** Open the native desktop folder picker for selecting a local skill or client directory. */
export function pickSkillDirectory(initialDir?: string): Promise<string | null> {
  return pickProjectDirectory(initialDir);
}

/** Open the native desktop file picker for selecting a `.zip` or `.skill` archive. */
export function pickSkillArchive(initialDir?: string): Promise<string | null> {
  return desktopPickSkillArchive(initialDir);
}

/** Open a skill or client directory in the OS file manager; returns null outside desktop. */
export function openSkillPath(path: string): Promise<string | null> {
  return desktopOpenSkillPath(path);
}

/** Reveal any directory or its existing parent in the OS file manager; returns null outside desktop. */
export function revealDirectory(path: string): Promise<string | null> {
  return desktopRevealDirectory(path);
}

/**
 * Invokes a desktop path-opening command and falls back to copying the path
 * to the clipboard when running outside the Tauri Desktop shell.
 */
export async function openLocalPathWithFallback(
  path: string,
  opener: (targetPath: string) => Promise<string | null>,
  messages:
    | { copiedFallback: string; openFailed: string }
    | ((
        key: 'skills.common.dirCopiedFallback' | 'skills.common.openDirFailed',
        params?: Record<string, string>,
      ) => string),
): Promise<void> {
  const resolved =
    typeof messages === 'function'
      ? {
          copiedFallback: messages('skills.common.dirCopiedFallback', { path }),
          openFailed: messages('skills.common.openDirFailed'),
        }
      : messages;
  try {
    const opened = await opener(path);
    if (opened === null) {
      await navigator.clipboard?.writeText(path).catch(() => {});
      appToast.info(resolved.copiedFallback);
    }
  } catch (err: unknown) {
    appToast.error(resolved.openFailed, getErrorMessage(err));
  }
}
