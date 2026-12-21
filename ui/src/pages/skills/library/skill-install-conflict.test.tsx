import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type {
  InstallSkillResponse,
  SkillClientDto,
  SkillDriftDiffResponse,
  SkillSummaryDto,
  SkillsListResponse,
} from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  syncSkillInstall: vi.fn(),
  repairSkillInstall: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  openSkillPath: vi.fn(),
  compareSkillDrift: vi.fn(),
  resolveSkillDrift: vi.fn(),
  listSkillClients: vi.fn(),
  listProjects: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    syncSkillInstall: mocks.syncSkillInstall,
    repairSkillInstall: mocks.repairSkillInstall,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
    openSkillPath: mocks.openSkillPath,
    compareSkillDrift: mocks.compareSkillDrift,
    resolveSkillDrift: mocks.resolveSkillDrift,
    listSkillClients: mocks.listSkillClients,
  };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    listProjects: mocks.listProjects,
  };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) =>
      open ? (
        <div data-mock-dialog="true">
          {children}
          {onOpenChange ? (
            <button type="button" data-mock-dialog-close="true" onClick={() => onOpenChange(false)}>
              Close dialog
            </button>
          ) : null}
        </div>
      ) : null,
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

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    description: string;
    confirmText?: string;
    destructive?: boolean;
    hideConfirm?: boolean;
    children?: ReactNode;
    onConfirm: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
  }) =>
    p.open ? (
      <div
        data-mock-confirm="true"
        data-confirm-destructive={p.destructive === false ? 'false' : 'true'}
      >
        <div data-confirm-title="true">{p.title}</div>
        <div data-confirm-desc="true">{p.description}</div>
        {p.children}
        <button type="button" data-confirm-cancel="true" onClick={() => p.onOpenChange(false)}>
          Cancel
        </button>
        {!p.hideConfirm ? (
          <button type="button" data-confirm-ok="true" onClick={() => void p.onConfirm()}>
            {p.confirmText ?? 'Confirm'}
          </button>
        ) : null}
      </div>
    ) : null,
}));

import { SkillDetailTargetsTab } from './SkillDetailTargetsTab';
import { SkillInstallModal } from './SkillInstallModal';
import { SkillsLibraryView } from './SkillsLibraryView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function makeTarget(id: string, displayName: string, rel: string): SkillClientDto {
  return {
    id,
    targetKind: id === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    globalDir: `/mock/${rel}`,
    defaultGlobalDir: `/mock/${rel}`,
    projectRelDir: rel,
    hasPathOverride: false,
  };
}

function makeSkill(overrides?: Partial<SkillSummaryDto>): SkillSummaryDto {
  return {
    id: 'skill-alpha',
    dirName: 'alpha-reviewer',
    displayName: 'Alpha Reviewer',
    description: 'Reviews pull requests.',
    variantNote: 'mainline',
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: '/library/alpha-reviewer',
    contentHash: 'hash-lib-1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
    ...overrides,
  };
}

const msgText = (key: string): string => (enBundle.messages as Record<string, string>)[key] ?? key;

