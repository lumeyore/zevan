import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ScannedInstalledEntryDto, SkillInstallDto, SkillSummaryDto } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { SkillDetailTargetsTab } from '@/pages/skills/library/SkillDetailTargetsTab';
import { SkillDetailView } from '@/pages/skills/library/SkillDetailView';
import { SkillInstallModal } from '@/pages/skills/library/SkillInstallModal';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  fetchProjectSkills: vi.fn(),
  listSkills: vi.fn(),
  listInstalledSkillClients: vi.fn(),
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  readSkillFile: vi.fn(),
  checkSkillUpdates: vi.fn(),
  pullSkillUpdate: vi.fn(),
  listProjects: vi.fn(),
  getSettings: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return { ...actual, ...mocks };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, listProjects: mocks.listProjects, getSettings: mocks.getSettings };
});

vi.mock('@/lib/toast', () => ({ appToast: mocks.appToast, copyWithToast: vi.fn() }));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
  };
});

const makeSkill = (over: Partial<SkillSummaryDto> = {}): SkillSummaryDto => ({
  id: 'skill-1',
  dirName: 'demo-skill',
  displayName: 'Demo Skill',
  description: 'Checks code quality',
  variantNote: null,
  sourceType: 'git',
  sourceRef: 'https://github.com/org/repo',
  sourceSubpath: null,
  sourceCommit: '1111111',
  hasUpstreamUpdate: false,
  libraryDir: '/mock/library/demo-skill',
  contentHash: 'hash-1',
  tags: [],
  installs: [],
  indirectClients: [],
  hasStaleCopy: false,
  hasBrokenLink: false,
  createdAt: 1700000000,
  updatedAt: 1700000100,
  ...over,
});

const makeInstall = (over: Partial<SkillInstallDto> = {}): SkillInstallDto => ({
  id: 'inst-1',
  skillId: 'skill-1',
  targetKind: 'client',
  targetId: 'claude',
  targetClientId: 'claude',
  targetName: 'Claude Code',
  iconId: 'claude',
  targetPath: '/mock/.claude/skills/demo-skill',
  mode: 'link',
  fallbackReason: null,
  health: 'ok',
  readsShared: true,
  gitExcluded: false,
  gitTracked: false,
  scopeConflict: null,
  shadowWarning: null,
  contentHash: 'hash-1',
  installedAt: 1700000000,
  ...over,
});

