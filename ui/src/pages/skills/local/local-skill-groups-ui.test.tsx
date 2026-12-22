import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import zhCnBundle from '@/locales/zh-CN';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { LocalSkillsView } from './LocalSkillsView';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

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

function must<T>(val: T | null | undefined, label: string): T {
  if (!val) throw new Error(`Missing element: ${label}`);
  return val;
}

function byAttr(root: MiniElement, attr: string, value: string): MiniElement | null {
  return root.findFirst((el) => el.getAttribute(attr) === value);
}

function makeEntry(
  dirName: string,
  targetId: string,
  overrides: Partial<ScannedInstalledEntryDto> = {},
): ScannedInstalledEntryDto {
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: '',
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: targetId === 'shared' ? 'shared' : targetId,
    targetName: targetId === 'shared' ? 'Shared Directory' : targetId,
    iconId: targetId,
    path: overrides.path ?? `/mock/.${targetId}/skills/${dirName}`,
    isLink: overrides.isLink ?? false,
    isDanglingLink: false,
    linkTarget: overrides.linkTarget ?? null,
    canonicalPath: overrides.canonicalPath ?? null,
    contentHash: overrides.contentHash ?? `hash-${dirName}`,
    fileCount: 1,
    totalBytes: 100,
    mtimeSecs: 1000,
    isManaged: overrides.isManaged ?? false,
    librarySkillId: overrides.librarySkillId ?? null,
    status: overrides.status ?? (overrides.librarySkillId ? 'ok' : 'unmanaged'),
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeClients(): ClientInstalledViewDto[] {
  return [
    {
      targetId: 'shared',
      targetKind: 'shared',
      displayName: 'Shared Directory',
      iconId: 'shared',
      rootDir: '/mock/.agents/skills',
      entries: [
        makeEntry('lark-doc', 'shared'),
        makeEntry('lark-im', 'shared'),
        makeEntry('brand-guide', 'shared', {
          canonicalPath: '/mock/.gemini/plugins/canva/skills/brand-guide',
        }),
        makeEntry('canva-poster', 'shared'),
        makeEntry('solo-skill', 'shared'),
      ],
    },
    {
      targetId: 'cursor',
      targetKind: 'client',
      displayName: 'Cursor',
      iconId: 'cursor',
      rootDir: '/mock/.cursor/skills',
      entries: [
        makeEntry('repo-one', 'cursor', { librarySkillId: 'lib-r1', isManaged: true }),
        makeEntry('repo-two', 'cursor', { librarySkillId: 'lib-r2', isManaged: true }),
        makeEntry('misc-helper', 'cursor'),
      ],
    },
  ] as ClientInstalledViewDto[];
}

describe('LocalSkillsView frameless smart grouping and section actions', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    skillsApi.resetSkillGroupNotesCache();
    clearPageCache();
    cleanupDom?.();
    cleanupDom = null;
  });

  async function renderGroupedView(clients: ClientInstalledViewDto[]) {
    const dom = installMiniDom();
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    cleanupDom = dom.cleanup;
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      sharedDir: '/mock/.agents/skills',
      targets: clients.map((c) => ({
        id: c.targetId,
        targetKind: c.targetKind,
        displayName: c.displayName,
        globalDir: c.rootDir,
        detected: true,
        readsGlobalUniversal: true,
        iconId: c.iconId,
      })),
    } as never);

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const sourceRefs = new Map([
      ['lib-r1', 'https://github.com/vercel-labs/agent-skills'],
      ['lib-r2', 'https://github.com/vercel-labs/agent-skills'],
    ]);

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN">
          <TooltipProvider>
            <LocalSkillsView refreshTrigger={0} librarySourceRefs={sourceRefs} />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    return {
      dom,
      host: host as unknown as MiniElement,
      unmount: () => act(async () => root.unmount()),
    };
  }

  it('renders frameless repo/plugin/prefix/standalone sections, toggles collapse & flat mode, and opens group modals', async () => {
    const { dom, host, unmount } = await renderGroupedView(makeClients());
    try {
      const groupToggle = must(byAttr(host, 'data-local-group-toggle', 'true'), 'group toggle');
      expect(groupToggle.getAttribute('aria-pressed')).toBe('true');
      expect(groupToggle.getAttribute('aria-label')).toBe(
        zhCnBundle.messages['skills.local.groupBySkill'],
      );
      expect(groupToggle.textContent).toBe('');
      await act(async () => {
        groupToggle.dispatchEvent({
          type: 'pointerenter',
          pointerId: 1,
          pointerType: 'mouse',
          buttons: 0,
        } as never);
        await Promise.resolve();
      });
      expect(dom.doc.body.textContent).toContain(
        zhCnBundle.messages['skills.common.groupBySkillOnTip'],
      );

      const groupedWrap = must(
        byAttr(host, 'data-local-skills-grouped', 'true'),
        'grouped wrapper',
      );
      expect(groupedWrap.className).not.toContain('border');

      // Repo section: header renders numeric count, group strip, and compact ... menu with migrate only
      const repoHeader = must(
        byAttr(host, 'data-local-section-header', 'repo:vercel-labs/agent-skills'),
        'repo header',
      );
      const repoBadge = must(
        byAttr(host, 'data-local-section-badge', 'repo:vercel-labs/agent-skills'),
        'repo badge',
      );
      expect(repoBadge.textContent).toBe('2');
      expect(byAttr(repoHeader, 'data-agent-icon-strip', 'true')).toBeNull();
      const repoStripToggle = must(
        byAttr(repoHeader, 'data-strip-drawer-toggle', 'true'),
        'repo strip toggle',
      );
      expect(repoStripToggle.getAttribute('aria-expanded')).toBe('false');
      await act(async () => repoStripToggle.click());
      expect(byAttr(repoHeader, 'data-agent-icon-strip', 'true')).not.toBeNull();
      expect(byAttr(host, 'data-local-group-adopt', 'repo:vercel-labs/agent-skills')).toBeNull();
      expect(byAttr(host, 'data-local-group-migrate', 'repo:vercel-labs/agent-skills')).toBeNull();
      const repoMoreBtn = must(
        byAttr(repoHeader, 'data-skill-row-actions-trigger', 'true'),
        'repo more menu trigger',
      );

      // Plugin & Prefix sections: header renders numeric count, group strip, and compact ... menu
      const pluginBadge = must(
        byAttr(host, 'data-local-section-badge', 'plugin:canva'),
        'plugin badge',
      );
      expect(pluginBadge.textContent).toBe('2');
      const prefixHeader = must(
        byAttr(host, 'data-local-section-header', 'prefix:lark'),
        'prefix header',
      );
      const prefixBadge = must(
        byAttr(host, 'data-local-section-badge', 'prefix:lark'),
        'prefix badge',
      );
      expect(prefixBadge.textContent).toBe('2');
      const prefixSection = must(
        byAttr(host, 'data-local-skill-section', 'prefix:lark'),
        'prefix section',
      );
      expect(prefixHeader.className).toContain('rounded-[7px]');
      expect(prefixSection.className).not.toContain('mt-6');
      const prefixStripToggle = must(
        byAttr(prefixHeader, 'data-strip-drawer-toggle', 'true'),
        'prefix strip toggle',
      );
      await act(async () => prefixStripToggle.click());
      expect(byAttr(prefixHeader, 'data-agent-icon-strip', 'true')).not.toBeNull();
      expect(repoStripToggle.getAttribute('aria-expanded')).toBe('false');
      const prefixMoreBtn = must(
        byAttr(prefixHeader, 'data-skill-row-actions-trigger', 'true'),
        'prefix more menu trigger',
      );

      // Standalone header renders Uncategorized label and exposes collapsible toggle, group strip, and overflow menu
      const soloHeader = must(byAttr(host, 'data-local-section-header', 'standalone'), 'solo hdr');
      expect(soloHeader.textContent).toContain('未分类');
      expect(soloHeader.textContent).not.toContain('独立技能');
      const soloBadge = must(byAttr(host, 'data-local-section-badge', 'standalone'), 'solo badge');
      expect(soloBadge.textContent).toBe('2');
      const soloStripToggle = must(
        byAttr(soloHeader, 'data-strip-drawer-toggle', 'true'),
        'solo strip toggle',
      );
      await act(async () => soloStripToggle.click());
      expect(byAttr(soloHeader, 'data-agent-icon-strip', 'true')).not.toBeNull();
      expect(prefixStripToggle.getAttribute('aria-expanded')).toBe('false');
      const soloMoreBtn = must(
        byAttr(soloHeader, 'data-skill-row-actions-trigger', 'true'),
        'solo more menu trigger',
      );
      await act(async () => soloMoreBtn.click());
      const soloMenu = must(byAttr(dom.doc.body, 'data-skill-row-actions-menu', 'true'), 'menu');
      expect(byAttr(soloMenu, 'data-skill-action-item', 'group-adopt')).not.toBeNull();
      expect(byAttr(soloMenu, 'data-skill-action-item', 'group-migrate')).not.toBeNull();
      await act(async () => {
        must(byAttr(soloMenu, 'data-skill-action-item', 'group-adopt'), 'solo adopt').click();
      });
      const soloAdoptDialog = must(
        byAttr(dom.doc.body, 'data-testid', 'mock-dialog'),
        'solo adopt dialog',
      );
      expect(soloAdoptDialog.textContent).toContain('solo-skill');
      expect(soloAdoptDialog.textContent).toContain('misc-helper');
      const closeSoloAdopt = must(
        soloAdoptDialog.findFirst(
          (el) =>
            el.tagName.toLowerCase() === 'button' &&
            el.textContent?.trim() === zhCnBundle.messages['common.cancel'],
        ),
        'cancel solo adopt',
      );
      await act(async () => closeSoloAdopt.click());

      await act(async () => soloMoreBtn.click());
      const soloMenu2 = must(byAttr(dom.doc.body, 'data-skill-row-actions-menu', 'true'), 'menu2');
      await act(async () => {
        must(byAttr(soloMenu2, 'data-skill-action-item', 'group-migrate'), 'solo migrate').click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const soloMigrateDialog = must(
        byAttr(dom.doc.body, 'data-testid', 'mock-dialog'),
        'solo migrate dialog',
      );
      expect(soloMigrateDialog.textContent).toContain('misc-helper');
      const closeSoloMigrate = must(
        soloMigrateDialog.findFirst(
          (el) =>
            el.tagName.toLowerCase() === 'button' &&
            el.textContent?.trim() === zhCnBundle.messages['common.cancel'],
        ),
        'cancel solo migrate',
      );
      await act(async () => closeSoloMigrate.click());

      // Collapse & re-expand standalone section
      const soloToggle = must(byAttr(host, 'data-local-section-toggle', 'standalone'), 'solo tgl');
      await act(async () => soloToggle.click());
      expect(soloToggle.getAttribute('aria-expanded')).toBe('false');
      expect(byAttr(host, 'data-local-skill-card', 'solo-skill')).toBeNull();
      await act(async () => soloToggle.click());
      expect(soloToggle.getAttribute('aria-expanded')).toBe('true');
      expect(byAttr(host, 'data-local-skill-card', 'solo-skill')).not.toBeNull();

      // Collapse & re-expand prefix section
      const prefixToggle = must(byAttr(host, 'data-local-section-toggle', 'prefix:lark'), 'toggle');
      await act(async () => prefixToggle.click());
      expect(prefixToggle.getAttribute('aria-expanded')).toBe('false');
      expect(byAttr(host, 'data-local-skill-card', 'lark-doc')).toBeNull();
      await act(async () => prefixToggle.click());
      expect(prefixToggle.getAttribute('aria-expanded')).toBe('true');
      expect(byAttr(host, 'data-local-skill-card', 'lark-doc')).not.toBeNull();

      // Prefix ... menu shows group-adopt (no group-migrate) and opens BatchAdoptModal scoped to prefix:lark
      await act(async () => prefixMoreBtn.click());
      const prefixMenu = must(byAttr(dom.doc.body, 'data-skill-row-actions-menu', 'true'), 'menu');
      expect(byAttr(prefixMenu, 'data-skill-action-item', 'group-migrate')).toBeNull();
      const prefixAdoptItem = must(
        byAttr(prefixMenu, 'data-skill-action-item', 'group-adopt'),
        'prefix adopt item',
      );
      await act(async () => prefixAdoptItem.click());
      const adoptDialog = must(byAttr(dom.doc.body, 'data-testid', 'mock-dialog'), 'adopt dialog');
      expect(adoptDialog.textContent).toContain('lark-doc');
      expect(adoptDialog.textContent).toContain('lark-im');
      expect(adoptDialog.textContent).not.toContain('canva-poster');
      const closeBtn = must(
        adoptDialog.findFirst(
          (el) =>
            el.tagName.toLowerCase() === 'button' &&
            el.textContent?.trim() === zhCnBundle.messages['common.cancel'],
        ),
        'cancel adopt btn',
      );
      await act(async () => closeBtn.click());

      // Repo ... menu shows group-migrate (no group-adopt) and opens BatchMigrateToSharedModal scoped to repo group
      await act(async () => repoMoreBtn.click());
      const repoMenu = must(byAttr(dom.doc.body, 'data-skill-row-actions-menu', 'true'), 'menu');
      expect(byAttr(repoMenu, 'data-skill-action-item', 'group-adopt')).toBeNull();
      const repoMigrateItem = must(
        byAttr(repoMenu, 'data-skill-action-item', 'group-migrate'),
        'repo migrate item',
      );
      await act(async () => {
        repoMigrateItem.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const migrateDialog = must(
        byAttr(dom.doc.body, 'data-testid', 'mock-dialog'),
        'migrate dialog',
      );
      expect(migrateDialog.textContent).toContain('repo-one');
      expect(migrateDialog.textContent).toContain('repo-two');
      const closeMigrateBtn = must(
        migrateDialog.findFirst(
          (el) =>
            el.tagName.toLowerCase() === 'button' &&
            el.textContent?.trim() === zhCnBundle.messages['common.cancel'],
        ),
        'cancel migrate btn',
      );
      await act(async () => closeMigrateBtn.click());

      // Entering bulk mode hides header strip and ... menu cleanly
      const bulkBtn = must(byAttr(host, 'data-local-bulk-toggle', 'true'), 'bulk toggle');
      await act(async () => bulkBtn.click());
      expect(byAttr(prefixHeader, 'data-strip-drawer-toggle', 'true')).toBeNull();
      expect(byAttr(prefixHeader, 'data-agent-icon-strip', 'true')).toBeNull();
      expect(byAttr(prefixHeader, 'data-skill-row-actions-trigger', 'true')).toBeNull();
      expect(byAttr(repoHeader, 'data-strip-drawer-toggle', 'true')).toBeNull();
      expect(byAttr(repoHeader, 'data-agent-icon-strip', 'true')).toBeNull();
      expect(byAttr(repoHeader, 'data-skill-row-actions-trigger', 'true')).toBeNull();
      expect(byAttr(soloHeader, 'data-strip-drawer-toggle', 'true')).toBeNull();
      expect(byAttr(soloHeader, 'data-skill-row-actions-trigger', 'true')).toBeNull();

      // Turning groupBySkill off flattens all cards with zero section headers
      await act(async () => groupToggle.click());
      expect(groupToggle.getAttribute('aria-pressed')).toBe('false');
      expect(byAttr(host, 'data-local-skills-grouped', 'true')).toBeNull();
      expect(byAttr(host, 'data-local-section-header', 'prefix:lark')).toBeNull();
      expect(byAttr(host, 'data-local-skills-grid', 'true')).not.toBeNull();
    } finally {
      await unmount();
    }
  });

  it('displays shared skill group notes on Local Skills headers and saves edits via PUT /skills/group-notes', async () => {
    skillsApi.syncSkillGroupNotesCache({
      'repo:vercel-labs/agent-skills': 'Core Vercel skills',
    });
    const putSpy = vi.spyOn(skillsApi, 'putSkillGroupNote');
    vi.spyOn(api, 'sendJson').mockResolvedValueOnce({
      groupKey: 'repo:vercel-labs/agent-skills',
      note: 'Updated Vercel skills',
      groupNotes: { 'repo:vercel-labs/agent-skills': 'Updated Vercel skills' },
    });

    const { dom, host, unmount } = await renderGroupedView(makeClients());
    try {
      const repoHeader = must(
        byAttr(host, 'data-local-section-header', 'repo:vercel-labs/agent-skills'),
        'repo header',
      );
      const noteBtn = must(byAttr(repoHeader, 'data-group-header-note', 'true'), 'group note btn');
      expect(noteBtn.textContent).toContain('Core Vercel skills');

      await act(async () => noteBtn.click());
      const input = must(byAttr(dom.doc.body, 'data-note-edit-input', 'true'), 'note input');
      const propsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'));
      const props = (
        input as unknown as Record<
          string,
          { onChange?: (e: { target: { value: string } }) => void }
        >
      )[propsKey as string];
      await act(async () => {
        props.onChange?.({ target: { value: 'Updated Vercel skills' } });
      });
      await act(async () => {
        must(byAttr(dom.doc.body, 'data-note-edit-save', 'true'), 'save note btn').click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(putSpy).toHaveBeenCalledWith('repo:vercel-labs/agent-skills', 'Updated Vercel skills');
      expect(byAttr(repoHeader, 'data-group-header-note', 'true')?.textContent).toContain(
        'Updated Vercel skills',
      );
    } finally {
      await unmount();
    }
  });
});
