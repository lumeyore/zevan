import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { SkillBatchJobProvider } from '@/lib/skill-batch-jobs';
import type {
  InstallSkillResponse,
  SkillClientDto,
  SkillSummaryDto,
  SkillsListResponse,
} from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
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

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    description: string;
    confirmText?: string;
    children?: ReactNode;
    onConfirm: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
  }) =>
    p.open ? (
      <div data-mock-confirm="true">
        <div data-confirm-title="true">{p.title}</div>
        <div data-confirm-desc="true">{p.description}</div>
        {p.children}
        <button type="button" data-confirm-cancel="true" onClick={() => p.onOpenChange(false)}>
          Cancel
        </button>
        <button type="button" data-confirm-ok="true" onClick={() => void p.onConfirm()}>
          {p.confirmText ?? 'Confirm'}
        </button>
      </div>
    ) : null,
}));

import { SkillsLibraryView } from './SkillsLibraryView';

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function makeTarget(id: string, displayName: string): SkillClientDto {
  return {
    id,
    targetKind: id === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    globalDir: `/mock/${id}`,
    defaultGlobalDir: `/mock/${id}`,
    projectRelDir: `.${id}/skills`,
    hasPathOverride: false,
  };
}

function makeRepoSkill(id: string, dirName: string, hash: string): SkillSummaryDto {
  return {
    id,
    dirName,
    displayName: dirName,
    description: `${dirName} description`,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/toolbox',
    hasUpstreamUpdate: false,
    contentHash: hash,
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

describe('Group / batch symlink takeover pops a single upfront summary confirmation', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listProjects.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  it('coalesces 3 identical local copies + 1 differing copy into exactly 1 upfront confirm and enqueues all 3 in one batch job', async () => {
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

    const skills = [
      makeRepoSkill('s1', 'skill-one', 'h1'),
      makeRepoSkill('s2', 'skill-two', 'h2'),
      makeRepoSkill('s3', 'skill-three', 'h3'),
      makeRepoSkill('s4', 'skill-diff', 'h4'),
    ];
    const listRes: SkillsListResponse = {
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/shared',
      skills,
      tags: [],
      targets: [makeTarget('shared', 'Universal Dir'), makeTarget('cursor', 'Cursor')],
      groupNotes: {},
    };
    mocks.listSkills.mockResolvedValue(listRes);
    mocks.listSkillClients.mockResolvedValue({ targets: listRes.targets });

    mocks.installSkill.mockImplementation(
      async (
        skillId: string,
        payload: { forceOverwrite?: boolean },
      ): Promise<InstallSkillResponse> => {
        if (payload.forceOverwrite) {
          return { ok: true, fallbackReason: null, conflict: null };
        }
        const matched = skills.find((s) => s.id === skillId);
        if (!matched) throw new Error(`Missing test skill ${skillId}`);
        return {
          ok: false,
          fallbackReason: null,
          conflict: {
            skillId,
            dirName: matched.dirName,
            targetKind: 'client',
            targetId: 'cursor',
            targetClientId: '',
            targetPath: `/mock/cursor/${matched.dirName}`,
            existingFileCount: 2,
            existingHash: skillId === 's4' ? 'different-hash' : matched.contentHash,
            gitTracked: false,
          },
        };
      },
    );

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <TooltipProvider delay={0}>
            <SkillBatchJobProvider>
              <SkillsLibraryView onOpenSkill={vi.fn()} />
              <ToastHost />
            </SkillBatchJobProvider>
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Expand group strip header and click Cursor to trigger 4-skill group batch install
    const groupHeader = byAttr(host, 'data-repo-section-header');
    expect(groupHeader).not.toBeNull();
    if (!groupHeader) return;
    await act(async () => {
      byAttr(groupHeader, 'data-strip-drawer-toggle', 'true')?.click();
    });
    await flush();

    const cursorBtn = byAttr(groupHeader, 'data-strip-client-id', 'cursor');
    expect(cursorBtn).not.toBeNull();
    await act(async () => {
      cursorBtn?.click();
    });
    await flush();

    // Exactly ONE upfront summary confirmation dialog listing all 3 identical copies + 1 skipped differing item
    const dialog = byAttr(host, 'data-mock-confirm', 'true');
    expect(dialog).not.toBeNull();
    if (!dialog) return;
    const batchItems = dialog.findAll((el) => el.hasAttribute('data-conflict-batch-item'));
    expect(batchItems).toHaveLength(3);
    expect(byAttr(dialog, 'data-conflict-batch-skipped', 'true')?.textContent).toContain('1');

    // Clicking Confirm ONCE immediately closes the dialog and runs all 3 with forceOverwrite: true (zero follow-up popups)
    mocks.installSkill.mockClear();
    await act(async () => {
      byAttr(dialog, 'data-confirm-ok', 'true')?.click();
    });
    expect(byAttr(host, 'data-mock-confirm', 'true')).toBeNull();

    await flush();
    expect(byAttr(host, 'data-mock-confirm', 'true')).toBeNull();
    expect(mocks.installSkill).toHaveBeenCalledTimes(3);
    expect(mocks.installSkill.mock.calls.map((c) => [c[0], c[1].forceOverwrite])).toEqual([
      ['s1', true],
      ['s2', true],
      ['s3', true],
    ]);
  });
});