const makeEntry = (over: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto => {
  const dirName = over.dirName ?? 'demo-skill';
  const targetId = over.targetId ?? 'claude';
  return {
    dirName,
    displayName: dirName,
    description: 'Scanned skill',
    targetKind: 'client',
    targetId,
    targetClientId: targetId,
    targetName: 'Claude Code',
    iconId: targetId,
    path: `/mock/.claude/skills/${dirName}`,
    isLink: true,
    isDanglingLink: false,
    linkTarget: null,
    contentHash: 'hash-1',
    fileCount: 2,
    totalBytes: 256,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    gitTracked: false,
    scopeConflict: null,
    shadowWarning: null,
    warnings: [],
    ...over,
  };
};

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('Wave 3A DTO wiring regressions', () => {
  let teardown: (() => void) | null = null;
  const m = enBundle.messages;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };
    const render = async (next: ReactNode = node) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <TooltipProvider delay={0}>{next}</TooltipProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    return { dom, render };
  }

  it('refuses force-overwrite in real ConfirmDialog when conflict.gitTracked is true across SkillInstallModal and ProjectSkillsTab', async () => {
    const skill = makeSkill({ id: 'skill-git', dirName: 'tracked-skill' });
    const gitTrackedConflict = {
      skillId: 'skill-git',
      targetKind: 'project',
      targetId: 'proj-1',
      targetClientId: '',
      dirName: 'tracked-skill',
      targetPath: '/repo/.agents/skills/tracked-skill',
      existingHash: 'h-git',
      existingFileCount: 3,
      gitTracked: true,
    };
    mocks.installSkill.mockResolvedValue({
      ok: false,
      conflict: gitTrackedConflict,
      install: null,
      fallbackReason: null,
    });
    const installTargetsMock = vi.fn().mockResolvedValue({
      skillId: 'skill-git',
      createdLibraryCopy: false,
      succeededCount: 0,
      conflictCount: 1,
      failedCount: 0,
      results: [
        {
          targetKind: 'project',
          targetId: 'proj-1',
          targetClientId: '',
          targetName: 'Repo',
          targetPath: '/repo/.agents/skills/tracked-skill',
          status: 'conflict',
          conflict: gitTrackedConflict,
        },
      ],
    });

    const { dom, render } = mountUi(
      <SkillInstallModal
        open
        onOpenChange={vi.fn()}
        skill={skill}
        clients={[]}
        projects={[{ id: 'proj-1', name: 'Repo', root: '/repo' }]}
        executor={{ installSkillTargets: installTargetsMock }}
      />,
    );
    await render();
    await flush();

    const rowCheck = must(
      dom.doc.body.findFirst(
        (el) => el.getAttribute('data-install-target-check') === 'project:proj-1',
      ),
      'project install target',
    );
    await act(async () => rowCheck.click());
    const saveBtn = must(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-install-submit') === 'true'),
      'install modal submit button',
    );
    await act(async () => saveBtn.click());
    await flush();

    const conflictDialog = must(
      dom.doc.body.findFirst(
        (el) =>
          el.getAttribute('data-mock-dialog') === 'true' &&
          el.textContent.includes(m['skills.library.conflictGitTrackedTitle']),
      ),
      'git-tracked conflict dialog',
    );
    expect(conflictDialog.textContent).not.toContain(m['skills.library.conflictConfirm']);
    expect(
      conflictDialog.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === m['common.close'],
      ),
    ).not.toBeNull();
    expect(installTargetsMock).toHaveBeenCalledTimes(1);

    mocks.fetchProjectSkills.mockResolvedValue({
      projectId: 'proj-1',
      projectName: 'Repo',
      projectRoot: '/repo',
      primarySkillsDir: '/repo/.agents/skills',
      junctionRedirection: null,
      entries: [makeEntry({ dirName: 'shadowed', shadowWarning: 'raw backend diagnostic' })],
    });
    mocks.listSkills.mockResolvedValue({ skills: [skill] });

    await render(<ProjectSkillsTab projectId="proj-1" projectName="Repo" />);
    await flush();

    expect(
      dom.doc.body.findFirst(
        (el) => el.getAttribute('aria-label') === m['skills.shadowWarning.aria'],
      ),
    ).not.toBeNull();
    expect(dom.doc.body.textContent).not.toContain('raw backend diagnostic');

    const openPickerBtn = must(
      dom.doc.body.findFirst(
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.trim() === m['skills.project.installFromLibrary'],
      ),
      'open project picker',
    );
    await act(async () => openPickerBtn.click());
    await flush();
    const expectedInstallLabel = m['skills.project.installToProjectAction'].replace(
      '{project}',
      'Repo',
    );
    const installBtn = must(
      dom.doc.body.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === expectedInstallLabel,
      ),
      'project install button',
    );
    await act(async () => installBtn.click());
    await flush();
    expect(dom.doc.body.textContent).toContain(m['skills.library.conflictGitTrackedTitle']);
    expect(dom.doc.body.textContent).not.toContain(m['skills.project.conflictConfirm']);
  });

  it('renders shadowWarning InfoTooltip conditionally in SkillDetailTargetsTab', async () => {
    const skill = makeSkill({
      installs: [
        makeInstall({
          id: 'i1',
          targetName: 'Claude',
          shadowWarning: 'duplicate universal and client',
        }),
        makeInstall({ id: 'i2', targetId: 'cursor', targetName: 'Cursor', shadowWarning: null }),
      ],
    });

    const { dom, render } = mountUi(
      <SkillDetailTargetsTab
        skill={skill}
        onOpenDirectory={vi.fn()}
        onOpenProjectInstall={vi.fn()}
        onSyncAllStale={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    await render();
    await flush();

    expect(
      dom.doc.body.findAll(
        (el) => el.getAttribute('aria-label') === m['skills.shadowWarning.aria'],
      ),
    ).toHaveLength(1);
    expect(dom.doc.body.textContent).not.toContain('duplicate universal and client');
  });

  it.each([
    { alreadyFlagged: false, localStatus: true, description: 'edits made after the initial check' },
    { alreadyFlagged: true, localStatus: 'missing', description: 'missing status after reopening' },
    { alreadyFlagged: true, localStatus: 'noHash', description: 'no hash for local edits' },
    { alreadyFlagged: true, localStatus: 'stale', description: 'changes after confirmation' },
    { alreadyFlagged: true, localStatus: 'error', description: 'update check error' },
    { alreadyFlagged: true, localStatus: false, description: 'confirmed clean files' },
  ])(
    'rechecks $description before pulling, then surfaces warnings',
    async ({ alreadyFlagged, localStatus }) => {
      const detail = {
        skill: makeSkill({ id: 'sk-git', dirName: 'git-skill', hasUpstreamUpdate: true }),
        files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 12, contentHash: 'h1' }],
        versions: [],
      };
      const checked = (contentHash: string, hasLocalEdits = true, skillId = 'sk-git') => ({
        updates: [{ skillId, hasUpstreamUpdate: true, hasLocalEdits, contentHash }],
      });
      mocks.fetchSkillDetail
        .mockResolvedValueOnce({
          ...detail,
          skill: { ...detail.skill, hasUpstreamUpdate: alreadyFlagged },
        })
        .mockResolvedValue(detail);
      mocks.listSkillClients.mockResolvedValue({ targets: [] });
      mocks.listSkillTags.mockResolvedValue({ tags: [] });
      mocks.readSkillFile.mockResolvedValue({ ...detail.files[0], text: '# Git Skill' });
      if (!alreadyFlagged) mocks.checkSkillUpdates.mockResolvedValueOnce(checked('old', false));
      if (localStatus === 'error') {
        mocks.checkSkillUpdates.mockRejectedValue(new Error('unreachable remote'));
      } else {
        mocks.checkSkillUpdates.mockResolvedValue(
          localStatus === 'missing'
            ? checked('other', false, 'different-skill')
            : checked(localStatus === 'noHash' ? '' : 'checked', localStatus !== false),
        );
      }
      mocks.pullSkillUpdate.mockResolvedValue({
        skill: makeSkill({ id: 'sk-git', dirName: 'git-skill', hasUpstreamUpdate: false }),
        hasLocalEdits: true,
        fallbackReason: null,
        warnings: [
          {
            code: 'binary_artifact',
            category: 'binary',
            filePath: 'bin/helper.so',
            line: 0,
            excerpt: '',
            message: 'binary file present',
          },
        ],
      });

      const { dom, render } = mountUi(<SkillDetailView skillId="sk-git" onBack={vi.fn()} />);
      await render();
      await flush();

      const updateBtn = (): MiniElement =>
        must(
          dom.doc.body.findFirst((el) => el.getAttribute('data-detail-git-update') === 'true'),
          'git update btn',
        );
      if (!alreadyFlagged) {
        await act(async () => updateBtn().click());
        await flush();
        expect(mocks.checkSkillUpdates).toHaveBeenCalledTimes(1);
      }

      await act(async () => updateBtn().click());
      await flush();
      expect(mocks.checkSkillUpdates).toHaveBeenCalledTimes(alreadyFlagged ? 1 : 2);
      const confirmTitle = m['skills.detail.pullLocalEditsTitle'];
      const recheckText = m['skills.detail.pullRecheckDesc'];
      if (localStatus === 'missing' || localStatus === 'error' || localStatus === 'noHash') {
        expect(mocks.pullSkillUpdate).not.toHaveBeenCalled();
        expect(dom.doc.body.textContent).not.toContain(confirmTitle);
        expect(mocks.appToast.error).toHaveBeenCalledWith(
          m['skills.detail.pullUpdateFailed'],
          recheckText,
        );
        return;
      }

      const button = (text: string) =>
        must(
          dom.doc.body.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text),
          text,
        );
      if (localStatus !== false) {
        expect(mocks.pullSkillUpdate).not.toHaveBeenCalled();
        expect(dom.doc.body.textContent).toContain(confirmTitle);
        expect(dom.doc.body.textContent).toContain(m['skills.detail.pullLocalEditsDesc']);
        await act(async () => button(m['common.cancel']).click());
        expect(mocks.pullSkillUpdate).not.toHaveBeenCalled();
        await act(async () => updateBtn().click());
        if (localStatus === 'stale') {
          mocks.pullSkillUpdate.mockRejectedValueOnce(new ApiError('changed', 409));
        }
        await act(async () => button(m['skills.detail.pullLocalEditsConfirm']).click());
        await flush();
      } else {
        expect(dom.doc.body.textContent).not.toContain(confirmTitle);
      }

      expect(mocks.pullSkillUpdate).toHaveBeenCalledExactlyOnceWith(
        'sk-git',
        localStatus === false ? undefined : 'checked',
      );
      if (localStatus === 'stale') {
        expect(mocks.appToast.error).toHaveBeenCalledWith(
          m['skills.detail.pullUpdateFailed'],
          recheckText,
        );
        expect(dom.doc.body.textContent).not.toContain(confirmTitle);
        expect(dom.doc.body.textContent).toContain('Git Skill');
        mocks.checkSkillUpdates.mockResolvedValueOnce(checked('new'));
        await act(async () => updateBtn().click());
        expect(mocks.pullSkillUpdate).toHaveBeenCalledTimes(1);
        await act(async () => button(m['skills.detail.pullLocalEditsConfirm']).click());
        expect(mocks.pullSkillUpdate).toHaveBeenLastCalledWith('sk-git', 'new');
      }
      expect(mocks.appToast.info).toHaveBeenCalled();
      const banner = must(
        dom.doc.body.findFirst((el) => el.getAttribute('data-pull-warnings-banner') === 'true'),
        'pull warnings banner',
      );
      expect(banner.textContent).toContain(m['skills.security.binaryArtifactLabel']);

      const dismissBtn = must(
        banner.findFirst((el) => el.getAttribute('data-pull-warnings-dismiss') === 'true'),
        'dismiss btn',
      );
      await act(async () => dismissBtn.click());
      expect(
        dom.doc.body.findFirst((el) => el.getAttribute('data-pull-warnings-banner') === 'true'),
      ).toBeNull();
    },
  );
});
