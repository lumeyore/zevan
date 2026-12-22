import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import type { SkillClientDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function setControlValue(el: MiniElement | null, value: string) {
  if (!el) throw new Error('Missing control element');
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (el as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  const onChange = reactProps?.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  listUnmanagedSkillFiles: vi.fn(),
  readUnmanagedSkillFile: vi.fn(),
  removeUnmanagedSkill: vi.fn(),
  adoptSkills: vi.fn(),
  openSkillPath: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    listUnmanagedSkillFiles: mocks.listUnmanagedSkillFiles,
    readUnmanagedSkillFile: mocks.readUnmanagedSkillFile,
    removeUnmanagedSkill: mocks.removeUnmanagedSkill,
    adoptSkills: mocks.adoptSkills,
    openSkillPath: mocks.openSkillPath,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
  copyWithToast: mocks.copyWithToast,
}));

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

import { SkillDetailView } from './SkillDetailView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('Scheme A single-row external skill detail header', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;
  let docBody: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    container = dom.doc.createElement('div');
    docBody.appendChild(container);
    root = createRoot(container as unknown as Element);

    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [],
      tags: [],
      targets: [],
    });
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.listUnmanagedSkillFiles.mockResolvedValue({
      dirPath: '/mock/.agents/skills/agent-reach',
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 64, contentHash: 'h1' }],
    });
    mocks.readUnmanagedSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '---\nname: agent-reach\ndescription: Search external platforms\n---\n\n# Agent Reach',
      isBinary: false,
      sizeBytes: 64,
    });
    mocks.removeUnmanagedSkill.mockResolvedValue(undefined);
    mocks.adoptSkills.mockResolvedValue({
      imported: [{ skillId: 'sk-adopted', dirName: 'agent-reach' }],
    });
    mocks.copyWithToast.mockResolvedValue(true);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  async function renderExternal(
    locale: ResolvedLanguage,
    overrides: Partial<
      React.ComponentProps<typeof SkillDetailView> & { sourceClientId: string; sourceName: string }
    > = {},
  ) {
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
          <TooltipProvider delay={0}>
            <SkillDetailView
              mode="external"
              externalPreview={{
                dirPath: '/mock/.agents/skills/agent-reach',
                dirName: 'agent-reach',
                displayName: 'agent-reach',
                description: 'Long header bloat description that should not appear in header',
                sourceName: overrides.sourceName ?? 'Shared Directory',
                sourceClientId: overrides.sourceClientId ?? 'shared',
                onBack: vi.fn(),
                onAdopted: vi.fn(),
              }}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  }

  it('renders single-row header with ← 返回, UniversalDirIcon location chip, copy toast, InfoTooltip, and ··· menu', async () => {
    await renderExternal('zh-CN');

    const header = must(byAttr(container, 'data-external-detail-header', 'true'), 'header');
    expect(must(byAttr(header, 'data-detail-back', 'true'), 'back btn').textContent).toBe('返回');
    expect(must(byAttr(header, 'data-detail-title', 'true'), 'title').className).toContain(
      'font-mono',
    );

    // Bloated description, standalone disk path row, and inline promo text are gone from header
    expect(header.textContent).not.toContain('Long header bloat description');
    expect(header.textContent).not.toContain('/mock/.agents/skills/agent-reach');
    expect(header.textContent).not.toContain('原目录将自动接管为软链接');
    expect(byAttr(header, 'data-copy-external-path', 'true')).toBeNull();

    // Location chip renders UniversalDirIcon and localized label, and copies path on click
    const chip = must(byAttr(header, 'data-external-location-chip', 'true'), 'location chip');
    expect(chip.textContent).toContain('通用目录');
    expect(chip.findAll((el) => el.tagName.toLowerCase() === 'path')).toHaveLength(4);
    expect(must(byAttr(header, 'data-external-status', 'true'), 'status text').textContent).toBe(
      '未导入',
    );

    await act(async () => {
      chip.click();
    });
    expect(mocks.copyWithToast).toHaveBeenCalledWith(
      '/mock/.agents/skills/agent-reach',
      '已复制路径',
    );

    // ··· menu holds Install to… and Copy Path
    const moreBtn = must(byAttr(header, 'data-skill-row-actions-trigger', 'true'), 'more btn');
    expect(moreBtn.className).toContain('h-[29px]');
    expect(moreBtn.className).toContain('w-[29px]');
    await act(async () => {
      moreBtn.click();
    });
    const installItem = must(
      byAttr(docBody, 'data-skill-action-item', 'install-to'),
      'install item',
    );
    expect(installItem.textContent).toContain('安装到…');
    const copyItem = must(byAttr(docBody, 'data-skill-action-item', 'copy-path'), 'copy item');
    expect(copyItem.textContent).toContain('复制路径');

    await act(async () => {
      copyItem.click();
    });
    expect(mocks.copyWithToast).toHaveBeenCalledTimes(2);
  });

  it('renders ClientIcon inside location chip for client-scoped external skills and unified Back label in English', async () => {
    await renderExternal('en', { sourceClientId: 'claude-code', sourceName: 'Claude Code' });

    const header = must(byAttr(container, 'data-external-detail-header', 'true'), 'header');
    expect(must(byAttr(header, 'data-detail-back', 'true'), 'back btn').textContent).toBe('Back');

    const chip = must(byAttr(header, 'data-external-location-chip', 'true'), 'location chip');
    expect(chip.textContent).toContain('Claude Code');
    expect(chip.findFirst((el) => el.tagName.toLowerCase() === 'svg')).not.toBeNull();
    expect(must(byAttr(header, 'data-external-status', 'true'), 'status text').textContent).toBe(
      'Not imported',
    );
  });

  it('renders Files | Install Targets tabs, switches physical copies, shows universal readers, and guards unsaved edits & sole-copy removal', async () => {
    const onBack = vi.fn();
    const onChanged = vi.fn();
    const onAdopted = vi.fn();
    const sharedPath = '/mock/.agents/skills/agent-reach';
    const cursorPath = '/mock/.cursor/skills/agent-reach';
    const claudePath = '/mock/.claude/skills/agent-reach';

    mocks.listUnmanagedSkillFiles.mockImplementation(async (dirPath: string) => ({
      dirPath,
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 64, contentHash: dirPath }],
    }));
    mocks.readUnmanagedSkillFile.mockImplementation(async (dirPath: string, relPath: string) => ({
      relPath,
      text:
        dirPath === claudePath
          ? '---\nname: agent-reach\ndescription: Claude customized copy\n---\n\n# Claude Copy'
          : '---\nname: agent-reach\ndescription: Universal dir copy\n---\n\n# Shared Copy',
      isBinary: false,
      sizeBytes: 64,
    }));

    const sampleClients: SkillClientDto[] = [
      {
        id: 'codex',
        targetKind: 'client',
        displayName: 'Codex',
        iconId: 'codex',
        isCustom: false,
        readsShared: true,
        readsGlobalUniversal: true,
        detected: true,
        globalDir: '/mock/.codex/skills',
        defaultGlobalDir: '/mock/.codex/skills',
        projectRelDir: '.codex/skills',
        hasPathOverride: false,
      },
      {
        id: 'claude-code',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        isCustom: false,
        readsShared: false,
        readsGlobalUniversal: false,
        detected: true,
        globalDir: '/mock/.claude/skills',
        defaultGlobalDir: '/mock/.claude/skills',
        projectRelDir: '.claude/skills',
        hasPathOverride: false,
      },
    ];

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <TooltipProvider delay={0}>
            <SkillDetailView
              mode="external"
              onChanged={onChanged}
              onSaveExternalFile={vi.fn(async () => ({ ok: true }))}
              externalPreview={{
                dirPath: sharedPath,
                dirName: 'agent-reach',
                sourceName: 'Shared Directory',
                sourceClientId: 'shared',
                clients: sampleClients,
                locations: [
                  {
                    targetId: 'shared',
                    targetKind: 'shared',
                    targetName: 'Shared Directory',
                    path: sharedPath,
                    isLink: false,
                    contentHash: 'hash-shared',
                  },
                  {
                    targetId: 'cursor',
                    targetKind: 'client',
                    targetName: 'Cursor',
                    iconId: 'cursor',
                    path: cursorPath,
                    isLink: true,
                    linkTarget: sharedPath,
                    contentHash: 'hash-shared',
                  },
                  {
                    targetId: 'claude-code',
                    targetKind: 'client',
                    targetName: 'Claude Code',
                    iconId: 'claude-code',
                    path: claudePath,
                    isLink: false,
                    contentHash: 'hash-claude',
                  },
                ],
                onBack,
                onAdopted,
              }}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Tab counts reflect file count (1) and physical location count (3)
    expect(
      must(byAttr(container, 'data-detail-tab-count', 'files'), 'files count').textContent,
    ).toBe('1');
    expect(
      must(byAttr(container, 'data-detail-tab-count', 'locations'), 'locations count').textContent,
    ).toBe('3');
    expect(byAttr(container, 'data-external-files-panel', 'true')?.className).not.toContain('p-5');

    // Switch to Locations tab cleanly
    await act(async () => {
      must(byAttr(container, 'data-detail-tab', 'locations'), 'locations tab').click();
    });
    await flush();

    const locTab = must(
      byAttr(container, 'data-external-locations-tab', 'true'),
      'locations panel',
    );
    expect(locTab.textContent).toContain('3 个位置');
    expect(locTab.textContent).toContain('2 个不同版本');
    expect(byAttr(locTab, 'data-external-location-active', 'shared')).not.toBeNull();
    expect(byAttr(locTab, 'data-external-location-copy', 'shared')).not.toBeNull();
    expect(byAttr(locTab, 'data-external-location-diff', 'claude-code')).not.toBeNull();
    expect(
      must(byAttr(locTab, 'data-external-location-link', 'cursor'), 'symlink line').textContent,
    ).toContain(sharedPath);

    // Detected universal-dir reader Codex appears in the quiet bottom info strip
    const readersStrip = must(
      byAttr(locTab, 'data-external-universal-readers', 'true'),
      'universal readers strip',
    );
    expect(readersStrip.textContent).toContain('Codex');

    // Switch active inspected directory via View files on Claude Code copy back to Files
    await act(async () => {
      must(
        byAttr(locTab, 'data-external-location-view', 'claude-code'),
        'view claude files',
      ).click();
    });
    await flush();

    expect(
      must(byAttr(container, 'data-external-location-chip', 'true'), 'updated chip').textContent,
    ).toContain('Claude Code');
    expect(
      must(byAttr(container, 'data-skill-markdown-preview', 'true'), 'preview').textContent,
    ).toContain('Claude Copy');

    // Make dirty edit in Files tab -> switching to Locations triggers dirty discard guard
    await act(async () => {
      must(byAttr(container, 'data-workbench-mode', 'edit'), 'edit tab').click();
    });
    await act(async () => {
      setControlValue(
        must(byAttr(container, 'data-workbench-editor', 'true'), 'editor'),
        '# Modified',
      );
    });
    await act(async () => {
      must(byAttr(container, 'data-detail-tab', 'locations'), 'locations tab').click();
    });
    expect(docBody.textContent).toContain('放弃未保存的文件修改');

    await act(async () => {
      const dialog = must(byAttr(docBody, 'data-mock-dialog', 'true'), 'discard dialog');
      const btns = dialog.findAll((el) => el.tagName.toLowerCase() === 'button');
      must(
        btns.find((el) => el.textContent?.trim() === '放弃修改'),
        'discard btn',
      ).click();
    });
    await flush();

    // Remove non-sole copies first, then sole copy shows prominent sole-copy warning before calling onBack
    const removeRow = async (targetId: string, expectSoleCopyWarning: boolean) => {
      const row = must(
        byAttr(container, 'data-external-location-row', targetId),
        `row ${targetId}`,
      );
      await act(async () => {
        must(byAttr(row, 'data-skill-row-actions-trigger', 'true'), `menu ${targetId}`).click();
      });
      await act(async () => {
        must(
          byAttr(docBody, 'data-skill-action-item', 'remove'),
          `remove item ${targetId}`,
        ).click();
      });
      if (expectSoleCopyWarning) {
        expect(docBody.textContent).toContain('仅存一份原目录');
      } else {
        expect(docBody.textContent).not.toContain('仅存一份原目录');
      }
      const dialog = must(byAttr(docBody, 'data-mock-dialog', 'true'), 'remove dialog');
      const confirmBtn = must(
        dialog
          .findAll((el) => el.tagName.toLowerCase() === 'button')
          .find((el) => el.textContent?.trim() === '移至回收站'),
        'confirm remove',
      );
      await act(async () => {
        confirmBtn.click();
      });
      await flush();
    };

    await removeRow('claude-code', false);
    expect(mocks.removeUnmanagedSkill).toHaveBeenCalledWith({ dir: claudePath });
    await removeRow('cursor', false);
    await removeRow('shared', true);
    expect(onChanged).toHaveBeenCalled();
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
