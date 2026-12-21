import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { useProjectSkillsCounts } from '@/components/projects';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { DEFAULT_ROUTE_COLOR_HEX } from '@/lib/palette';
import * as skillsApi from '@/lib/skills-api';
import { THEME_PALETTES } from '@/lib/theme';
import { enBundle } from '@/locales/en';
import { PROJECTS_VIEW_MODE_STORAGE_KEY } from '@/pages/projects/project-browse-helpers';
import { ProjectsPage } from '@/pages/projects-page';
import { makeOverviewClient, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'mock-dialog-content' }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;
const m = enBundle.messages;

async function flush(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setReactInput(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const key = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[key as string];
  props.onChange?.({ target: { value } });
}

function Counts({ version, enabled }: { version: number; enabled: boolean }) {
  const { counts } = useProjectSkillsCounts({
    projects: [{ id: 'alpha', root: '/demo' }],
    refreshTrigger: version,
    enabled,
  });
  return createElement('span', null, String(counts.get('alpha')?.count));
}

describe('ProjectsPage browse 3-col cards & L2 list', () => {
  let cleanupDom: (() => void) | null = null;
  let host: MiniElement;
  let docBody: MiniElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    clearPageCache();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
    localStorage.removeItem(PROJECTS_VIEW_MODE_STORAGE_KEY);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    localStorage.removeItem(PROJECTS_VIEW_MODE_STORAGE_KEY);
    clearPageCache();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('aborts stale batches and keeps counts stable through unrelated renders', async () => {
    let release!: (v: Record<string, number>) => void;
    const first = new Promise<Record<string, number>>((resolve) => {
      release = resolve;
    });
    const batch = vi
      .spyOn(skillsApi, 'fetchProjectSkillCounts')
      .mockReturnValueOnce(first)
      .mockResolvedValue({ alpha: 12 });
    const render = (version: number, enabled = true) =>
      act(async () => root.render(createElement(Counts, { version, enabled })));
    await render(0);
    await render(0);
    expect(batch).toHaveBeenCalledTimes(1);
    await render(1);
    expect(batch.mock.calls[0][0].aborted).toBe(true);
    await act(async () => release({ alpha: 1 }));
    expect(host.textContent).toBe('12');
    await render(1, false);
    expect(batch.mock.calls[1][0].aborted).toBe(true);
  });

  it('supports 3-col container-query cards, max-2 service pills + overflow, visible ghost menu, search, L2 list toggle, and skills direct jump', async () => {
    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      live: [],
      history: [],
      clients: [
        makeOverviewClient({
          scopes: [{ scope: 'alpha', label: 'Alpha', projectId: 'alpha' }],
        }),
      ],
    });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({
          id: 'alpha',
          name: 'Alpha Studio',
          root: 'D:/Workspaces/alpha-studio',
          note: 'Core web workspace',
        }),
        makeProjectSummary({
          id: 'beta',
          name: 'Beta Service',
          root: 'D:/Workspaces/beta-api',
          note: 'Backend API repo',
          color: '#3B82F6',
        }),
      ],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-g1',
      items: [
        makeUpstreamSummary({
          name: 'docs',
          title: 'Docs',
          health: 'ready',
          status: 'standby',
          exposedTools: 8,
          projectScope: { mode: 'selected', projects: ['alpha'] },
        }),
        makeUpstreamSummary({
          name: 'db',
          title: 'Database',
          health: 'running',
          status: 'running',
          exposedTools: 12,
          projectScope: { mode: 'selected', projects: ['alpha'] },
        }),
        makeUpstreamSummary({
          name: 'search',
          title: 'Search',
          health: 'unprobed',
          status: 'unprobed',
          exposedTools: 0,
          projectScope: { mode: 'selected', projects: ['alpha'] },
        }),
        makeUpstreamSummary({
          name: 'cache',
          title: 'Cache',
          health: 'disabled',
          status: 'disabled',
          enabled: false,
          exposedTools: 0,
          projectScope: { mode: 'selected', projects: ['alpha'] },
        }),
      ],
    });
    const batch = vi
      .spyOn(skillsApi, 'fetchProjectSkillCounts')
      .mockResolvedValue({ alpha: 3, beta: 0 });
    vi.spyOn(skillsApi, 'fetchProjectSkills').mockImplementation(async (pid) => ({
      projectId: pid,
      projectName: pid === 'alpha' ? 'Alpha Studio' : 'Beta Service',
      projectRoot: `D:/Workspaces/${pid}`,
      primarySkillsDir: `D:/Workspaces/${pid}/.agents/skills`,
      junctionRedirection: null,
      entries: [],
    }));

    const onSelectProject = vi.fn();
    const onSelectProjectWithTab = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'en', initialPreference: 'en', persist: false },
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectsPage, {
              selectedProjectId: null,
              onSelectProject,
              onSelectProjectWithTab,
              refreshTrigger: 0,
            }),
          ),
        ),
      );
    });
    await flush();

    // Canvas-blended borderless toolbar matches canonical MCP/Skills h-7.5 geometry
    const toolbarWrap = host.findFirst(
      (el) => el.getAttribute('data-projects-toolbar-wrap') === 'true',
    );
    expect(toolbarWrap).not.toBeNull();
    expect(toolbarWrap?.className).toContain('bg-[var(--zv-canvas)]');
    expect(toolbarWrap?.className).toContain('px-5');
    expect(toolbarWrap?.className).not.toContain('border-b');
    expect(toolbarWrap?.className).not.toContain('bg-white');
    const projectsSearch = host.findFirst(
      (el) => el.getAttribute('data-projects-search') === 'true',
    );
    expect(projectsSearch?.className).toContain('h-7.5');
    const projectsViewToggle = host.findFirst(
      (el) => el.getAttribute('data-projects-view-toggle') === 'true',
    );
    expect(projectsViewToggle?.className).toContain('h-7.5');

    // 3-column container-query card grid renders by default
    const grid = host.findFirst((el) => el.getAttribute('data-projects-card-grid') === 'true');
    expect(grid).not.toBeNull();
    expect(grid?.className).toContain('@[560px]:grid-cols-2');
    expect(grid?.className).toContain('@[840px]:grid-cols-3');
    expect(host.findAll((el) => el.getAttribute('data-project-card') !== null)).toHaveLength(2);

    // Scheme P1 card: compact zv-project-card + route-color mist var + 3.5px accent bar + 32px icon + mono path + embedded 4px slot
    const alphaCard = host.findFirst((el) => el.getAttribute('data-project-card') === 'alpha');
    expect(alphaCard?.className).toContain('zv-ms-card');
    expect(alphaCard?.className).toContain('zv-project-card');
    expect(alphaCard?.getAttribute('data-card-tone')).toBeNull();
    const accentBar = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-accent-bar') === 'alpha',
    );
    expect(accentBar?.className).toContain('zv-project-accent');
    expect(alphaCard?.style.getPropertyValue('--zv-project-accent')).toBe('#2caf42');
    expect(accentBar?.style.backgroundColor).toBe('#2caf42');
    const iconTile = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-icon-tile') === 'true',
    );
    expect(iconTile?.className).toContain('size-[32px]');
    const rootPathEl = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-card-root') === 'alpha',
    );
    expect(rootPathEl?.className).toContain('font-mono');
    expect(rootPathEl?.getAttribute('title')).toBe('D:/Workspaces/alpha-studio');
    const slotEl = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-card-slot') === 'true',
    );
    expect(slotEl?.className).toContain('zv-project-slot');
    expect(
      alphaCard?.findAll((el) => el.getAttribute('data-project-service-pill') !== null),
    ).toHaveLength(2);
    const overflowPill = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-service-overflow') === 'alpha',
    );
    expect(overflowPill?.textContent).toBe('+2');
    expect(overflowPill?.getAttribute('title')).toContain('Docs');
    expect(overflowPill?.getAttribute('title')).toContain('Database');
    expect(overflowPill?.getAttribute('title')).toContain('Search');
    expect(overflowPill?.getAttribute('title')).toContain('Cache');
    const alphaSkillsBadge = alphaCard?.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-alpha',
    );
    expect(alphaSkillsBadge?.getAttribute('data-skills-populated')).toBe('true');
    const betaCard = host.findFirst((el) => el.getAttribute('data-project-card') === 'beta');
    expect(betaCard?.style.getPropertyValue('--zv-project-accent')).toBe('#3b82f6');
    const betaSkillsBadge = betaCard?.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-beta',
    );
    expect(betaSkillsBadge?.getAttribute('data-skills-populated')).toBe('false');

    // Visible borderless ghost "..." action menu opens without opening project detail
    const moreBtn = alphaCard?.findFirst(
      (el) => el.getAttribute('data-project-more-trigger') === 'alpha',
    );
    expect(moreBtn).not.toBeNull();
    expect(moreBtn?.className).toContain('border-0');
    expect(moreBtn?.className).toContain('bg-transparent');
    await act(async () => moreBtn?.click());
    await flush();
    expect(onSelectProject).not.toHaveBeenCalled();
    const menu = docBody.findFirst((el) => el.getAttribute('data-project-more-menu') === 'alpha');
    expect(menu?.textContent).toContain(m['projects.list.menuOpenDetail']);
    expect(menu?.textContent).toContain(m['projects.list.menuEdit']);
    expect(menu?.textContent).toContain(m['projects.list.menuIsolatedAccess']);
    expect(menu?.textContent).toContain(m['projects.list.menuCopyIsolatedUrl']);
    expect(menu?.textContent).toContain(m['projects.list.menuDelete']);

    expect(batch).toHaveBeenCalledTimes(1);
    expect(skillsApi.fetchProjectSkills).not.toHaveBeenCalled();
    // Close menu and jump directly to skills tab from card footer
    await act(async () => moreBtn?.click());
    const skillsEntry = alphaCard?.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-alpha',
    );
    await act(async () => skillsEntry?.click());
    expect(onSelectProjectWithTab).toHaveBeenCalledWith('alpha', 'skills');
    expect(onSelectProject).not.toHaveBeenCalled();

    // Switch to L2 single-row list mode and verify persistence + compact MCP pill
    const listToggle = host.findFirst(
      (el) => el.getAttribute('data-projects-view-mode') === 'list',
    );
    await act(async () => listToggle?.click());
    expect(localStorage.getItem(PROJECTS_VIEW_MODE_STORAGE_KEY)).toBe('list');
    expect(
      host.findFirst((el) => el.getAttribute('data-projects-l2-list') === 'true'),
    ).not.toBeNull();
    const alphaRow = host.findFirst((el) => el.getAttribute('data-project-row') === 'alpha');
    expect(alphaRow?.className).toContain('zv-ms-list-row');
    expect(
      alphaRow?.findFirst((el) => el.getAttribute('data-project-row-mcp-count') === 'alpha')
        ?.textContent,
    ).toContain('4 MCP');

    // Search filters by note and root path, then clear restores full list
    const searchInput = host.findFirst((el) => el.getAttribute('data-projects-search') === 'true');
    await act(async () => setReactInput(searchInput, 'backend api'));
    expect(host.findAll((el) => el.getAttribute('data-project-row') !== null)).toHaveLength(1);
    expect(host.textContent).toContain('Beta Service');
    expect(host.textContent).not.toContain('Alpha Studio');

    await act(async () => setReactInput(searchInput, 'missing-project-xyz'));
    expect(
      host.findFirst((el) => el.getAttribute('data-projects-search-empty') === 'true'),
    ).not.toBeNull();
    const clearBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['projects.tools.clearSearch']),
    );
    await act(async () => clearBtn?.click());
    expect(host.findAll((el) => el.getAttribute('data-project-row') !== null)).toHaveLength(2);
  });

  it('binds each P1 project card mist gradient var to its own route color across all 4 UI palettes and falls back cleanly on invalid colors', async () => {
    vi.spyOn(api, 'apiRequest').mockResolvedValue({ live: [], history: [], clients: [] });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-g1', items: [] });
    vi.spyOn(skillsApi, 'fetchProjectSkillCounts').mockResolvedValue({
      sds: 2,
      'mini-agent-workspace': 1,
      fallback: 0,
    });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({
          id: 'sds',
          name: 'SDS',
          root: 'D:/Workspaces/sds',
          color: '#2CAF42',
        }),
        makeProjectSummary({
          id: 'mini-agent-workspace',
          name: 'mini-agent-workspace',
          root: 'D:/Workspaces/mini-agent-workspace',
          color: '#792AB2',
        }),
        makeProjectSummary({
          id: 'fallback',
          name: 'Fallback Project',
          root: 'D:/Workspaces/fallback',
          color: 'not-a-hex',
        }),
      ],
    });

    for (const palette of THEME_PALETTES) {
      document.documentElement.dataset.palette = palette;
      clearPageCache();
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(
              Provider,
              { delay: 0 },
              createElement(ProjectsPage, {
                selectedProjectId: null,
                onSelectProject: vi.fn(),
                onSelectProjectWithTab: vi.fn(),
                refreshTrigger: THEME_PALETTES.indexOf(palette),
              }),
            ),
          ),
        );
      });
      await flush();

      const sdsCard = host.findFirst((el) => el.getAttribute('data-project-card') === 'sds');
      const miniCard = host.findFirst(
        (el) => el.getAttribute('data-project-card') === 'mini-agent-workspace',
      );
      const fallbackCard = host.findFirst(
        (el) => el.getAttribute('data-project-card') === 'fallback',
      );

      expect(sdsCard?.getAttribute('data-card-tone')).toBeNull();
      expect(miniCard?.getAttribute('data-card-tone')).toBeNull();
      expect(fallbackCard?.getAttribute('data-card-tone')).toBeNull();

      const sdsAccent = sdsCard?.style.getPropertyValue('--zv-project-accent');
      const miniAccent = miniCard?.style.getPropertyValue('--zv-project-accent');
      const fallbackAccent = fallbackCard?.style.getPropertyValue('--zv-project-accent');

      expect(sdsAccent).toBe('#2caf42');
      expect(miniAccent).toBe('#792ab2');
      expect(fallbackAccent).toBe(DEFAULT_ROUTE_COLOR_HEX);
      expect(sdsAccent).not.toBe(miniAccent);

      expect(
        sdsCard?.findFirst((el) => el.getAttribute('data-project-accent-bar') === 'sds')?.style
          .backgroundColor,
      ).toBe(sdsAccent);
      expect(
        miniCard?.findFirst(
          (el) => el.getAttribute('data-project-accent-bar') === 'mini-agent-workspace',
        )?.style.backgroundColor,
      ).toBe(miniAccent);
      expect(
        fallbackCard?.findFirst((el) => el.getAttribute('data-project-accent-bar') === 'fallback')
          ?.style.backgroundColor,
      ).toBe(fallbackAccent);
    }
  });
});
