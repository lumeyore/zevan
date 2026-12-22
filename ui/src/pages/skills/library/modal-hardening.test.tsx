import { act, createElement, type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillSummaryDto } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  compareSkillDrift: vi.fn(),
  inspectArchiveSkills: vi.fn(),
  inspectLocalSkills: vi.fn(),
  pickSkillDirectory: vi.fn(),
  pickSkillArchive: vi.fn(),
  isTauriDesktop: vi.fn(() => false),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await import('@/lib/skills-api');
  return {
    ...actual,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    compareSkillDrift: mocks.compareSkillDrift,
    inspectArchiveSkills: mocks.inspectArchiveSkills,
    inspectLocalSkills: mocks.inspectLocalSkills,
    pickSkillDirectory: mocks.pickSkillDirectory,
    pickSkillArchive: mocks.pickSkillArchive,
    isTauriDesktop: mocks.isTauriDesktop,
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
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

import { SkillAddModal } from './SkillAddModal';
import { SkillInstallModal } from './SkillInstallModal';
import { SkillVersionCompareModal } from './SkillVersionCompareModal';

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function makeSkill(id: string, dirName: string): SkillSummaryDto {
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
  };
}

function RefreshSkillInstallHarness({
  onOpenChange,
  installSkillTargets,
}: {
  onOpenChange: (open: boolean) => void;
  installSkillTargets: NonNullable<
    React.ComponentProps<typeof SkillInstallModal>['executor']
  >['installSkillTargets'];
}) {
  const [skill, setSkill] = useState(() => makeSkill('s1', 'demo'));
  return (
    <SkillInstallModal
      open
      onOpenChange={onOpenChange}
      skill={skill}
      clients={[]}
      projects={[
        { id: 'alpha', name: 'Alpha', root: '/work/alpha' },
        { id: 'beta', name: 'Beta', root: '/work/beta' },
      ]}
      executor={{ installSkillTargets }}
      onUpdated={() => setSkill((prev) => ({ ...prev, updatedAt: prev.updatedAt + 1 }))}
    />
  );
}

