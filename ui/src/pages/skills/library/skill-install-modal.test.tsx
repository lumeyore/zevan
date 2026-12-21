import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillClientDto, SkillInstallDto, SkillSummaryDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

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

import { SkillInstallModal } from './SkillInstallModal';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function byAttr(root: MiniElement, attr: string, value: string): MiniElement | null {
  return root.findFirst((el) => el.getAttribute(attr) === value);
}

function makeInstall(
  targetKind: 'shared' | 'client' | 'project',
  targetId: string,
  targetName: string,
): SkillInstallDto {
  return {
    id: `inst-${targetKind}-${targetId}`,
    skillId: 'sk-1',
    targetKind,
    targetId,
    targetClientId: targetKind === 'project' ? 'shared' : targetId,
    targetName,
    iconId: targetId,
    targetPath: `/mock/${targetId}/demo-skill`,
    mode: 'link',
    fallbackReason: null,
    health: 'ok',
    readsShared: targetKind === 'shared',
    gitExcluded: false,
    gitTracked: false,
    gitExcludeReport: null,
    scopeConflict: null,
    shadowWarning: null,
    contentHash: 'hash-1',
    installedAt: 1700000000,
  };
}

function makeSkill(installs: SkillInstallDto[]): SkillSummaryDto {
  return {
    id: 'sk-1',
    dirName: 'demo-skill',
    displayName: 'Demo Skill',
    description: 'Sample skill for install targets modal',
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/repo',
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: '/mock/library/demo-skill',
    contentHash: 'hash-1',
    tags: [],
    installs,
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000000,
  };
}

const SAMPLE_CLIENTS: SkillClientDto[] = [
  {
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Shared Directory',
    iconId: 'shared',
    globalDir: '/mock/.agents/skills',
    defaultGlobalDir: '/mock/.agents/skills',
    projectRelDir: '.agents/skills',
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
  {
    id: 'claude-code',
    targetKind: 'client',
    displayName: 'Claude Code',
    iconId: 'claude-code',
    globalDir: '/mock/.claude/skills',
    defaultGlobalDir: '/mock/.claude/skills',
    projectRelDir: '.claude/skills',
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
  {
    id: 'codex',
    targetKind: 'client',
    displayName: 'Codex',
    iconId: 'codex',
    globalDir: '/mock/.codex/skills',
    defaultGlobalDir: '/mock/.codex/skills',
    projectRelDir: '.codex/skills',
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
  {
    id: 'cursor',
    targetKind: 'client',
    displayName: 'Cursor',
    iconId: 'cursor',
    globalDir: '/mock/.cursor/skills',
    defaultGlobalDir: '/mock/.cursor/skills',
    projectRelDir: '.cursor/skills',
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
];

const SAMPLE_PROJECTS = [
  { id: 'proj-installed', name: 'Installed Repo', root: '/mock/work/installed' },
  { id: 'proj-new', name: 'New Repo', root: '/mock/work/new' },
];

describe('SkillInstallModal already-installed target guards', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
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

  async function renderModal(node: ReactNode) {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  }

  it('disables already-installed shared, client, and project targets while keeping reads-shared and uninstalled targets selectable', async () => {
    const installSkillTargets = vi.fn().mockResolvedValue({
      skillId: 'sk-1',
      createdLibraryCopy: false,
      succeededCount: 2,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: '',
          targetName: 'Codex',
          status: 'installed',
        },
        {
          targetKind: 'project',
          targetId: 'proj-new',
          targetClientId: 'shared',
          targetName: 'New Repo',
          status: 'installed',
        },
      ],
    });

    const skill = makeSkill([
      makeInstall('shared', 'shared', 'Shared Directory'),
      makeInstall('client', 'claude-code', 'Claude Code'),
      makeInstall('project', 'proj-installed', 'Installed Repo'),
    ]);

    await renderModal(
      <SkillInstallModal
        open
        onOpenChange={vi.fn()}
        skill={skill}
        clients={SAMPLE_CLIENTS}
        projects={SAMPLE_PROJECTS}
        preselectedKeys={['shared:shared', 'client:claude-code', 'project:proj-installed']}
        executor={{ installSkillTargets }}
      />,
    );

    const installedKeys = ['shared:shared', 'client:claude-code', 'project:proj-installed'];
    for (const key of installedKeys) {
      const row = must(byAttr(container, 'data-install-target-option', key), `row ${key}`);
      const check = must(byAttr(container, 'data-install-target-check', key), `check ${key}`);
      expect(row.className).toContain('cursor-not-allowed');
      expect(row.className).toContain('opacity-60');
      expect(row.getAttribute('aria-disabled')).toBe('true');
      expect(check.disabled).toBe(true);
      expect(check.getAttribute('data-state')).toBe('checked');
    }

    // Already-installed keys are excluded from selection count even if passed via preselectedKeys
    const submitBtn = must(byAttr(container, 'data-skill-install-submit', 'true'), 'submit');
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toContain('0 Target(s)');

    // Clicking installed rows and checkboxes must not toggle them into selection
    await act(async () => {
      for (const key of installedKeys) {
        byAttr(container, 'data-install-target-option', key)?.click();
        byAttr(container, 'data-install-target-check', key)?.click();
      }
    });
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toContain('0 Target(s)');

    // Reads-shared client (not directly installed) and uninstalled project stay selectable
    const codexRow = must(byAttr(container, 'data-install-target-option', 'client:codex'));
    const codexCheck = must(byAttr(container, 'data-install-target-check', 'client:codex'));
    const newProjCheck = must(byAttr(container, 'data-install-target-check', 'project:proj-new'));
    expect(codexRow.className).not.toContain('cursor-not-allowed');
    expect(codexCheck.disabled).toBe(false);
    expect(newProjCheck.disabled).toBe(false);

    await act(async () => {
      codexRow.click();
      newProjCheck.click();
    });
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toContain('2 Target(s)');

    await act(async () => {
      submitBtn.click();
    });
    await flush();

    expect(installSkillTargets).toHaveBeenCalledTimes(1);
    expect(installSkillTargets).toHaveBeenCalledWith('sk-1', {
      targets: [
        expect.objectContaining({ targetKind: 'client', targetId: 'codex' }),
        expect.objectContaining({ targetKind: 'project', targetId: 'proj-new' }),
      ],
    });
  });
});
