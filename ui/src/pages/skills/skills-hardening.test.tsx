import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { hasOpenLayer } from '@/lib/layers';
import { clearPageCache } from '@/lib/page-cache';
import type { SkillClientDto, SkillDetailResponse, SkillSummaryDto } from '@/lib/skills-api';
import { appToast, ToastHost } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  fetchSkillDetail: vi.fn(),
  readSkillFile: vi.fn(),
  deleteSkillFile: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  syncStaleSkills: vi.fn(),
  diffSkillVersion: vi.fn(),
  batchDeleteSkills: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await import('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    fetchSkillDetail: mocks.fetchSkillDetail,
    readSkillFile: mocks.readSkillFile,
    deleteSkillFile: mocks.deleteSkillFile,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
    syncStaleSkills: mocks.syncStaleSkills,
    diffSkillVersion: mocks.diffSkillVersion,
    batchDeleteSkills: mocks.batchDeleteSkills,
  };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-mock-dialog': 'true' }, children) : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    onConfirm: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
  }) =>
    p.open
      ? createElement(
          'div',
          { 'data-mock-confirm': 'true' },
          createElement('span', null, p.title),
          createElement(
            'button',
            { type: 'button', 'data-confirm-cancel': 'true', onClick: () => p.onOpenChange(false) },
            'Cancel',
          ),
          createElement(
            'button',
            { type: 'button', 'data-confirm-ok': 'true', onClick: () => void p.onConfirm() },
            'Confirm',
          ),
        )
      : null,
}));

vi.mock('@/components/ui/controls', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      disabled,
      ...rest,
      onClick: (ev: unknown) => {
        (rest.onClick as ((event: unknown) => void) | undefined)?.(ev);
        onCheckedChange?.(!checked);
      },
    }),
}));

import { SkillDetailVersionsTab } from './library/SkillDetailVersionsTab';
import { SkillDetailView } from './library/SkillDetailView';

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function makeTarget(
  id: string,
  name: string,
  dir: string,
  opts: Partial<SkillClientDto> = {},
): SkillClientDto {
  return {
    id,
    targetKind: id === 'shared' ? 'shared' : 'client',
    displayName: name,
    iconId: id,
    isCustom: false,
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    globalDir: dir,
    defaultGlobalDir: dir,
    projectRelDir: '.agents/skills',
    hasPathOverride: false,
    ...opts,
  };
}

function makeSkill(
  id: string,
  dirName: string,
  overrides: Partial<SkillSummaryDto> = {},
): SkillSummaryDto {
  return {
    id,
    dirName,
    displayName: dirName,
    description: `Description for ${dirName}`,
    variantNote: null,
    sourceType: 'blank',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: `/lib/${dirName}`,
    contentHash: 'hash1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000000,
    ...overrides,
  };
}