describe('Library install conflict UX (snapshot protection, version compare, and empty CTA)', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    mocks.listSkillClients.mockResolvedValue({
      targets: [
        makeTarget('shared', 'Shared', '.agents/skills'),
        makeTarget('cursor', 'Cursor', '.cursor/skills'),
      ],
    });
    mocks.listProjects.mockResolvedValue({ items: [] });
    mocks.compareSkillDrift.mockResolvedValue({
      librarySkillId: 'skill-alpha',
      libraryHash: 'hash-lib-1',
      targetHash: 'hash-target-diff',
      targetPath: '/mock/.cursor/skills/alpha-reviewer',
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
    } satisfies SkillDriftDiffResponse);
    mocks.resolveSkillDrift.mockResolvedValue({
      skill: makeSkill(),
      actionTaken: 'library_wins',
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
  });

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            {node}
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('shows auto-snapshot note and Compare Versions modal on differing AgentIconStrip conflict, and calm takeover when hashes match', async () => {
    const skill = makeSkill();
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [skill],
      tags: [],
      targets: [
        makeTarget('shared', 'Shared', '.agents/skills'),
        makeTarget('cursor', 'Cursor', '.cursor/skills'),
      ],
      groupNotes: {},
    } satisfies SkillsListResponse);

    await renderNode(<SkillsLibraryView onOpenSkill={vi.fn()} />);

    const stripToggle = must(
      byAttr(container, 'data-strip-drawer-toggle', 'true'),
      'strip drawer toggle',
    );
    await act(async () => stripToggle.click());

    const cursorBtn = must(
      byAttr(container, 'data-strip-client-id', 'cursor'),
      'cursor strip button',
    );

    // Differing existingHash surfaces snapshot protection and Compare Versions
    mocks.installSkill.mockResolvedValueOnce({
      ok: false,
      install: null,
      fallbackReason: null,
      conflict: {
        skillId: 'skill-alpha',
        targetKind: 'client',
        targetId: 'cursor',
        targetClientId: 'cursor',
        dirName: 'alpha-reviewer',
        targetPath: '/mock/.cursor/skills/alpha-reviewer',
        existingHash: 'hash-different',
        existingFileCount: 3,
      },
    } satisfies InstallSkillResponse);

    await act(async () => cursorBtn.click());
    await flush();

    const confirmBox = must(byAttr(container, 'data-mock-confirm', 'true'), 'conflict confirm');
    expect(confirmBox.getAttribute('data-confirm-destructive')).toBe('true');
    expect(byAttr(confirmBox, 'data-confirm-desc', 'true')?.textContent).toBe(
      msgText('skills.install.conflictDiffContentNote'),
    );
    expect(byAttr(confirmBox, 'data-conflict-snapshot-note', 'true')?.textContent).toContain(
      msgText('skills.install.conflictSnapshotNote'),
    );
    expect(byAttr(confirmBox, 'data-conflict-target-path', 'true')?.textContent).toBe(
      '/mock/.cursor/skills/alpha-reviewer',
    );

    const compareBtn = must(
      byAttr(confirmBox, 'data-conflict-compare-btn', 'true'),
      'compare versions button',
    );
    expect(compareBtn.textContent).toContain(msgText('skills.install.conflictCompareBtn'));

    await act(async () => compareBtn.click());
    await flush();

    expect(mocks.compareSkillDrift).toHaveBeenCalledWith({
      targetPath: '/mock/.cursor/skills/alpha-reviewer',
      librarySkillId: 'skill-alpha',
    });
    expect(byAttr(container, 'data-skill-drift-modal', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-mock-confirm', 'true')).toBeNull();

    // Closing compare modal without resolving returns to the conflict confirmation dialog
    await act(async () =>
      must(byAttr(container, 'data-mock-dialog-close', 'true'), 'close compare').click(),
    );
    await flush();
    expect(byAttr(container, 'data-mock-confirm', 'true')).not.toBeNull();

    // Reopen compare and resolve drift -> clears conflict and refreshes library
    await act(async () =>
      must(byAttr(container, 'data-conflict-compare-btn', 'true'), 'compare again').click(),
    );
    await flush();
    await act(async () =>
      must(byAttr(container, 'data-drift-resolve', 'library_wins'), 'resolve library_wins').click(),
    );
    await flush();

    expect(mocks.resolveSkillDrift).toHaveBeenCalledWith({
      targetPath: '/mock/.cursor/skills/alpha-reviewer',
      librarySkillId: 'skill-alpha',
      resolution: 'library_wins',
      variantNote: null,
    });
    expect(byAttr(container, 'data-skill-drift-modal', 'true')).toBeNull();
    expect(byAttr(container, 'data-mock-confirm', 'true')).toBeNull();

    // Matching existingHash renders calm identical-copy confirmation without Compare Versions
    mocks.installSkill.mockResolvedValueOnce({
      ok: false,
      install: null,
      fallbackReason: null,
      conflict: {
        skillId: 'skill-alpha',
        targetKind: 'client',
        targetId: 'cursor',
        targetClientId: 'cursor',
        dirName: 'alpha-reviewer',
        targetPath: '/mock/.cursor/skills/alpha-reviewer',
        existingHash: 'hash-lib-1',
        existingFileCount: 2,
      },
    } satisfies InstallSkillResponse);

    await act(async () => cursorBtn.click());
    await flush();

    const calmConfirm = must(byAttr(container, 'data-mock-confirm', 'true'), 'calm confirm');
    expect(calmConfirm.getAttribute('data-confirm-destructive')).toBe('false');
    expect(byAttr(calmConfirm, 'data-confirm-desc', 'true')?.textContent).toBe(
      msgText('skills.install.conflictSameContentNote'),
    );
    expect(byAttr(calmConfirm, 'data-conflict-snapshot-note', 'true')).toBeNull();
    expect(byAttr(calmConfirm, 'data-conflict-compare-btn', 'true')).toBeNull();
  });

  it('differentiates identical vs differing unmanaged locations in SkillDetailTargetsTab', async () => {
    const onRefresh = vi.fn();
    await renderNode(
      <SkillDetailTargetsTab
        skill={makeSkill()}
        unmanagedLocations={[
          {
            targetId: 'codex',
            targetLabel: 'Codex',
            path: '/mock/.codex/skills/alpha-reviewer',
            sameContent: true,
            isSymlink: false,
            targetKind: 'client',
            targetClientId: 'codex',
            iconId: 'codex',
          },
          {
            targetId: 'cursor',
            targetLabel: 'Cursor',
            path: '/mock/.cursor/skills/alpha-reviewer',
            sameContent: false,
            isSymlink: false,
            targetKind: 'client',
            targetClientId: 'cursor',
            iconId: 'cursor',
          },
        ]}
        onOpenDirectory={vi.fn()}
        onSyncAllStale={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    // Same-content unmanaged takeover shows calm copy without snapshot warning or Compare Versions
    await act(async () =>
      must(byAttr(container, 'data-unmanaged-takeover-btn', 'codex'), 'codex takeover').click(),
    );
    await flush();
    const sameConfirm = must(byAttr(container, 'data-mock-confirm', 'true'), 'same takeover');
    expect(sameConfirm.getAttribute('data-confirm-destructive')).toBe('false');
    expect(byAttr(sameConfirm, 'data-confirm-desc', 'true')?.textContent).toBe(
      msgText('skills.install.conflictSameContentNote'),
    );
    expect(byAttr(sameConfirm, 'data-conflict-snapshot-note', 'true')).toBeNull();
    expect(byAttr(sameConfirm, 'data-conflict-compare-btn', 'true')).toBeNull();

    await act(async () =>
      must(byAttr(sameConfirm, 'data-confirm-cancel', 'true'), 'cancel same').click(),
    );
    await flush();

    // Differing unmanaged takeover shows snapshot protection and opens Compare Versions
    await act(async () =>
      must(byAttr(container, 'data-unmanaged-takeover-btn', 'cursor'), 'cursor takeover').click(),
    );
    await flush();
    const diffConfirm = must(byAttr(container, 'data-mock-confirm', 'true'), 'diff takeover');
    expect(diffConfirm.getAttribute('data-confirm-destructive')).toBe('true');
    expect(byAttr(diffConfirm, 'data-conflict-snapshot-note', 'true')?.textContent).toContain(
      msgText('skills.install.conflictSnapshotNote'),
    );
    await act(async () =>
      must(byAttr(diffConfirm, 'data-conflict-compare-btn', 'true'), 'compare diff').click(),
    );
    await flush();
    expect(mocks.compareSkillDrift).toHaveBeenCalledWith({
      targetPath: '/mock/.cursor/skills/alpha-reviewer',
      librarySkillId: 'skill-alpha',
    });
    await act(async () =>
      must(
        byAttr(container, 'data-drift-resolve', 'target_wins_writeback'),
        'resolve writeback',
      ).click(),
    );
    await flush();
    expect(onRefresh).toHaveBeenCalled();
  });

  it('exposes snapshot protection and Compare Versions inside SkillInstallModal conflicts', async () => {
    const onUpdated = vi.fn();
    const onOpenChange = vi.fn();
    const installSkillTargets = vi.fn().mockResolvedValueOnce({
      skillId: 'skill-alpha',
      createdLibraryCopy: false,
      succeededCount: 0,
      conflictCount: 1,
      failedCount: 0,
      results: [
        {
          targetKind: 'client',
          targetId: 'cursor',
          targetClientId: 'cursor',
          targetName: 'Cursor',
          targetPath: '/mock/.cursor/skills/alpha-reviewer',
          status: 'conflict',
          conflict: {
            skillId: 'skill-alpha',
            targetKind: 'client',
            targetId: 'cursor',
            targetClientId: 'cursor',
            dirName: 'alpha-reviewer',
            targetPath: '/mock/.cursor/skills/alpha-reviewer',
            existingHash: 'hash-different',
            existingFileCount: 2,
          },
        },
      ],
    });

    await renderNode(
      <SkillInstallModal
        open
        onOpenChange={onOpenChange}
        skill={makeSkill()}
        clients={[makeTarget('cursor', 'Cursor', '.cursor/skills')]}
        projects={[]}
        executor={{ installSkillTargets }}
        onUpdated={onUpdated}
      />,
    );

    await act(async () =>
      must(byAttr(container, 'data-install-target-option', 'client:cursor'), 'cursor opt').click(),
    );
    await act(async () =>
      must(byAttr(container, 'data-skill-install-submit', 'true'), 'submit install').click(),
    );
    await flush();

    const modalConfirm = must(byAttr(container, 'data-mock-confirm', 'true'), 'install conflict');
    expect(byAttr(modalConfirm, 'data-conflict-snapshot-note', 'true')?.textContent).toContain(
      msgText('skills.install.conflictSnapshotNote'),
    );
    await act(async () =>
      must(byAttr(modalConfirm, 'data-conflict-compare-btn', 'true'), 'modal compare').click(),
    );
    await flush();

    await act(async () =>
      must(byAttr(container, 'data-drift-resolve', 'library_wins'), 'resolve modal drift').click(),
    );
    await flush();
    expect(onUpdated).toHaveBeenCalledWith('skill-alpha');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('wires empty-state secondary CTA to onSwitchToLocal when provided', async () => {
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [],
      tags: [],
      targets: [],
      groupNotes: {},
    } satisfies SkillsListResponse);

    const onSwitchToLocal = vi.fn();
    await renderNode(
      <SkillsLibraryView
        onOpenSkill={vi.fn()}
        onOpenAddModal={vi.fn()}
        onSwitchToLocal={onSwitchToLocal}
      />,
    );

    const switchBtn = must(byAttr(container, 'data-library-empty-local', 'true'), 'switch local');
    expect(byAttr(container, 'data-library-empty-scan', 'true')).toBeNull();
    expect(switchBtn.textContent).toContain(enBundle.messages['skills.tabs.local']);
    await act(async () => switchBtn.click());
    expect(onSwitchToLocal).toHaveBeenCalledTimes(1);
  });
});
