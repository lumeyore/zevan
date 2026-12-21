import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsSectionId } from '@/components/settings/settings-nav';
import type { NavTab } from '@/components/zevan-glyph';
import * as api from '@/lib/api';
import { translate } from '@/lib/locale-store';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { resetTabPreloadState } from '@/pages/lazy-tabs';
import type { ProjectsPageProps } from '@/pages/projects-page';
import type { SkillsPageProps } from '@/pages/skills-page';
import type { TokensPageProps } from '@/pages/tokens-page';
import type { McpSubTab } from '@/pages/upstreams-page';
import { makeEmptyOverview } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

let capturedSkillsProps: SkillsPageProps | null = null;
let capturedProjectsProps: ProjectsPageProps | null = null;
let capturedTokensProps: TokensPageProps | null = null;
type OverviewNav = (tab: NavTab, projectId?: string, options?: { callId?: number | null }) => void;
let capturedOverviewNav: OverviewNav | null = null;
let capturedCallId: number | null | undefined;
let capturedUpstreamsSubTabReq: { tab: McpSubTab; nonce: number } | null | undefined = null;
let capturedSettingsInitialSection: SettingsSectionId | undefined;

vi.mock('@/pages/overview-page', () => ({
  OverviewPage: (props: { onNavigateTab: OverviewNav }) => {
    capturedOverviewNav = props.onNavigateTab;
    return createElement('div', { 'data-testid': 'mock-overview' }, 'OVERVIEW');
  },
}));
vi.mock('@/pages/upstreams-page', () => ({
  UpstreamsPage: (props: { subTabRequest?: { tab: McpSubTab; nonce: number } | null }) => {
    capturedUpstreamsSubTabReq = props.subTabRequest;
    return createElement('div', { 'data-testid': 'mock-upstreams' }, 'UPSTREAMS');
  },
}));
vi.mock('@/pages/skills-page', () => ({
  SkillsPage: (props: SkillsPageProps) => {
    capturedSkillsProps = props;
    return createElement('div', { 'data-testid': 'mock-skills' }, 'SKILLS');
  },
}));
vi.mock('@/pages/projects-page', () => ({
  ProjectsPage: (props: ProjectsPageProps) => {
    capturedProjectsProps = props;
    return createElement('div', { 'data-testid': 'mock-projects' }, 'PROJECTS');
  },
}));
vi.mock('@/pages/tokens-page', () => ({
  TokensPage: (props: TokensPageProps) => {
    capturedTokensProps = props;
    return createElement('div', { 'data-testid': 'mock-tokens' }, 'TOKENS');
  },
}));
vi.mock('@/pages/calls-page', () => ({
  CallsPage: (props: { initialCallId?: number | null }) => {
    capturedCallId = props.initialCallId;
    return createElement('div', { 'data-testid': 'mock-calls' }, 'CALLS');
  },
}));
vi.mock('@/pages/settings-page', () => ({
  SettingsPage: (props: { initialSection?: SettingsSectionId }) => {
    capturedSettingsInitialSection = props.initialSection;
    return createElement('div', { 'data-testid': 'mock-settings' }, 'SETTINGS');
  },
}));
vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: Record<string, unknown>) =>
    p.open
      ? createElement(
          'div',
          { 'data-testid': 'mock-confirm' },
          String(p.title),
          createElement(
            'button',
            { type: 'button', onClick: () => (p.onOpenChange as (o: boolean) => void)(false) },
            String(p.cancelText ?? 'Cancel'),
          ),
          createElement(
            'button',
            { type: 'button', onClick: p.onConfirm as () => void },
            String(p.confirmText),
          ),
        )
      : null,
}));

import { App } from './App';