describe('Skills Round-2 Hardening Regressions', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
    vi.restoreAllMocks();
  });

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            {node}
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('treats Zed via_shared gently, supports uninstall Undo after unmount, and avoids false All-enable toast in SkillDetailView', async () => {
    const zed = makeTarget('zed', 'Zed', '~/.agents/skills', { readsGlobalUniversal: true });
    const codex = makeTarget('codex', 'Codex', '~/.codex/skills', { readsGlobalUniversal: false });
    const shared = makeTarget('shared', 'Shared', '~/.agents/skills');
    const sharedInst = {
      id: 'inst-sh',
      skillId: 's-alpha',
      targetKind: 'shared' as const,
      targetId: 'shared',
      targetClientId: 'shared',
      targetName: 'Shared',
      iconId: 'shared',
      targetPath: '~/.agents/skills/alpha',
      mode: 'link' as const,
      health: 'ok' as const,
      readsShared: true,
      gitExcluded: false,
      contentHash: 'h1',
      installedAt: 1700000000,
    };
    const codexInst = {
      ...sharedInst,
      id: 'inst-codex',
      targetKind: 'client' as const,
      targetId: 'codex',
      targetClientId: 'codex',
      targetName: 'Codex',
      iconId: 'codex',
      targetPath: '~/.codex/skills/alpha',
      readsShared: false,
    };
    mocks.listSkillClients.mockResolvedValue({ targets: [shared, zed, codex] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      content: '# Alpha',
      contentHash: 'h1',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: 7,
    });
    mocks.fetchSkillDetail.mockImplementation(async (skillId: string) => ({
      skill:
        skillId === 's-alpha'
          ? makeSkill('s-alpha', 'alpha', {
              installs: [sharedInst, codexInst],
              indirectClients: ['zed'],
            })
          : makeSkill('s-beta', 'beta'),
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 7, contentHash: 'h1' }],
      versions: [],
    }));
    mocks.uninstallSkill.mockResolvedValue(undefined);
    mocks.installSkill.mockResolvedValue({
      ok: true,
      install: codexInst,
      fallbackReason: null,
      conflict: null,
    });
    mocks.toggleAllSkillClients.mockResolvedValue({
      enabled: true,
      installedTargets: [],
      removedTargets: [],
      skippedSharedReaders: ['zed'],
      conflicts: [
        {
          skillId: 's-beta',
          targetKind: 'shared',
          targetId: 'shared',
          targetClientId: '',
          dirName: 'beta',
          targetPath: '~/.agents/skills/beta',
          existingHash: 'old',
          existingFileCount: 1,
        },
      ],
      fallbackReasons: [],
    });

    const infoSpy = vi.spyOn(appToast, 'info');
    await renderNode(<SkillDetailView skillId="s-alpha" onBack={vi.fn()} />);

    // Clicking via_shared Zed shows info toast instead of calling installSkill
    const zedBtn = container.findFirst((el) => el.getAttribute('data-strip-client-id') === 'zed');
    await act(async () => {
      zedBtn?.click();
    });
    expect(mocks.installSkill).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('Zed'));

    // Uninstalling Codex surfaces global ToastHost Undo that stays actionable after unmount
    const codexBtn = container.findFirst(
      (el) => el.getAttribute('data-strip-client-id') === 'codex',
    );
    await act(async () => {
      codexBtn?.click();
    });
    await flush();
    expect(mocks.uninstallSkill).toHaveBeenCalledWith('s-alpha', {
      targetKind: 'client',
      targetId: 'codex',
    });

    // Unmount detail view before clicking Undo in global ToastHost
    await renderNode(<div />);
    const undoBtn = container.ownerDocument.body.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Undo',
    );
    expect(undoBtn).not.toBeNull();
    await act(async () => {
      undoBtn?.click();
    });
    await flush();
    expect(mocks.installSkill).toHaveBeenCalledWith('s-alpha', {
      targetKind: 'client',
      targetId: 'codex',
      mode: 'link',
      forceOverwrite: false,
    });

    // Clicking All on beta when installedTargets=[] and conflicts>0 skips allEnabledToast
    infoSpy.mockClear();
    await renderNode(<SkillDetailView skillId="s-beta" onBack={vi.fn()} />);
    const betaAllBtn = container.findFirst((el) => el.getAttribute('data-strip-all') === 'true');
    await act(async () => {
      betaAllBtn?.click();
    });
    await flush();
    expect(infoSpy).not.toHaveBeenCalledWith(
      enBundle.messages['skills.library.allEnabledToast'],
      expect.anything(),
    );
  });

  it('keeps Escape non-blocking for layers and surfaces sync errors in SkillDetailView', async () => {
    const activeHandlers = new Set<(ev: KeyboardEvent) => void>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      if (type === 'keydown' && typeof fn === 'function') {
        activeHandlers.add(fn as (ev: KeyboardEvent) => void);
      }
      origAdd(type, fn, opts);
    }) as typeof window.addEventListener);
    vi.spyOn(window, 'removeEventListener').mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) => {
      if (type === 'keydown' && typeof fn === 'function') {
        activeHandlers.delete(fn as (ev: KeyboardEvent) => void);
      }
      origRemove(type, fn, opts);
    }) as typeof window.removeEventListener);

    const detailRes: SkillDetailResponse = {
      skill: makeSkill('s1', 'demo', {
        hasStaleCopy: true,
        installs: [
          {
            id: 'inst-stale',
            skillId: 's1',
            targetKind: 'client',
            targetId: 'cursor',
            targetClientId: 'cursor',
            targetName: 'Cursor',
            iconId: 'cursor',
            targetPath: '/tmp/.cursor/skills/demo',
            mode: 'copy',
            health: 'stale',
            readsShared: false,
            gitExcluded: false,
            contentHash: 'old',
            installedAt: 1700000000,
          },
        ],
      }),
      files: [
        {
          relPath: 'SKILL.md',
          sizeBytes: 20,
          isBinary: false,
          isTooLarge: false,
          contentHash: 'h1',
        },
        {
          relPath: 'notes.md',
          sizeBytes: 12,
          isBinary: false,
          isTooLarge: false,
          contentHash: 'h2',
        },
      ],
      versions: [
        {
          id: 'v2',
          skillId: 's1',
          versionNum: 2,
          trigger: 'edit',
          contentHash: 'hv2',
          fileCount: 2,
          totalBytes: 32,
          createdAt: 1700000010,
        },
      ],
    };
    mocks.fetchSkillDetail.mockResolvedValue(detailRes);
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Initial',
      sizeBytes: 9,
      isBinary: false,
      isTooLarge: false,
    });
    mocks.syncStaleSkills.mockResolvedValue({
      syncedCount: 0,
      syncedInstallIds: [],
      errors: ['permission denied'],
    });
    mocks.diffSkillVersion.mockResolvedValue({
      diffs: [
        {
          relPath: 'SKILL.md',
          status: 'modified',
          isBinary: false,
          addedLines: 1,
          removedLines: 1,
          unifiedDiff: '@@ -1 +1 @@\n-old\n+new\n',
        },
      ],
    });

    const errorSpy = vi.spyOn(appToast, 'error');
    const onBack = vi.fn();
    await renderNode(<SkillDetailView skillId="s1" onBack={onBack} />);

    // Detail view does NOT push an open layer blocking Ctrl+K/Ctrl+B
    expect(hasOpenLayer()).toBe(false);

    // Clicking Sync Copies with errors surfaces error toast instead of green success
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-detail-sync-stale') === 'true')?.click();
    });
    await flush();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('failed'), 'permission denied');

    // Escape triggers onBack cleanly when clean
    await act(async () => {
      for (const h of activeHandlers) {
        h({
          key: 'Escape',
          defaultPrevented: false,
          preventDefault: vi.fn(),
        } as unknown as KeyboardEvent);
      }
    });
    expect(onBack).toHaveBeenCalledTimes(1);

    // History diff displays Current Files -> v2 (matching backend live -> vN)
    await renderNode(
      <SkillDetailVersionsTab skillId="s1" versions={detailRes.versions} onRestored={vi.fn()} />,
    );
    await flush();
    expect(container.textContent).toContain(enBundle.messages['skills.detail.liveDirLabel']);
    expect(container.textContent).toContain('v2');
  });
});
