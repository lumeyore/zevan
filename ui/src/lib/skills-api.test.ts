import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import {
  adoptSkills,
  batchDeleteSkills,
  batchInstallSkillsShared,
  batchUpdateSkillTags,
  checkSkillUpdates,
  commitSkillImport,
  compareSkillDrift,
  createBlankSkill,
  createSkillFile,
  deleteCustomSkillClient,
  deleteSkill,
  deleteSkillFile,
  deleteSkillTag,
  diffSkillVersion,
  exportBackupWithSkills,
  fetchProjectSkills,
  fetchSkillDetail,
  getCachedSkillGroupNotes,
  type InstallSkillResponse,
  inspectArchiveSkills,
  inspectGitSkills,
  inspectLocalSkills,
  installSkill,
  listInstalledSkillClients,
  listSkillClients,
  listSkills,
  listSkillTags,
  listSkillVersions,
  listUnmanagedSkillFiles,
  type MigrateSkillToSharedResponse,
  migrateSkillToShared,
  openSkillPath,
  pickSkillArchive,
  pickSkillDirectory,
  pullSkillUpdate,
  putSkillGroupNote,
  readSkillFile,
  readUnmanagedSkillFile,
  removeUnmanagedSkill,
  renameSkillTag,
  repairSkillInstall,
  resetSkillGroupNotesCache,
  resolveSkillDrift,
  restoreSkillVersion,
  revealDirectory,
  type ScannedInstalledEntryDto,
  type SkillDetailResponse,
  saveSkillFile,
  scanInstalledSkills,
  setSkillTags,
  syncSkillInstall,
  syncStaleSkills,
  toggleAllSkillClients,
  type UnmanagedSkillLocationDto,
  uninstallSkill,
  updateSkillMeta,
  upsertSkillClientOverride,
  writeExternalSkillFile,
} from '@/lib/skills-api';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('skills-api endpoint contracts and desktop IPC wrappers', () => {
  it('ignores list results older than a completed note mutation', async () => {
    resetSkillGroupNotesCache();
    let resolve!: (v: unknown) => void;
    const old = new Promise<unknown>((done) => {
      resolve = done;
    });
    vi.spyOn(api, 'apiRequest').mockReturnValueOnce(old);
    vi.spyOn(api, 'sendJson').mockResolvedValueOnce({ groupNotes: { demo: 'new' } });
    const read = listSkills();
    await putSkillGroupNote('demo', 'new');
    resolve({ groupNotes: { demo: 'old' } });
    await read;
    expect(Object.values(getCachedSkillGroupNotes())).toEqual(['new']);
    resetSkillGroupNotesCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('routes library, file, install, version, tag, scan, unmanaged, and project requests accurately', async () => {
    const reqSpy = vi.spyOn(api, 'apiRequest').mockResolvedValue({});
    const sendSpy = vi.spyOn(api, 'sendJson').mockResolvedValue({});

    await listSkills();
    expect(reqSpy).toHaveBeenLastCalledWith('/skills');

    await fetchSkillDetail('id/with space');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/id%2Fwith%20space');

    await createBlankSkill({ dirName: 'my-skill' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/blank', 'POST', {
      dirName: 'my-skill',
      displayName: undefined,
      variantNote: undefined,
      description: '',
      tags: [],
    });

    await updateSkillMeta('sk1', { variantNote: 'SDS' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1', 'PUT', { variantNote: 'SDS' });

    await deleteSkill('sk1');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1', { method: 'DELETE' });

    await batchDeleteSkills({ skillIds: ['sk1', 'sk2'] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/batch-delete', 'POST', {
      skillIds: ['sk1', 'sk2'],
    });

    await batchInstallSkillsShared({ skillIds: ['sk1'] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/batch-install-shared', 'POST', {
      skillIds: ['sk1'],
      mode: undefined,
      forceOverwrite: false,
    });

    await readSkillFile('sk1', 'refs/guide.md');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1/files/read?path=refs%2Fguide.md');

    await saveSkillFile('sk1', { path: 'SKILL.md', content: '# hi' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/files', 'PUT', {
      path: 'SKILL.md',
      content: '# hi',
      createOnly: false,
    });

    await saveSkillFile('sk1', {
      path: 'SKILL.md',
      content: '# confirmed',
      expectedEditHash: 'observed-bytes',
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/files', 'PUT', {
      path: 'SKILL.md',
      content: '# confirmed',
      createOnly: false,
      expectedEditHash: 'observed-bytes',
    });

    await createSkillFile('sk1', 'notes.md', 'hello');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/files', 'PUT', {
      path: 'notes.md',
      content: 'hello',
      createOnly: true,
    });

    await deleteSkillFile('sk1', 'notes.md');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1/files?path=notes.md', {
      method: 'DELETE',
    });

    await installSkill('sk1', { targetKind: 'shared', targetId: 'shared' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/install', 'POST', {
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: undefined,
      mode: undefined,
      forceOverwrite: false,
    });

    await uninstallSkill('sk1', { targetKind: 'client', targetId: 'cursor' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/uninstall', 'POST', {
      targetKind: 'client',
      targetId: 'cursor',
    });

    await toggleAllSkillClients('sk1', { enable: true });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/install-all', 'POST', {
      enable: true,
    });

    await syncStaleSkills();
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sync-stale', 'POST', {});

    await repairSkillInstall('inst-1');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/installs/inst-1/repair', 'POST');

    await syncSkillInstall('inst-1');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/installs/inst-1/sync', 'POST');

    reqSpy.mockResolvedValueOnce({ versions: [{ id: 'v1' }] });
    await expect(listSkillVersions('sk1')).resolves.toEqual([{ id: 'v1' }]);
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1');

    await diffSkillVersion('sk1', 'v1');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1/versions/v1/diff');

    await diffSkillVersion('sk1', 'v1', 'v2');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/sk1/versions/v1/diff?againstVersionId=v2');

    await restoreSkillVersion('sk1', 'v1');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/versions/v1/restore', 'POST');

    await listSkillTags();
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/tags');

    await setSkillTags('sk1', { tags: ['workflow'] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/tags', 'PUT', { tags: ['workflow'] });

    await batchUpdateSkillTags({ skillIds: ['sk1'], addTags: ['rust'] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/tags/batch', 'PUT', {
      skillIds: ['sk1'],
      addTags: ['rust'],
      removeTags: [],
    });

    await renameSkillTag('tag-1', { name: 'new-name' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/tags/tag-1', 'PUT', { name: 'new-name' });

    await deleteSkillTag('tag-1');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/tags/tag-1', { method: 'DELETE' });

    await inspectGitSkills({ source: 'owner/repo' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/inspect/git', 'POST', {
      source: 'owner/repo',
    });

    await inspectLocalSkills({ path: 'D:/skills/demo' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/inspect/local', 'POST', {
      path: 'D:/skills/demo',
    });

    await inspectArchiveSkills({ path: 'D:/skills/demo.skill' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/inspect/archive', 'POST', {
      path: 'D:/skills/demo.skill',
    });

    await commitSkillImport({ stagingId: 'stg-1', selections: [{ subpath: '.' }] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/import/commit', 'POST', {
      stagingId: 'stg-1',
      selections: [
        {
          subpath: '.',
          dirNameOverride: undefined,
          variantNote: undefined,
          extraTags: [],
        },
      ],
    });

    await checkSkillUpdates();
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/updates/check', 'POST');

    await pullSkillUpdate('sk1');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk1/update', 'POST');

    await pullSkillUpdate('sk1', 'checked+/hash');
    expect(sendSpy).toHaveBeenLastCalledWith(
      '/skills/sk1/update?checkedContentHash=checked%2B%2Fhash',
      'POST',
    );

    await scanInstalledSkills();
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/scan', 'POST');

    await adoptSkills({ actions: [{ strategy: 'skip' }] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/adopt', 'POST', {
      actions: [{ strategy: 'skip' }],
    });

    await adoptSkills({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'alpha',
          chosenPath: '/fixture/.claude/skills/alpha',
          replaceOriginalWithLink: true,
        },
        {
          strategy: 'keep_separate',
          dirName: 'beta',
          items: [{ path: '/fixture/.cursor/skills/beta' }],
        },
      ],
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/adopt', 'POST', {
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'alpha',
          chosenPath: '/fixture/.claude/skills/alpha',
          syncOthers: false,
          replaceOriginalWithLink: true,
        },
        {
          strategy: 'keep_separate',
          dirName: 'beta',
          items: [{ path: '/fixture/.cursor/skills/beta', replaceOriginalWithLink: false }],
        },
      ],
    });

    await migrateSkillToShared({
      sourceTargetId: 'cursor',
      dirPath: '/fixture/.cursor/skills/gamma',
      removeSource: true,
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/migrate-to-shared', 'POST', {
      sourceTargetId: 'cursor',
      dirPath: '/fixture/.cursor/skills/gamma',
      removeSource: true,
      forceOverwrite: false,
    });

    await migrateSkillToShared({
      sourceTargetId: 'codex',
      dirPath: '/fixture/.codex/skills/delta',
      skillId: 'delta',
      removeSource: false,
      forceOverwrite: true,
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/migrate-to-shared', 'POST', {
      sourceTargetId: 'codex',
      dirPath: '/fixture/.codex/skills/delta',
      skillId: 'delta',
      removeSource: false,
      forceOverwrite: true,
    });

    await listInstalledSkillClients();
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/installed');

    await listSkillClients();
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/clients');

    await upsertSkillClientOverride({ id: 'cursor', globalDir: 'D:/cursor/skills' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/clients/override', 'PUT', {
      id: 'cursor',
      displayName: undefined,
      globalDir: 'D:/cursor/skills',
      projectRelDir: undefined,
      readsShared: undefined,
      resetToDefault: false,
    });

    await deleteCustomSkillClient('custom-cli');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/clients/custom-cli', { method: 'DELETE' });

    await compareSkillDrift({ targetPath: 'D:/a', librarySkillId: 'sk1' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/drift/compare', 'POST', {
      targetPath: 'D:/a',
      librarySkillId: 'sk1',
    });

    await resolveSkillDrift({
      targetPath: 'D:/a',
      librarySkillId: 'sk1',
      resolution: 'library_wins',
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/drift/resolve', 'POST', {
      targetPath: 'D:/a',
      librarySkillId: 'sk1',
      resolution: 'library_wins',
    });

    await listUnmanagedSkillFiles('D:/ext/skill');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/unmanaged/files?dir=D%3A%2Fext%2Fskill');

    await readUnmanagedSkillFile('D:/ext/skill', 'SKILL.md');
    expect(reqSpy).toHaveBeenLastCalledWith(
      '/skills/unmanaged/read?dir=D%3A%2Fext%2Fskill&path=SKILL.md',
    );

    await writeExternalSkillFile('D:/ext/skill', 'references/guide.md', '# Guide');
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/unmanaged/file', 'PUT', {
      dir: 'D:/ext/skill',
      path: 'references/guide.md',
      content: '# Guide',
    });

    await removeUnmanagedSkill({ dir: 'D:/ext/skill' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/unmanaged/remove', 'POST', {
      dir: 'D:/ext/skill',
    });

    await fetchProjectSkills('proj-alpha');
    expect(reqSpy).toHaveBeenLastCalledWith('/projects/proj-alpha/skills');

    const loc: UnmanagedSkillLocationDto = {
      targetKind: 'shared',
      targetId: 'shared',
      targetLabel: 'Universal (.agents/skills)',
      iconId: 'shared',
      path: '/fixture/.agents/skills/alpha',
      sameContent: true,
      isSymlink: false,
    };
    const mockDetail = { unmanagedLocations: [loc] } as SkillDetailResponse;
    reqSpy.mockResolvedValueOnce(mockDetail);
    const detail = await fetchSkillDetail('alpha');
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/alpha');
    expect(detail.unmanagedLocations).toEqual([loc]);
  });

  it('forwards includeSkills option on backup export without altering default calls', async () => {
    const store = new Map<string, string>([['zevan_admin_token', 'test-admin-token']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await api.exportBackup();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/backup/export?redact=true',
      expect.any(Object),
    );

    await api.exportBackup(false);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/backup/export?redact=false',
      expect.any(Object),
    );

    await exportBackupWithSkills();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/backup/export?redact=true',
      expect.any(Object),
    );

    await exportBackupWithSkills({ redact: true, includeSkills: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/backup/export?redact=true&includeSkills=true',
      expect.any(Object),
    );

    await exportBackupWithSkills({ redact: false, includeSkills: false });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/v1/backup/export?redact=false',
      expect.any(Object),
    );
  });

  it('handles desktop Tauri IPC wrappers and non-Tauri browser-dev fallbacks cleanly', async () => {
    vi.stubGlobal('window', {});
    expect(await pickSkillArchive('D:/archives')).toBeNull();
    expect(await pickSkillDirectory('D:/skills')).toBeNull();
    expect(await openSkillPath('D:/skills/demo')).toBeNull();
    expect(await revealDirectory('D:/skills')).toBeNull();

    const invoke = vi
      .fn()
      .mockResolvedValueOnce('D:/archives/demo.skill')
      .mockResolvedValueOnce('D:/skills/demo')
      .mockResolvedValueOnce('D:/skills/demo')
      .mockResolvedValueOnce('D:/skills')
      .mockRejectedValueOnce(new Error('path does not exist'));

    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
    });

    expect(await pickSkillArchive('  D:/archives  ')).toBe('D:/archives/demo.skill');
    expect(invoke).toHaveBeenNthCalledWith(1, 'pick_skill_archive', {
      initialDir: 'D:/archives',
    });

    expect(await pickSkillDirectory('  D:/skills  ')).toBe('D:/skills/demo');
    expect(invoke).toHaveBeenNthCalledWith(2, 'pick_directory', {
      initialDir: 'D:/skills',
    });

    expect(await openSkillPath('  D:/skills/demo  ')).toBe('D:/skills/demo');
    expect(invoke).toHaveBeenNthCalledWith(3, 'open_skill_path', {
      path: 'D:/skills/demo',
    });

    expect(await revealDirectory('  D:/skills  ')).toBe('D:/skills');
    expect(invoke).toHaveBeenNthCalledWith(4, 'reveal_directory', {
      path: 'D:/skills',
    });

    await expect(openSkillPath('D:/missing')).rejects.toThrow('path does not exist');
  });

  it('declares exported skills API functions using standard function declarations', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', 'lib', 'skills-api.ts'), 'utf8');
    const badConstFns = Array.from(
      src.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=/gm),
      (m) => m[1],
    );
    expect(badConstFns).toEqual([]);
  });

  it('exposes overwrite snapshot, aggregation metadata, and migrate shadowing DTO fields', () => {
    const installRes: InstallSkillResponse = {
      ok: true,
      snapshotCreated: true,
      backupSnapshotId: 'ver_abc',
    };
    const migrateRes: MigrateSkillToSharedResponse = {
      outcome: 'migrated',
      sharedPath: '/fixture/.agents/skills/foo',
      removedSource: true,
      shadowingClients: ['codex'],
    };
    const entry: Partial<ScannedInstalledEntryDto> = {
      canonicalPath: '/fixture/.agents/skills/foo',
      contentHash: 'deadbeef',
      updatedAt: '2026-12-13T10:00:00Z',
      libraryMatchesContent: false,
    };

    expect(installRes.snapshotCreated).toBe(true);
    expect(installRes.backupSnapshotId).toBe('ver_abc');
    expect(migrateRes.shadowingClients).toEqual(['codex']);
    expect(entry.canonicalPath).toBe('/fixture/.agents/skills/foo');
    expect(entry.updatedAt).toBe('2026-12-13T10:00:00Z');
    expect(entry.libraryMatchesContent).toBe(false);
  });
});