describe('App cross-page collaboration and active-nav reset', () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    resetTabPreloadState();
    clearPageCache();
    const store = new Map<string, string>([['zevan_admin_token', 'zv_adm_test']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items: [] });
    vi.spyOn(api, 'subscribeGatewayEvents').mockReturnValue(() => {});
    vi.spyOn(api, 'apiRequest').mockResolvedValue({ skills: [] });
  });

  afterEach(() => {
    capturedSkillsProps = null;
    capturedProjectsProps = null;
    capturedTokensProps = null;
    capturedOverviewNav = null;
    capturedCallId = undefined;
    capturedUpstreamsSubTabReq = null;
    capturedSettingsInitialSection = undefined;
    cleanupDom?.();
    cleanupDom = null;
    clearPageCache();
    resetTabPreloadState();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const mountApp = async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    (dom.doc as unknown as { querySelector: () => null }).querySelector = () => null;
    dom.win.requestIdleCallback = vi.fn(() => 1);
    dom.win.cancelIdleCallback = vi.fn();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    await act(async () => {
      root.render(createElement(ThemeProvider, null, createElement(App)));
      await Promise.resolve();
      await Promise.resolve();
    });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const clickLabel = async (label: string) => {
      await act(async () => {
        host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes(label))?.click();
        await tick();
      });
    };
    return {
      host,
      clickNav: (
        key:
          | 'nav.skills'
          | 'nav.projects'
          | 'nav.overview'
          | 'nav.upstreams'
          | 'nav.tokens'
          | 'nav.calls'
          | 'nav.settings',
      ) => clickLabel(translate(key)),
      clickLabel,
      tick,
      unmount: () => act(async () => root.unmount()),
    };
  };

  it('resets Skills and Projects on active sidebar re-click while guarding unsaved Skill edits', async () => {
    const { host, clickNav, clickLabel, unmount } = await mountApp();
    try {
      await clickNav('nav.skills');
      expect(capturedSkillsProps?.resetSignal).toBe(0);
      expect(capturedSkillsProps?.navigationRequest).toBeNull();

      // Re-clicking active Skills increments resetSignal
      await clickNav('nav.skills');
      expect(capturedSkillsProps?.resetSignal).toBe(1);

      // Re-clicking active Skills while dirty opens ConfirmDialog instead of silently discarding
      await act(async () => capturedSkillsProps?.onDirtyChange?.(true));
      await clickNav('nav.skills');
      expect(host.textContent).toContain(translate('skills.detail.unsavedLeaveTitle'));
      expect(capturedSkillsProps?.resetSignal).toBe(1);

      await clickLabel(translate('skills.files.discardCancel'));
      expect(capturedSkillsProps?.resetSignal).toBe(1);

      await clickNav('nav.skills');
      await clickLabel(translate('skills.files.discardConfirm'));
      expect(capturedSkillsProps?.resetSignal).toBe(2);

      // Re-clicking active Projects exits project detail and increments resetSignal
      await clickNav('nav.projects');
      expect(capturedProjectsProps?.resetSignal).toBe(0);
      await act(async () => capturedProjectsProps?.onSelectProject('proj-alpha'));
      expect(capturedProjectsProps?.selectedProjectId).toBe('proj-alpha');
      await clickNav('nav.projects');
      expect(capturedProjectsProps?.selectedProjectId).toBeNull();
      expect(capturedProjectsProps?.resetSignal).toBe(1);
    } finally {
      await unmount();
    }
  });

  it('passes exact call IDs when reopening a log and clears the target for ordinary Logs navigation', async () => {
    const { clickNav, tick, unmount } = await mountApp();
    try {
      for (const id of [37, 37, 38, null]) {
        await clickNav('nav.overview');
        await act(async () => {
          capturedOverviewNav?.('calls', undefined, { callId: id });
          await tick();
        });
        expect(capturedCallId).toBe(id);
      }
      await clickNav('nav.overview');
      await clickNav('nav.calls');
      expect(capturedCallId).toBeUndefined();
    } finally {
      await unmount();
    }
  });

  it('routes legacy Import links to MCP Local Discovery and Projects -> Skills Settings', async () => {
    const { host, clickNav, tick, unmount } = await mountApp();
    try {
      // Standalone Import button is removed from the sidebar
      expect(
        host.findFirst(
          (el) => el.tagName === 'BUTTON' && el.textContent.includes(translate('nav.import')),
        ),
      ).toBeNull();

      // Routing to 'import' opens MCP with the Local Discovery sub-tab selected
      await act(async () => {
        capturedOverviewNav?.('import');
        await tick();
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'mock-upstreams'),
      ).not.toBeNull();
      expect(capturedUpstreamsSubTabReq).toMatchObject({ tab: 'discovered' });

      // Entering Skills normally from another tab clears navigationRequest so default tab is preserved
      await clickNav('nav.overview');
      await clickNav('nav.skills');
      expect(capturedSkillsProps?.navigationRequest).toBeNull();

      // Projects -> Settings opens directly on the Skills section
      await clickNav('nav.projects');
      await act(async () => {
        capturedProjectsProps?.onOpenSkillsSettings?.();
        await tick();
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'mock-settings'),
      ).not.toBeNull();
      expect(capturedSettingsInitialSection).toBe('skills');
    } finally {
      await unmount();
    }
  });

  it('renders projects browse, tokens, and settings as full-bleed canvases and forwards live gateway events to TokensPage', async () => {
    const { host, clickNav, unmount } = await mountApp();
    try {
      for (const [navKey, viewKey] of [
        ['nav.projects', 'projects-list'],
        ['nav.tokens', 'tokens'],
        ['nav.settings', 'settings'],
      ] as const) {
        await clickNav(navKey);
        const pageView = host.findFirst((el) => el.getAttribute('data-page-view') === viewKey);
        expect(pageView).not.toBeNull();
        expect(pageView?.className).toContain('h-full');
        expect(pageView?.className).toContain('min-h-0');
        expect(pageView?.className).toContain('flex-1');
        expect(pageView?.className).toContain('overflow-hidden');
        const scrollHost = pageView?.parentNode as { className?: string } | null;
        expect(scrollHost?.className).toContain('p-0');
        expect(scrollHost?.className).toContain('overflow-hidden');
        expect(scrollHost?.className).not.toContain('px-[1.375rem]');
      }

      expect(typeof capturedTokensProps?.onSubscribeGatewayEvent).toBe('function');
      expect(typeof capturedTokensProps?.streamReady).toBe('boolean');
    } finally {
      await unmount();
    }
  });

  it('applies 44px unified header height and toggles bottom hairline between attached sub-header views and single-tab views', async () => {
    const { host, clickNav, unmount } = await mountApp();
    try {
      const hasClass = (el: { className?: string } | null | undefined, token: string) =>
        (el?.className ?? '').split(/\s+/).includes(token);
      const getHeader = () => host.findFirst((el) => el.tagName === 'HEADER');
      expect(document.documentElement.style.getPropertyValue('--zv-header-height')).toBe('44px');

      const assertHeader = (seam: 'attached' | 'divided') => {
        const header = getHeader();
        expect(header).not.toBeNull();
        expect(hasClass(header, 'h-[var(--zv-header-height)]')).toBe(true);
        expect(hasClass(header, 'bg-[var(--zv-header-bg)]')).toBe(true);
        expect(header?.getAttribute('data-header-seam')).toBe(seam);
        if (seam === 'attached') {
          expect(hasClass(header, 'border-b-0')).toBe(true);
          expect(hasClass(header, 'border-b')).toBe(false);
        } else {
          expect(hasClass(header, 'border-b')).toBe(true);
          expect(hasClass(header, 'border-b-0')).toBe(false);
        }
      };

      // Overview starts attached without middle hairline
      assertHeader('attached');

      for (const navKey of ['nav.upstreams', 'nav.skills', 'nav.settings'] as const) {
        await clickNav(navKey);
        assertHeader('attached');
      }

      for (const navKey of ['nav.tokens', 'nav.calls', 'nav.projects'] as const) {
        await clickNav(navKey);
        assertHeader('divided');
      }

      // Entering Project Detail attaches ProjectDetailSection header directly below titlebar
      await act(async () => capturedProjectsProps?.onSelectProject('proj-alpha'));
      assertHeader('attached');

      // Returning to Projects list restores the single hairline divider
      await act(async () => capturedProjectsProps?.onSelectProject(null));
      assertHeader('divided');
    } finally {
      await unmount();
    }
  });

  it('clears top titlebar brand mark, aligns 44px sidebar brand row, centers collapsed rail items, and omits stray footer dot', async () => {
    const { host, unmount } = await mountApp();
    try {
      const titlebar = host.findFirst((el) => el.getAttribute('data-desktop-titlebar') === 'true');
      expect(titlebar).not.toBeNull();
      expect(titlebar?.textContent).not.toContain('Zevan');
      expect(titlebar?.findFirst((el) => el.tagName.toLowerCase() === 'svg')).toBeNull();

      const brandHeader = host.findFirst(
        (el) => el.getAttribute('data-testid') === 'sidebar-brand-header',
      );
      expect(brandHeader?.className).toContain('h-[44px]');
      expect(brandHeader?.textContent).toContain('Zevan');

      // Collapse sidebar and verify every rail item centers along the 56px rail without a stray footer dot
      const collapseBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-pressed') === 'false',
      );
      expect(collapseBtn).not.toBeNull();
      await act(async () => {
        collapseBtn?.click();
        await Promise.resolve();
      });

      const collapsedBrand = host.findFirst(
        (el) => el.getAttribute('data-testid') === 'sidebar-brand-collapsed-copy',
      );
      expect(collapsedBrand?.className).toContain('mx-auto');
      expect(collapsedBrand?.className).toContain('size-[36px]');
      expect(
        collapsedBrand?.findFirst(
          (el) => el.getAttribute('data-sidebar-brand-status-dot') === 'true',
        ),
      ).not.toBeNull();

      const searchBtn = host.findFirst(
        (el) => el.getAttribute('data-sidebar-search-btn') === 'true',
      );
      expect(searchBtn?.className).toContain('mx-auto');
      expect(searchBtn?.className).toContain('size-[36px]');
      expect(searchBtn?.className).toContain('justify-center');
      expect(searchBtn?.findFirst((el) => el.tagName === 'KBD')).toBeNull();

      const navBtn = host.findFirst(
        (el) => el.getAttribute('data-sidebar-nav-item') === 'overview',
      );
      expect(navBtn?.className).toContain('mx-auto');
      expect(navBtn?.className).toContain('size-[36px]');
      expect(navBtn?.className).toContain('justify-center');
      expect(navBtn?.textContent.trim()).toBe('');

      const memBtn = host.findFirst((el) => el.getAttribute('data-sidebar-memory-btn') === 'true');
      expect(memBtn?.className).toContain('mx-auto');
      expect(memBtn?.className).toContain('size-[36px]');

      // Stray bottom footer live dot must be absent in collapsed state
      expect(
        host.findFirst((el) => el.getAttribute('data-sidebar-footer-live-dot') === 'true'),
      ).toBeNull();
    } finally {
      await unmount();
    }
  });
});
