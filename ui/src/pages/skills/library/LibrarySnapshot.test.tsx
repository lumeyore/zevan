import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache, resetPageCacheSession } from '@/lib/page-cache';
import type { SkillsListResponse } from '@/lib/skills-api';
import { installMiniDom, MiniElement } from '@/test-utils/mini-dom';
import { SkillsLibraryView } from './SkillsLibraryView';

const mocks = vi.hoisted(() => ({ listSkills: vi.fn() }));
vi.mock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  listSkills: mocks.listSkills,
}));

const byAttr = (root: MiniElement, attr: string, value: string) =>
  root.findFirst((el) => el.getAttribute(attr) === value);

type ScrollableMiniElement = MiniElement & { scrollTop: number };
const miniQuery = MiniElement.prototype.querySelector;

describe('Skill Library warm opens', () => {
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;
  let cleanup: () => void;

  beforeEach(() => {
    clearPageCache();
    mocks.listSkills.mockReset();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const view = dom.doc.defaultView;
    if (view)
      view.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    Object.defineProperty(MiniElement.prototype, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    const queries = vi.spyOn(MiniElement.prototype, 'querySelector').mockImplementation(function (
      this: MiniElement,
      selector,
    ) {
      const row = /^\[data-index="(\d+)"\]$/.exec(selector);
      return row ? byAttr(this, 'data-index', row[1]) : miniQuery.call(this, selector);
    });
    cleanup = () => {
      Reflect.deleteProperty(MiniElement.prototype, 'scrollTop');
      queries.mockRestore();
      dom.cleanup();
    };
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkills.mockResolvedValue({
      storeDir: '/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '',
      skills: ['alpha', 'beta'].map((name) => ({
        id: `skill-${name}`,
        dirName: name,
        displayName: name,
        description: '',
        libraryDir: `/library/${name}`,
        contentHash: 'abc',
        sourceType: 'local',
        sourceRef: null,
        sourceSubpath: null,
        sourceCommit: null,
        variantNote: null,
        tags: [],
        installs: [],
        indirectClients: [],
        hasUpstreamUpdate: false,
        hasStaleCopy: false,
        hasBrokenLink: false,
        createdAt: 0,
        updatedAt: 0,
      })),
      tags: [],
      targets: [],
      groupNotes: {},
    } satisfies SkillsListResponse);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  const renderHarness = (
    show: boolean,
    onOpenSkill = vi.fn(),
    extra?: Partial<ComponentProps<typeof SkillsLibraryView>>,
  ) =>
    act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            {show && <SkillsLibraryView onOpenSkill={onOpenSkill} {...extra} />}
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
  const renderView = (
    onOpenSkill = vi.fn(),
    extra?: Partial<ComponentProps<typeof SkillsLibraryView>>,
  ) => renderHarness(true, onOpenSkill, extra);

  it('lets users search before the first request returns', async () => {
    mocks.listSkills.mockReturnValueOnce(new Promise(() => {}));
    await renderView();
    expect(byAttr(container, 'data-library-search', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).toBeNull();
  });

  it('reuses last real results with search during a single refresh, retaining them on failure', async () => {
    await renderView();
    await renderHarness(false);
    let rejectRefresh!: (error: Error) => void;
    mocks.listSkills.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectRefresh = reject;
      }),
    );
    await renderView(vi.fn(), { search: 'alpha' });
    expect(byAttr(container, 'data-library-search', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).not.toBeNull();
    expect(byAttr(container, 'data-skill-card', 'skill-beta')).toBeNull();
    expect(mocks.listSkills).toHaveBeenCalledTimes(2);
    await renderView(vi.fn(), { search: 'alpha', refreshTrigger: 1 });
    expect(mocks.listSkills).toHaveBeenCalledTimes(2);
    await act(async () => rejectRefresh(new Error('gateway offline')));
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).not.toBeNull();
    expect(byAttr(container, 'role', 'status')?.textContent).toContain('Could not refresh');
    expect(
      byAttr(container, 'data-library-bulk-toggle', 'true')?.getAttribute('disabled'),
    ).not.toBeNull();
  });

  it('does not let an old session keep or repopulate the visible cache', async () => {
    const response = await mocks.listSkills();
    await renderView();
    await renderHarness(false);
    let completeOld!: (response: SkillsListResponse) => void;
    mocks.listSkills.mockReturnValueOnce(
      new Promise((resolve) => {
        completeOld = resolve;
      }),
    );
    await renderView();
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).not.toBeNull();
    mocks.listSkills.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => resetPageCacheSession());
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).toBeNull();
    await act(async () => completeOld(response));
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).toBeNull();
  });

  it('keeps a large grouped library bounded while scrolling and searches items beyond the window', async () => {
    const response: SkillsListResponse = await mocks.listSkills();
    const ids = Array.from({ length: 5000 }, (_, i) => i);
    mocks.listSkills.mockResolvedValue({
      ...response,
      skills: ids.map((i) => ({
        ...response.skills[0],
        id: `synthetic-${i}`,
        dirName: `tool-${i}`,
        sourceType: 'git' as const,
        sourceRef: `https://github.com/fixture/group-${Math.floor(i / 20)}`,
      })),
    });
    await renderView();
    await renderHarness(false);
    let release!: (response: SkillsListResponse) => void;
    const fixture = await mocks.listSkills();
    mocks.listSkills.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await renderView();
    const cardCount = () => container.findAll((el) => el.hasAttribute('data-skill-card')).length;
    expect(byAttr(container, 'data-library-window', 'true')).not.toBeNull();
    expect(cardCount()).toBeGreaterThan(0);
    expect(cardCount()).toBeLessThan(60);
    expect(byAttr(container, 'data-skill-card', 'synthetic-0')).not.toBeNull();
    const region = byAttr(container, 'data-library-scroll', 'true') as ScrollableMiniElement | null;
    await act(async () => {
      if (!region) throw new Error('missing viewport');
      region.scrollTop = 35_000;
      region.dispatchEvent({ type: 'scroll' });
    });
    expect(cardCount()).toBeGreaterThan(0);
    expect(cardCount()).toBeLessThan(60);
    expect(byAttr(container, 'data-skill-card', 'synthetic-0')).toBeNull();
    await act(async () => {
      if (!region) throw new Error('missing viewport');
      region.scrollTop = 0;
      region.dispatchEvent({ type: 'scroll' });
      release(fixture);
    });
    expect(byAttr(container, 'data-skill-card', 'synthetic-0')).not.toBeNull();
    const firstToggle = container.findFirst((el) => el.hasAttribute('data-repo-collapse-toggle'));
    await act(async () => firstToggle?.click());
    expect(byAttr(container, 'data-skill-card', 'synthetic-0')).toBeNull();
    await renderView(vi.fn(), { search: 'tool-4999' });
    expect(cardCount()).toBe(1);
    expect(byAttr(container, 'data-skill-card', 'synthetic-4999')).not.toBeNull();
  });

  it('restores the opened skill by id and keeps the saved virtual scroll offset on return', async () => {
    const response: SkillsListResponse = await mocks.listSkills();
    mocks.listSkills.mockResolvedValue({
      ...response,
      skills: Array.from({ length: 300 }, (_, i) => ({
        ...response.skills[0],
        id: `synthetic-${i}`,
        dirName: `tool-${i}`,
      })),
    });
    const onOpen = vi.fn();
    let remembered: string | null = null;
    let saved = { container: 0, ancestor: 0 };
    const scrollBridge = {
      bindContainer: () => {},
      getSaved: () => saved,
      save: (offset: typeof saved) => {
        saved = offset;
      },
      rememberSkill: (id: string) => {
        remembered = id;
      },
      consumeSkill: () => {
        const id = remembered;
        remembered = null;
        return id;
      },
    };
    await renderView(onOpen, { scrollBridge });
    const region = byAttr(container, 'data-library-scroll', 'true') as ScrollableMiniElement | null;
    if (!region) throw new Error('missing viewport');
    await act(async () => {
      region.scrollTop = 3520;
      region.dispatchEvent({ type: 'scroll' });
    });
    const heading = container.findFirst((el) => el.hasAttribute('data-skill-title'));
    if (!heading) throw new Error('missing keyboard target');
    const id = heading.getAttribute('data-skill-title');
    await act(async () => heading.click());
    expect(onOpen).toHaveBeenCalledWith(id, undefined);
    expect(remembered).toBe(id);
    expect(saved.container).toBe(3520);
    await renderHarness(false);
    await renderView(onOpen, { scrollBridge });
    expect(container.ownerDocument.activeElement?.getAttribute('data-skill-title')).toBe(id);
    expect(
      (byAttr(container, 'data-library-scroll', 'true') as ScrollableMiniElement | null)?.scrollTop,
    ).toBe(3520);
  });

  it('does not reuse an in-flight read after a skills mutation invalidates it', async () => {
    const response: SkillsListResponse = await mocks.listSkills();
    let completeOld!: (response: SkillsListResponse) => void;
    mocks.listSkills.mockReturnValueOnce(
      new Promise((resolve) => {
        completeOld = resolve;
      }),
    );
    await renderView();
    clearPageCache('skills:');
    mocks.listSkills.mockResolvedValueOnce({ ...response, skills: response.skills.slice(1) });
    await renderView(vi.fn(), { refreshTrigger: 1 });
    await act(async () => completeOld(response));
    expect(byAttr(container, 'data-skill-card', 'skill-alpha')).toBeNull();
    expect(byAttr(container, 'data-skill-card', 'skill-beta')).not.toBeNull();
  });
});