describe('Skills Modal Hardening Regressions', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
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
          <TooltipProvider>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('disables SkillVersionCompareModal actions on loadError and guards SkillAddModal & SkillInstallModal', async () => {
    mocks.compareSkillDrift.mockRejectedValue(new Error('drift read error'));
    await renderNode(
      <SkillVersionCompareModal
        open
        onOpenChange={vi.fn()}
        targetPath="/tmp/target"
        targetName="Codex"
        librarySkillId="s1"
        librarySkillName="demo"
        libraryVariantNote="team-fork"
      />,
    );
    expect(
      container.findFirst((el) => el.getAttribute('data-drift-resolve') === 'library_wins')
        ?.disabled,
    ).toBe(true);
    expect(
      container.findFirst((el) => el.getAttribute('data-drift-resolve') === 'target_wins_writeback')
        ?.disabled,
    ).toBe(true);

    // SkillAddModal: reject archive > 64 MiB before calling inspectArchiveSkills
    await renderNode(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);
    const fileInput = container.findFirst(
      (el) =>
        el.tagName === 'INPUT' &&
        ((el as unknown as { type?: string }).type === 'file' ||
          el.getAttribute('type') === 'file'),
    );
    expect(fileInput).not.toBeNull();
    const bigFile = { name: 'huge.zip', size: 65 * 1024 * 1024 } as unknown as File;
    await act(async () => {
      const key = Object.keys(fileInput ?? {}).find((k) => k.startsWith('__reactProps$'));
      const onChange = key
        ? (fileInput as unknown as Record<string, { onChange?: (ev: unknown) => void }>)[key]
            .onChange
        : undefined;
      onChange?.({ target: { files: [bigFile], value: 'huge.zip' } });
    });
    expect(container.textContent).toContain(enBundle.messages['skills.add.archiveTooLargeError']);
    expect(mocks.inspectArchiveSkills).not.toHaveBeenCalled();

    // SkillInstallModal keeps conflict unresolved without forceOverwrite when conflict dialog cancels
    const installTargetsMock = vi.fn().mockResolvedValueOnce({
      skillId: 's1',
      createdLibraryCopy: false,
      succeededCount: 0,
      conflictCount: 1,
      failedCount: 0,
      results: [
        {
          targetKind: 'project',
          targetId: 'proj-1',
          targetClientId: '',
          targetName: 'P1',
          targetPath: '/p1/.agents/skills/demo',
          status: 'conflict',
          conflict: {
            skillId: 's1',
            targetKind: 'project',
            targetId: 'proj-1',
            targetClientId: '',
            dirName: 'demo',
            targetPath: '/p1/.agents/skills/demo',
            existingHash: 'h',
            existingFileCount: 1,
          },
        },
      ],
    });
    await renderNode(
      <SkillInstallModal
        open
        onOpenChange={vi.fn()}
        skill={makeSkill('s1', 'demo')}
        clients={[]}
        projects={[{ id: 'proj-1', name: 'P1', root: '/p1' }]}
        executor={{ installSkillTargets: installTargetsMock }}
      />,
    );
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-install-target-option') === 'project:proj-1')
        ?.click();
    });
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-skill-install-submit') === 'true')?.click();
    });
    await flush();
    expect(
      container.findFirst((el) => el.getAttribute('data-mock-confirm') === 'true'),
    ).not.toBeNull();
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-confirm-cancel') === 'true')?.click();
    });
    expect(installTargetsMock).toHaveBeenCalledTimes(1);
    expect(
      container.findFirst(
        (el) => el.getAttribute('data-install-target-conflict') === 'project:proj-1',
      ),
    ).not.toBeNull();
  });

  it('catches native picker errors, blocks double-click fallback, and drops stale picker results after close/reopen', async () => {
    mocks.isTauriDesktop.mockReturnValue(true);

    // 1. Native picker rejection is caught and surfaced in sourceError
    mocks.pickSkillDirectory.mockRejectedValueOnce(new Error('picker crashed'));
    await renderNode(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-add-pick-folder') === 'true')?.click();
    });
    await flush();
    expect(container.textContent).toContain('picker crashed');
    expect(mocks.inspectLocalSkills).not.toHaveBeenCalled();

    // 2. Rapid double-click while picking stays handled without triggering archive <input type=file> fallback
    let resolveArchive!: (val: string | null) => void;
    mocks.pickSkillArchive.mockImplementationOnce(
      () => new Promise<string | null>((r) => (resolveArchive = r)),
    );
    const fileInput = container.findFirst(
      (el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'file',
    );
    const fallbackClick = vi.fn();
    if (fileInput) (fileInput as unknown as { click: () => void }).click = fallbackClick;
    const pickArchiveBtn = container.findFirst(
      (el) => el.getAttribute('data-add-pick-archive') === 'true',
    );
    const key = Object.keys(pickArchiveBtn ?? {}).find((k) => k.startsWith('__reactProps$'));
    const onClick = key
      ? (pickArchiveBtn as unknown as Record<string, { onClick?: () => void }>)[key].onClick
      : undefined;
    await act(async () => {
      onClick?.();
      onClick?.();
    });
    expect(mocks.pickSkillArchive).toHaveBeenCalledTimes(1);
    expect(fallbackClick).not.toHaveBeenCalled();

    // 3. Close and reopen modal before pending picker resolves -> stale picked path is discarded
    await renderNode(<SkillAddModal open={false} defaultTab="local" onOpenChange={vi.fn()} />);
    await renderNode(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);
    await act(async () => resolveArchive('/stale/skill.zip'));
    await flush();
    expect(mocks.inspectArchiveSkills).not.toHaveBeenCalled();
  });

  it('adopts unmanaged skill once and retries failed target via installSkillTargets without duplicate copy', async () => {
    const adoptAndInstallSpy = vi.fn().mockResolvedValueOnce({
      skillId: 'lib-9',
      createdLibraryCopy: true,
      succeededCount: 0,
      conflictCount: 0,
      failedCount: 1,
      results: [
        {
          targetKind: 'project',
          targetId: 'proj-1',
          targetClientId: 'shared',
          targetName: 'P1',
          status: 'failed',
          errorMessage: 'permission denied',
        },
      ],
    });
    const installTargetsSpy = vi.fn().mockResolvedValueOnce({
      skillId: 'lib-9',
      createdLibraryCopy: false,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'project',
          targetId: 'proj-1',
          targetClientId: 'shared',
          targetName: 'P1',
          status: 'installed',
        },
      ],
    });
    const onOpenChange = vi.fn();

    await renderNode(
      <SkillInstallModal
        open
        onOpenChange={onOpenChange}
        unmanagedSource={{
          dirName: 'demo',
          dirPath: '/local/claude/demo',
          sourceClientId: 'claude',
        }}
        clients={[]}
        projects={[{ id: 'proj-1', name: 'P1', root: '/p1' }]}
        executor={{
          adoptAndInstallTargets: adoptAndInstallSpy,
          installSkillTargets: installTargetsSpy,
        }}
      />,
    );
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-install-target-option') === 'project:proj-1')
        ?.click();
    });
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-skill-install-submit') === 'true')?.click();
    });
    await flush();

    expect(adoptAndInstallSpy).toHaveBeenCalledTimes(1);
    expect(installTargetsSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('permission denied');

    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-install-target-retry') === 'project:proj-1')
        ?.click();
    });
    await flush();

    expect(adoptAndInstallSpy).toHaveBeenCalledTimes(1);
    expect(installTargetsSpy).toHaveBeenCalledTimes(1);
    expect(installTargetsSpy).toHaveBeenCalledWith(
      'lib-9',
      expect.objectContaining({
        targets: [expect.objectContaining({ targetKind: 'project', targetId: 'proj-1' })],
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps failed target retryable after resolving sibling conflict mid-batch when parent refreshes skill prop', async () => {
    const installTargetsMock = vi
      .fn()
      .mockResolvedValueOnce({
        skillId: 's1',
        createdLibraryCopy: false,
        succeededCount: 0,
        conflictCount: 1,
        failedCount: 1,
        results: [
          {
            targetKind: 'project',
            targetId: 'alpha',
            targetClientId: 'shared',
            targetName: 'Alpha',
            targetPath: '/work/alpha/.agents/skills/demo',
            status: 'failed',
            errorMessage: 'alpha write failed',
          },
          {
            targetKind: 'project',
            targetId: 'beta',
            targetClientId: 'shared',
            targetName: 'Beta',
            targetPath: '/work/beta/.agents/skills/demo',
            status: 'conflict',
            conflict: {
              skillId: 's1',
              targetKind: 'project',
              targetId: 'beta',
              targetClientId: 'shared',
              dirName: 'demo',
              targetPath: '/work/beta/.agents/skills/demo',
              existingHash: 'h-beta',
              existingFileCount: 2,
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        skillId: 's1',
        createdLibraryCopy: false,
        succeededCount: 1,
        conflictCount: 0,
        failedCount: 0,
        results: [
          {
            targetKind: 'project',
            targetId: 'beta',
            targetClientId: 'shared',
            targetName: 'Beta',
            targetPath: '/work/beta/.agents/skills/demo',
            status: 'installed',
          },
        ],
      })
      .mockResolvedValueOnce({
        skillId: 's1',
        createdLibraryCopy: false,
        succeededCount: 1,
        conflictCount: 0,
        failedCount: 0,
        results: [
          {
            targetKind: 'project',
            targetId: 'alpha',
            targetClientId: 'shared',
            targetName: 'Alpha',
            targetPath: '/work/alpha/.agents/skills/demo',
            status: 'installed',
          },
        ],
      });
    const onOpenChange = vi.fn();

    await renderNode(
      <RefreshSkillInstallHarness
        onOpenChange={onOpenChange}
        installSkillTargets={installTargetsMock}
      />,
    );
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-install-target-option') === 'project:alpha')
        ?.click();
      container
        .findFirst((el) => el.getAttribute('data-install-target-option') === 'project:beta')
        ?.click();
    });
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-skill-install-submit') === 'true')?.click();
    });
    await flush();

    expect(container.textContent).toContain('alpha write failed');
    expect(
      container.findFirst((el) => el.getAttribute('data-mock-confirm') === 'true'),
    ).not.toBeNull();

    // Resolving beta's conflict refreshes skill prop, yet modal stays open with alpha retryable
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-confirm-ok') === 'true')?.click();
    });
    await flush();

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(container.textContent).toContain('alpha write failed');
    const retryAlpha = container.findFirst(
      (el) => el.getAttribute('data-install-target-retry') === 'project:alpha',
    );
    expect(retryAlpha).not.toBeNull();

    await act(async () => {
      retryAlpha?.click();
    });
    await flush();

    expect(installTargetsMock).toHaveBeenCalledTimes(3);
    expect(installTargetsMock).toHaveBeenLastCalledWith('s1', {
      targets: [
        expect.objectContaining({
          targetKind: 'project',
          targetId: 'alpha',
          forceOverwrite: false,
        }),
      ],
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
