import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { SkillBatchJobProvider } from '@/lib/skill-batch-jobs';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
  SkillSummaryDto,
} from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { appToast, ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { LocalSkillsView } from './LocalSkillsView';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
      createElement('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

function makeClientTarget(
  id: string,
  displayName: string,
  readsGlobalUniversal: boolean,
): SkillClientDto {
  const isShared = id === 'shared';
  return {
    id,
    targetKind: isShared ? 'shared' : 'client',
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: readsGlobalUniversal,
    readsGlobalUniversal,
    detected: true,
    globalDir: isShared ? '/mock/.agents/skills' : `/mock/.${id}/skills`,
    defaultGlobalDir: isShared ? '/mock/.agents/skills' : `/mock/.${id}/skills`,
    projectRelDir: isShared ? '.agents/skills' : `.${id}/skills`,
    hasPathOverride: false,
  };
}

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'shared';
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: `${dirName} description`,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: '',
    targetName: targetId,
    iconId: targetId,
    path:
      overrides.path ??
      `/mock/${targetId === 'shared' ? '.agents' : `.${targetId}`}/skills/${dirName}`,
    canonicalPath: overrides.canonicalPath ?? `/mock/real/${dirName}`,
    isLink: overrides.isLink ?? false,
    linkTarget: overrides.linkTarget ?? null,
    isDanglingLink: false,
    contentHash: overrides.contentHash ?? `hash-${dirName}`,
    fileCount: 2,
    totalBytes: 512,
    mtimeSecs: 1700000000,
    isManaged: overrides.isManaged ?? false,
    installId: overrides.installId ?? null,
    installMode: overrides.installMode ?? null,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: null,
    libraryMatchesContent: overrides.libraryMatchesContent ?? null,
    status: overrides.status ?? (overrides.isManaged ? 'ok' : 'unmanaged'),
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeView(
  targetId: string,
  displayName: string,
  entries: ScannedInstalledEntryDto[] = [],
): ClientInstalledViewDto {
  return {
    targetId,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: targetId,
    rootDir: targetId === 'shared' ? '/mock/.agents/skills' : `/mock/.${targetId}/skills`,
    entries,
  };
}

function makeLibSkill(id: string, dirName: string): SkillSummaryDto {
  return {
    id,
    dirName,
    displayName: dirName,
    description: `${dirName} description`,
    sourceType: 'manual',
    hasUpstreamUpdate: false,
    contentHash: `hash-${dirName}`,
    libraryDir: `/mock/library/${dirName}`,
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
  };
}

const CLIENT_TARGETS: SkillClientDto[] = [
  makeClientTarget('shared', 'Universal Dir', true),
  makeClientTarget('cursor', 'Cursor', true),
  makeClientTarget('codex', 'Codex', false),
  makeClientTarget('opencode', 'OpenCode', true),
];

function byAttr(root: MiniElement | null, attr: string, value = 'true'): MiniElement | null {
  return root?.findFirst((el) => el.getAttribute(attr) === value) ?? null;
}

function byTextButton(root: MiniElement | null, label: string): MiniElement | null {
  return (
    root?.findFirst(
      (el) => el.tagName.toLowerCase() === 'button' && el.textContent?.trim() === label,
    ) ?? null
  );
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('LocalSkillsView Scheme A Magpie strip actions', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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
            <TooltipProvider delay={0}>
              {next}
              <ToastHost />
            </TooltipProvider>
          </LocaleProvider>,
        );
        await flush();
      });
    };
    return { dom, host, render };
  }

  it('prompts once to adopt+install an unimported skill and refreshes library & local views', async () => {
    const listLocalSpy = vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        makeView('shared', 'Universal Dir', []),
        makeView('cursor', 'Cursor', [makeEntry({ dirName: 'alpha-skill', targetId: 'cursor' })]),
        makeView('codex', 'Codex', []),
        makeView('opencode', 'OpenCode', []),
      ],
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({ targets: CLIENT_TARGETS });
    const adoptSpy = vi
      .spyOn(skillsApi, 'adoptSkills')
      .mockResolvedValue({ adopted: [makeLibSkill('lib-alpha', 'alpha-skill')] });
    const installSpy = vi.spyOn(skillsApi, 'installSkill').mockResolvedValue({
      ok: true,
      fallbackReason: null,
      conflict: null,
    });
    const infoToastSpy = vi.spyOn(appToast, 'info');
    const onRefreshLibrary = vi.fn().mockResolvedValue(undefined);

    const { dom, host, render } = mountUi(
      <LocalSkillsView
        librarySkills={[]}
        clientTargets={CLIENT_TARGETS}
        onRefreshLibrary={onRefreshLibrary}
      />,
    );
    await render();

    const card = byAttr(host, 'data-local-skill-card', 'alpha-skill');
    await act(async () => byAttr(card, 'data-strip-drawer-toggle', 'true')?.click());
    const codexBtn = byAttr(card, 'data-strip-client-id', 'codex');
    await act(async () => {
      codexBtn?.click();
      await flush();
    });

    const dialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Enable "alpha-skill" for Codex');
    expect(adoptSpy).not.toHaveBeenCalled();

    const confirmBtn = byTextButton(dialog, 'Import & Enable');
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn?.click();
      await flush();
    });

    expect(adoptSpy).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'alpha-skill',
          chosenPath: '/mock/.cursor/skills/alpha-skill',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: true,
        },
      ],
    });
    expect(installSpy).toHaveBeenCalledWith('lib-alpha', {
      targetKind: 'client',
      targetId: 'codex',
      forceOverwrite: false,
    });
    expect(onRefreshLibrary).toHaveBeenCalledTimes(1);
    expect(listLocalSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(infoToastSpy).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')).toBeNull();
  });

  it('toggles imported skills instantly without modal and supports Undo on single uninstall', async () => {
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        makeView('shared', 'Universal Dir', []),
        makeView('cursor', 'Cursor', [
          makeEntry({
            dirName: 'beta-skill',
            targetId: 'cursor',
            isManaged: true,
            installId: 'inst-beta-cursor',
            installMode: 'link',
            librarySkillId: 'lib-beta',
            libraryMatchesContent: true,
            status: 'ok',
          }),
        ]),
        makeView('codex', 'Codex', []),
        makeView('opencode', 'OpenCode', []),
      ],
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({ targets: CLIENT_TARGETS });
    const adoptSpy = vi.spyOn(skillsApi, 'adoptSkills');
    const installSpy = vi.spyOn(skillsApi, 'installSkill').mockResolvedValue({
      ok: true,
      fallbackReason: null,
      conflict: null,
    });
    const uninstallSpy = vi.spyOn(skillsApi, 'uninstallSkill').mockResolvedValue({ ok: true });
    const toastShowSpy = vi.spyOn(appToast, 'show');

    const libSkills = [makeLibSkill('lib-beta', 'beta-skill')];
    const { dom, host, render } = mountUi(
      <LocalSkillsView librarySkills={libSkills} clientTargets={CLIENT_TARGETS} />,
    );
    await render();

    const card = byAttr(host, 'data-local-skill-card', 'beta-skill');
    await act(async () => byAttr(card, 'data-strip-drawer-toggle', 'true')?.click());
    await act(async () => {
      byAttr(card, 'data-strip-client-id', 'codex')?.click();
      await flush();
    });
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')).toBeNull();
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(installSpy).toHaveBeenCalledWith('lib-beta', {
      targetKind: 'client',
      targetId: 'codex',
      forceOverwrite: false,
    });

    await act(async () => {
      byAttr(card, 'data-strip-client-id', 'cursor')?.click();
      await flush();
    });
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')).toBeNull();
    expect(uninstallSpy).toHaveBeenCalledWith('lib-beta', {
      targetKind: 'client',
      targetId: 'cursor',
    });

    const undoBtn = byTextButton(dom.doc.body, 'Undo');
    expect(undoBtn).not.toBeNull();
    expect(toastShowSpy).toHaveBeenCalled();
    await act(async () => {
      undoBtn?.click();
      await flush();
    });
    expect(installSpy).toHaveBeenLastCalledWith('lib-beta', {
      targetKind: 'client',
      targetId: 'cursor',
      mode: 'link',
      forceOverwrite: false,
    });
  });

  it('guards via_shared single-client clicks with info toast and warns on sole-copy unmanaged removal', async () => {
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        makeView('shared', 'Universal Dir', [
          makeEntry({ dirName: 'shared-only', targetId: 'shared' }),
        ]),
        makeView('cursor', 'Cursor', []),
        makeView('codex', 'Codex', []),
        makeView('opencode', 'OpenCode', []),
        makeView('claude-code', 'Claude Code', [
          makeEntry({ dirName: 'gamma-solo', targetId: 'claude-code' }),
        ]),
      ],
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [...CLIENT_TARGETS, makeClientTarget('claude-code', 'Claude Code', false)],
    });
    const uninstallSpy = vi.spyOn(skillsApi, 'uninstallSkill');
    const removeSpy = vi.spyOn(skillsApi, 'removeUnmanagedSkill').mockResolvedValue({ ok: true });
    const infoSpy = vi.spyOn(appToast, 'info');

    const { dom, host, render } = mountUi(
      <LocalSkillsView
        librarySkills={[]}
        clientTargets={[...CLIENT_TARGETS, makeClientTarget('claude-code', 'Claude Code', false)]}
      />,
    );
    await render();

    const sharedCard = byAttr(host, 'data-local-skill-card', 'shared-only');
    await act(async () => byAttr(sharedCard, 'data-strip-drawer-toggle', 'true')?.click());
    const openCodeBtn = byAttr(sharedCard, 'data-strip-client-id', 'opencode');
    expect(openCodeBtn?.getAttribute('data-client-status')).toBe('via_shared');
    await act(async () => {
      openCodeBtn?.click();
      await flush();
    });
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(uninstallSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')).toBeNull();

    const soloCard = byAttr(host, 'data-local-skill-card', 'gamma-solo');
    await act(async () => byAttr(soloCard, 'data-strip-drawer-toggle', 'true')?.click());
    expect(
      byAttr(sharedCard, 'data-strip-drawer-toggle', 'true')?.getAttribute('aria-expanded'),
    ).toBe('false');
    await act(async () => {
      byAttr(soloCard, 'data-strip-client-id', 'claude-code')?.click();
      await flush();
    });
    const dialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Move "gamma-solo" to Trash?');
    expect(dialog?.textContent).toContain('exist only in Claude Code');

    await act(async () => {
      byTextButton(dialog, 'Cancel')?.click();
      await flush();
    });
    expect(removeSpy).not.toHaveBeenCalled();

    await act(async () => {
      byAttr(soloCard, 'data-strip-client-id', 'claude-code')?.click();
      await flush();
    });
    const confirmDialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    await act(async () => {
      byTextButton(confirmDialog, 'Move to Trash')?.click();
      await flush();
    });
    expect(removeSpy).toHaveBeenCalledWith({ dir: '/mock/.claude-code/skills/gamma-solo' });
  });

  it('handles group strip adopt+install while skipping diff_versions, and keeps single-client filter strip interactive without opening preview', async () => {
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        makeView('shared', 'Universal Dir', []),
        makeView('cursor', 'Cursor', [
          makeEntry({ dirName: 'lark-clean', targetId: 'cursor', contentHash: 'h-clean' }),
          makeEntry({ dirName: 'lark-diff', targetId: 'cursor', contentHash: 'h-v1' }),
        ]),
        makeView('codex', 'Codex', [
          makeEntry({ dirName: 'lark-diff', targetId: 'codex', contentHash: 'h-v2' }),
        ]),
        makeView('opencode', 'OpenCode', []),
      ],
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({ targets: CLIENT_TARGETS });
    const adoptSpy = vi
      .spyOn(skillsApi, 'adoptSkills')
      .mockResolvedValue({ adopted: [makeLibSkill('lib-lark-clean', 'lark-clean')] });
    const installSpy = vi.spyOn(skillsApi, 'installSkill').mockResolvedValue({
      ok: true,
      fallbackReason: null,
      conflict: null,
    });
    const onOpenExternalPreview = vi.fn();

    const { dom, host, render } = mountUi(
      <LocalSkillsView
        librarySkills={[]}
        clientTargets={CLIENT_TARGETS}
        onOpenExternalPreview={onOpenExternalPreview}
      />,
    );
    await render();

    const header = byAttr(host, 'data-local-section-header', 'prefix:lark');
    await act(async () => byAttr(header, 'data-strip-drawer-toggle', 'true')?.click());
    const groupCodexBtn = byAttr(header, 'data-strip-client-id', 'codex');
    expect(groupCodexBtn?.getAttribute('data-client-status')).toBe('partial');

    await act(async () => {
      groupCodexBtn?.click();
      await flush();
    });
    const dialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Enable "lark" group (1 skills) for Codex');
    expect(dialog?.textContent).toContain('1 diverged skill(s) will be skipped');

    await act(async () => {
      byTextButton(dialog, 'Import & Enable')?.click();
      await flush();
    });
    expect(adoptSpy).toHaveBeenCalledTimes(1);
    expect(adoptSpy).toHaveBeenCalledWith({
      actions: [
        expect.objectContaining({
          dirName: 'lark-clean',
          chosenPath: '/mock/.cursor/skills/lark-clean',
          replaceOriginalWithLink: true,
        }),
      ],
    });
    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(installSpy).toHaveBeenCalledWith('lib-lark-clean', {
      targetKind: 'client',
      targetId: 'codex',
      forceOverwrite: false,
    });

    await render(
      <LocalSkillsView
        librarySkills={[]}
        clientTargets={CLIENT_TARGETS}
        activeTargetId="cursor"
        onOpenExternalPreview={onOpenExternalPreview}
      />,
    );
    const cleanCard = byAttr(host, 'data-local-skill-card', 'lark-clean');
    await act(async () => byAttr(cleanCard, 'data-strip-drawer-toggle', 'true')?.click());
    const cleanCardStrip = byAttr(cleanCard, 'data-agent-icon-strip', 'true');
    expect(cleanCardStrip).not.toBeNull();
    await act(async () => {
      byAttr(cleanCardStrip, 'data-strip-client-id', 'opencode')?.click();
      await flush();
    });
    expect(onOpenExternalPreview).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')?.textContent).toContain(
      'Enable "lark-clean" for OpenCode',
    );
  });

  it('shows Remove failed toast and invalidates stale cache on 400 disable failure, plus runs >= 2 group enable via async batch queue', async () => {
    const listClientsSpy = vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        makeView('shared', 'Universal Dir', []),
        makeView('cursor', 'Cursor', [
          makeEntry({ dirName: 'lark-one', targetId: 'cursor', contentHash: 'h1' }),
          makeEntry({ dirName: 'lark-two', targetId: 'cursor', contentHash: 'h2' }),
        ]),
        makeView('codex', 'Codex', []),
      ],
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({ targets: CLIENT_TARGETS });
    vi.spyOn(skillsApi, 'removeUnmanagedSkill').mockRejectedValueOnce(
      new ApiError('cannot trash a managed skill installation slot; uninstall it instead', 400),
    );
    const errorToastSpy = vi.spyOn(appToast, 'error');
    const adoptSpy = vi
      .spyOn(skillsApi, 'adoptSkills')
      .mockResolvedValueOnce({ adopted: [makeLibSkill('lib-1', 'lark-one')] })
      .mockResolvedValueOnce({ adopted: [makeLibSkill('lib-2', 'lark-two')] });
    const installSpy = vi.spyOn(skillsApi, 'installSkill').mockResolvedValue({
      ok: true,
      fallbackReason: null,
      conflict: null,
    });

    const { dom, host, render } = mountUi(
      <SkillBatchJobProvider>
        <LocalSkillsView librarySkills={[]} clientTargets={CLIENT_TARGETS} />
      </SkillBatchJobProvider>,
    );
    await render();
    const initialListCalls = listClientsSpy.mock.calls.length;

    const card = byAttr(host, 'data-local-skill-card', 'lark-one');
    await act(async () => byAttr(card, 'data-strip-drawer-toggle', 'true')?.click());
    await act(async () => {
      byAttr(card, 'data-strip-client-id', 'cursor')?.click();
      await flush();
    });
    const removeDialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    await act(async () => {
      byTextButton(removeDialog, 'Move to Trash')?.click();
      await flush();
    });
    expect(errorToastSpy).toHaveBeenCalledWith(
      'Remove failed',
      expect.stringContaining('cannot trash a managed skill installation slot'),
    );
    expect(listClientsSpy.mock.calls.length).toBeGreaterThan(initialListCalls);

    const header = byAttr(host, 'data-local-section-header', 'prefix:lark');
    await act(async () => byAttr(header, 'data-strip-drawer-toggle', 'true')?.click());
    await act(async () => {
      byAttr(header, 'data-strip-client-id', 'codex')?.click();
      await flush();
    });
    const groupDialog = byAttr(dom.doc.body, 'data-testid', 'mock-dialog');
    await act(async () => {
      byTextButton(groupDialog, 'Import & Enable')?.click();
      await flush();
    });
    expect(byAttr(dom.doc.body, 'data-testid', 'mock-dialog')).toBeNull();
    expect(adoptSpy).toHaveBeenCalledTimes(2);
    expect(installSpy).toHaveBeenCalledTimes(2);
  });
});
