import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_GLIDE_TRANSITION,
  HOVER_FADE_TRANSITION,
  HOVER_GLIDE_TRANSITION,
  measureNavItemRect,
  SidebarNav,
  type SidebarNavGroup,
} from '@/components/layout/SidebarNav';
import { TooltipProvider } from '@/components/motion/tooltip';
import { resolveSidebarTransitionClasses } from '@/components/sidebar-nav-button';
import {
  SidebarClientsIcon,
  SidebarLogsIcon,
  SidebarMcpIcon,
  SidebarOverviewIcon,
  SidebarProjectsIcon,
  SidebarSkillsIcon,
} from '@/components/sidebar-nav-icons';
import type { NavTab } from '@/components/zevan-glyph';
import { deCommon } from '@/locales/de/common';
import { enCommon } from '@/locales/en/common';
import { esCommon } from '@/locales/es/common';
import { frCommon } from '@/locales/fr/common';
import { jaCommon } from '@/locales/ja/common';
import { koCommon } from '@/locales/ko/common';
import { zhCnCommon } from '@/locales/zh-CN/common';
import { zhTwCommon } from '@/locales/zh-TW/common';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const GROUPS: readonly SidebarNavGroup[] = [
  {
    id: 'primary',
    items: [{ key: 'overview', title: 'Overview', icon: SidebarOverviewIcon, shortcutIndex: 1 }],
  },
  {
    id: 'manage',
    label: 'Manage',
    items: [
      {
        key: 'upstreams',
        title: 'MCP',
        icon: SidebarMcpIcon,
        shortcutIndex: 2,
      },
      { key: 'skills', title: 'Skills', icon: SidebarSkillsIcon, shortcutIndex: 3 },
      { key: 'projects', title: 'Projects', icon: SidebarProjectsIcon, shortcutIndex: 4 },
    ],
  },
  {
    id: 'connect',
    label: 'Connect',
    items: [
      { key: 'tokens', title: 'Clients', icon: SidebarClientsIcon, shortcutIndex: 5 },
      { key: 'calls', title: 'Logs', icon: SidebarLogsIcon, shortcutIndex: 6 },
    ],
  },
];

const TRACK_VIEWPORT_TOP = 92;

const EXPANDED_Y: Record<string, number> = {
  overview: 0,
  upstreams: 72.5,
  skills: 108.5,
  projects: 144.5,
  tokens: 217,
  calls: 253,
};

const COLLAPSED_Y: Record<string, number> = {
  overview: 0,
  upstreams: 51,
  skills: 87,
  projects: 123,
  tokens: 174,
  calls: 210,
};

function makeDomRect(top: number, height: number): DOMRect {
  return {
    x: 8,
    y: top,
    left: 8,
    top,
    right: 208,
    bottom: top + height,
    width: 200,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function applyItemGeometry(host: MiniElement, offsets: Record<string, number>) {
  const track = host.findFirst((el) => el.getAttribute('data-sidebar-nav-track') === 'true');
  if (track) {
    track.getBoundingClientRect = () => makeDomRect(TRACK_VIEWPORT_TOP, 320);
  }
  for (const [key, top] of Object.entries(offsets)) {
    const btn = host.findFirst((el) => el.getAttribute('data-sidebar-nav-item') === key);
    if (btn) {
      // Deliberately trap offsetTop at 0 to prove track-relative getBoundingClientRect is authoritative
      btn.offsetTop = 0;
      btn.offsetHeight = 34;
      btn.getBoundingClientRect = () => makeDomRect(TRACK_VIEWPORT_TOP + top, 34);
    }
  }
}

interface HarnessHandle {
  setTab: (next: NavTab) => void;
  setCollapsed: (next: boolean) => void;
}

interface SidebarNavHarnessProps {
  initialTab: NavTab;
  initialCollapsed: boolean;
  reduce: boolean;
  onSelect: (next: NavTab) => void;
  handleRef: { current: HarnessHandle | null };
}

function SidebarNavHarness({
  initialTab,
  initialCollapsed,
  reduce,
  onSelect,
  handleRef,
}: SidebarNavHarnessProps) {
  const [activeTab, setActiveTab] = useState<NavTab>(initialTab);
  const [collapsed, setCollapsed] = useState<boolean>(initialCollapsed);
  handleRef.current = { setTab: setActiveTab, setCollapsed };
  const { sidebarLabelTransition, sidebarCollapsedDotTransition } = resolveSidebarTransitionClasses(
    collapsed,
    reduce,
  );
  return (
    <TooltipProvider delay={180} closeDelay={0} skipDelay={250}>
      <SidebarNav
        groups={GROUPS}
        activeTab={activeTab}
        sidebarCollapsed={collapsed}
        reduce={reduce}
        modKeyLabel="Ctrl+"
        sidebarLabelTransition={sidebarLabelTransition}
        sidebarCollapsedDotTransition={sidebarCollapsedDotTransition}
        onSelect={(next) => {
          onSelect(next);
          setActiveTab(next);
        }}
      />
    </TooltipProvider>
  );
}

describe('SidebarNav option-3 sections, zero-offset tracking, and gliding pills', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountNav(opts?: {
    initialTab?: NavTab;
    collapsed?: boolean;
    reduce?: boolean;
    offsets?: Record<string, number>;
    beforeRender?: (dom: ReturnType<typeof installMiniDom>) => void;
  }) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    opts?.beforeRender?.(dom);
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

    const initialTab = opts?.initialTab ?? 'overview';
    const initialCollapsed = opts?.collapsed ?? false;
    const reduce = opts?.reduce ?? false;
    const onSelect = vi.fn();
    const handleRef: { current: HarnessHandle | null } = { current: null };

    const resizeListeners = new Set<() => void>();
    const origAdd = dom.win.addEventListener as (type: string, fn: () => void) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: () => void) => void;
    dom.win.addEventListener = (type: string, fn: () => void) => {
      if (type === 'resize') resizeListeners.add(fn);
      origAdd(type, fn);
    };
    dom.win.removeEventListener = (type: string, fn: () => void) => {
      if (type === 'resize') resizeListeners.delete(fn);
      origRemove(type, fn);
    };
    const fireResize = () => {
      for (const fn of Array.from(resizeListeners)) fn();
    };

    act(() =>
      root.render(
        <SidebarNavHarness
          initialTab={initialTab}
          initialCollapsed={initialCollapsed}
          reduce={reduce}
          onSelect={onSelect}
          handleRef={handleRef}
        />,
      ),
    );
    applyItemGeometry(host, opts?.offsets ?? (initialCollapsed ? COLLAPSED_Y : EXPANDED_Y));
    // Re-sync initial layout measurements after wiring synthetic MiniDOM rects
    act(() => {
      fireResize();
    });

    const getHoverPill = () =>
      host.findFirst((el) => el.getAttribute('data-sidebar-hover-pill') === 'true');
    const getActivePill = () =>
      host.findFirst((el) => el.getAttribute('data-sidebar-active-pill') === 'true');
    const getTrack = () =>
      host.findFirst((el) => el.getAttribute('data-sidebar-nav-track') === 'true');
    const getItem = (key: NavTab) =>
      host.findFirst((el) => el.getAttribute('data-sidebar-nav-item') === key);

    const hoverItem = (key: NavTab) => {
      const btn = getItem(key);
      act(() => {
        btn?.dispatchEvent({ type: 'mouseover', bubbles: true });
      });
    };
    const leaveTrack = () => {
      const track = getTrack();
      act(() => {
        track?.dispatchEvent({ type: 'mouseout', bubbles: true });
      });
    };

    return {
      dom,
      host,
      onSelect,
      getHoverPill,
      getActivePill,
      getItem,
      hoverItem,
      leaveTrack,
      setTab: (next: NavTab) => act(() => handleRef.current?.setTab(next)),
      setCollapsed: (next: boolean) => {
        act(() => handleRef.current?.setCollapsed(next));
        applyItemGeometry(host, next ? COLLAPSED_Y : EXPANDED_Y);
        act(() => {
          fireResize();
        });
      },
    };
  }

  it('renders Overview standalone at top with dimmed Manage/Connect headings and glides hover pill with 0px offset', () => {
    const view = mountNav({ initialTab: 'overview' });

    // Standalone Overview group renders no heading; Manage and Connect retain dimmed styling
    const headings = view.host.findAll(
      (el) => el.getAttribute('data-sidebar-group-heading') !== null,
    );
    expect(headings).toHaveLength(2);
    expect(
      view.host.findFirst((el) => el.getAttribute('data-sidebar-group-heading') === 'primary'),
    ).toBeNull();
    const manageHeading = view.host.findFirst(
      (el) => el.getAttribute('data-sidebar-group-heading') === 'manage',
    );
    const connectHeading = view.host.findFirst(
      (el) => el.getAttribute('data-sidebar-group-heading') === 'connect',
    );
    expect(manageHeading?.textContent).toBe('Manage');
    expect(connectHeading?.textContent).toBe('Connect');
    expect(manageHeading?.className).toContain('mt-3');
    expect(manageHeading?.className).toContain('text-[11.5px]');
    expect(manageHeading?.className).toContain('font-medium');
    expect(manageHeading?.className).toContain('text-[#7c828d]');
    expect(manageHeading?.className).toContain('dark:text-[#7b808c]');

    // Initial mount places active pill at standalone Overview without glide animation
    const activePill = view.getActivePill();
    expect(activePill?.getAttribute('data-active-visible')).toBe('true');
    expect(activePill?.style.transform).toBe('translate3d(0, 0px, 0)');
    expect(activePill?.style.height).toBe('34px');
    expect(activePill?.style.transition).toBe('none');
    expect(activePill?.className).toContain('z-[1]');
    expect(activePill?.className).toContain('bg-sidebar-active');
    expect(activePill?.className).toContain('border-0');
    expect(activePill?.className).toContain('shadow-none');

    // Nav buttons sit on z-[2] with transparent background and no per-button hover fill
    const skillsBtn = view.getItem('skills');
    expect(skillsBtn?.className).toContain('z-[2]');
    expect(skillsBtn?.className).toContain('bg-transparent');
    expect(skillsBtn?.className).not.toContain('hover:bg-sidebar-hover');

    // First entry onto Skills snaps transform in 0ms and fades in opacity only
    view.hoverItem('skills');
    const hoverPill = view.getHoverPill();
    expect(hoverPill?.getAttribute('data-hover-visible')).toBe('true');
    expect(hoverPill?.getAttribute('data-hover-gliding')).toBe('false');
    expect(hoverPill?.style.transform).toBe('translate3d(0, 108.5px, 0)');
    expect(hoverPill?.style.height).toBe('34px');
    expect(hoverPill?.style.opacity).toBe('1');
    expect(hoverPill?.style.transition).toBe(HOVER_FADE_TRANSITION);

    // Moving across group boundary from Manage to Connect enables 230ms gliding transition
    view.hoverItem('calls');
    expect(hoverPill?.getAttribute('data-hover-visible')).toBe('true');
    expect(hoverPill?.getAttribute('data-hover-gliding')).toBe('true');
    expect(hoverPill?.style.transform).toBe('translate3d(0, 253px, 0)');
    expect(hoverPill?.style.transition).toBe(HOVER_GLIDE_TRANSITION);

    // Moving onto active Overview fades out hover pill so it does not cover active card
    view.hoverItem('overview');
    expect(hoverPill?.getAttribute('data-hover-visible')).toBe('false');
    expect(hoverPill?.style.opacity).toBe('0');

    // Re-entering a non-active item snaps again in 0ms, then leaving track resets hoverVisible=false
    view.hoverItem('projects');
    expect(hoverPill?.getAttribute('data-hover-visible')).toBe('true');
    expect(hoverPill?.getAttribute('data-hover-gliding')).toBe('false');
    expect(hoverPill?.style.transform).toBe('translate3d(0, 144.5px, 0)');

    view.leaveTrack();
    expect(hoverPill?.getAttribute('data-hover-visible')).toBe('false');
    expect(hoverPill?.getAttribute('data-hover-gliding')).toBe('false');
    expect(hoverPill?.style.opacity).toBe('0');
    expect(hoverPill?.style.transition).toBe(HOVER_FADE_TRANSITION);
  });

  it('glides active pill smoothly across standalone Overview, Manage, and Connect on click and hides on Settings', () => {
    const view = mountNav({ initialTab: 'overview' });

    act(() => {
      view.getItem('calls')?.click();
    });
    expect(view.onSelect).toHaveBeenCalledWith('calls');
    const activePill = view.getActivePill();
    expect(activePill?.getAttribute('data-active-visible')).toBe('true');
    expect(activePill?.getAttribute('data-active-gliding')).toBe('true');
    expect(activePill?.style.transform).toBe('translate3d(0, 253px, 0)');
    expect(activePill?.style.transition).toBe(ACTIVE_GLIDE_TRANSITION);

    // Clicking back up to standalone Overview glides cleanly to 0px
    act(() => {
      view.getItem('overview')?.click();
    });
    expect(activePill?.getAttribute('data-active-gliding')).toBe('true');
    expect(activePill?.style.transform).toBe('translate3d(0, 0px, 0)');

    // Switching to Settings hides primary nav active pill
    view.setTab('settings');
    expect(activePill?.getAttribute('data-active-visible')).toBe('false');
    expect(activePill?.style.opacity).toBe('0');

    // Returning from Settings snaps cleanly to target item without flying from stale y
    view.setTab('projects');
    expect(activePill?.getAttribute('data-active-visible')).toBe('true');
    expect(activePill?.style.transform).toBe('translate3d(0, 144.5px, 0)');
    expect(activePill?.style.transition).toBe('none');
  });

  it('renders two subtle dividers in 56px collapsed rail and re-syncs active pill without jumping', () => {
    const view = mountNav({ initialTab: 'tokens' });
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 217px, 0)');

    view.hoverItem('skills');
    expect(view.getHoverPill()?.getAttribute('data-hover-visible')).toBe('true');

    view.setCollapsed(true);
    expect(
      view.host.findFirst((el) => el.getAttribute('data-sidebar-group-heading') !== null),
    ).toBeNull();
    const dividers = view.host.findAll(
      (el) => el.getAttribute('data-sidebar-collapsed-divider') === 'true',
    );
    expect(dividers).toHaveLength(2);

    // Active pill re-syncs to collapsed coordinate without gliding; hover pill resets cleanly
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 174px, 0)');
    expect(view.getActivePill()?.style.transition).toBe('none');
    expect(view.getHoverPill()?.getAttribute('data-hover-visible')).toBe('false');

    // Gliding hover still works across collapsed dividers
    view.hoverItem('upstreams');
    expect(view.getHoverPill()?.style.transform).toBe('translate3d(0, 51px, 0)');
    expect(view.getHoverPill()?.getAttribute('data-hover-gliding')).toBe('false');

    view.hoverItem('calls');
    expect(view.getHoverPill()?.style.transform).toBe('translate3d(0, 210px, 0)');
    expect(view.getHoverPill()?.getAttribute('data-hover-gliding')).toBe('true');
  });

  it('preserves active and hover glide transitions when ResizeObserver and document.fonts.ready exist', async () => {
    const observedTargets: Element[] = [];
    const roCallbacks: Array<() => void> = [];
    let roConstructCount = 0;

    class MockResizeObserver {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        roConstructCount += 1;
        this.cb = cb;
        roCallbacks.push(cb);
      }
      observe(target: Element) {
        observedTargets.push(target);
        // Mirror real browser ResizeObserver delivering an initial callback on observe
        this.cb();
      }
      disconnect() {}
      unobserve() {}
    }

    const view = mountNav({
      initialTab: 'overview',
      beforeRender: (dom) => {
        (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
        // Mirror Chromium/WebView2 where document.fonts.ready is an already-resolved Promise
        (dom.doc as unknown as { fonts?: { ready: Promise<void> } }).fonts = {
          ready: Promise.resolve(),
        };
      },
    });

    expect(roConstructCount).toBe(1);
    expect(observedTargets).toHaveLength(1);

    // Switching tabs must keep the active glide transition after microtasks and ResizeObserver ticks
    act(() => {
      view.getItem('calls')?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(roConstructCount).toBe(1);
    expect(view.getActivePill()?.getAttribute('data-active-gliding')).toBe('true');
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 253px, 0)');
    expect(view.getActivePill()?.style.transition).toBe(ACTIVE_GLIDE_TRANSITION);

    // A ResizeObserver callback with unchanged item geometry must not cancel the active glide
    act(() => {
      for (const cb of roCallbacks) cb();
    });
    expect(view.getActivePill()?.getAttribute('data-active-gliding')).toBe('true');
    expect(view.getActivePill()?.style.transition).toBe(ACTIVE_GLIDE_TRANSITION);

    // Hover glide across items must likewise survive an unchanged-geometry ResizeObserver tick
    view.hoverItem('upstreams');
    view.hoverItem('projects');
    expect(view.getHoverPill()?.getAttribute('data-hover-gliding')).toBe('true');
    expect(view.getHoverPill()?.style.transition).toBe(HOVER_GLIDE_TRANSITION);
    act(() => {
      for (const cb of roCallbacks) cb();
    });
    expect(view.getHoverPill()?.getAttribute('data-hover-gliding')).toBe('true');
    expect(view.getHoverPill()?.style.transition).toBe(HOVER_GLIDE_TRANSITION);

    // Switching tabs again continues to glide smoothly without reconstructing ResizeObserver
    act(() => {
      view.getItem('upstreams')?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(roConstructCount).toBe(1);
    expect(view.getActivePill()?.getAttribute('data-active-gliding')).toBe('true');
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 72.5px, 0)');
    expect(view.getActivePill()?.style.transition).toBe(ACTIVE_GLIDE_TRANSITION);

    // When geometry genuinely changes during resize, active pill snaps without gliding
    applyItemGeometry(view.host, COLLAPSED_Y);
    act(() => {
      for (const cb of roCallbacks) cb();
    });
    expect(view.getActivePill()?.getAttribute('data-active-gliding')).toBe('false');
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 51px, 0)');
    expect(view.getActivePill()?.style.transition).toBe('none');
  });

  it('measures exact track-relative coordinates even under nested relative wrappers or active .press scale', () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    teardown = () => dom.cleanup();

    const track = dom.doc.createElement('div');
    const nestedWrapper = dom.doc.createElement('div');
    const btn = dom.doc.createElement('button');
    track.appendChild(nestedWrapper);
    nestedWrapper.appendChild(btn);

    track.getBoundingClientRect = () => makeDomRect(92, 320);
    // Simulate a button nested inside a relative wrapper where offsetTop is 0 while real rect is +72.5px
    btn.offsetTop = 0;
    btn.offsetHeight = 34;
    btn.getBoundingClientRect = () => makeDomRect(92 + 72.5, 34);
    expect(
      measureNavItemRect(track as unknown as HTMLElement, btn as unknown as HTMLElement),
    ).toEqual({ top: 72.5, height: 34 });

    // Simulate active .press scale(0.97) shrinking visual height to 32.98px and shifting visual top by +0.51px
    dom.win.getComputedStyle = () => ({ transform: 'matrix(0.97, 0, 0, 0.97, 0, 0)' });
    btn.getBoundingClientRect = () => makeDomRect(92 + 72.5 + 0.51, 32.98);
    expect(
      measureNavItemRect(track as unknown as HTMLElement, btn as unknown as HTMLElement),
    ).toEqual({ top: 72.5, height: 34 });
  });

  it('disables transitions under reduced motion, keeps Two-Tone A tokens, and ships 8-locale Manage/Connect copy', () => {
    const view = mountNav({ initialTab: 'overview', reduce: true });

    view.hoverItem('skills');
    view.hoverItem('calls');
    expect(view.getHoverPill()?.style.transition).toBe('none');
    expect(view.getHoverPill()?.getAttribute('data-hover-gliding')).toBe('false');
    expect(view.getHoverPill()?.style.transform).toBe('translate3d(0, 253px, 0)');

    act(() => {
      view.getItem('projects')?.click();
    });
    expect(view.getActivePill()?.style.transition).toBe('none');
    expect(view.getActivePill()?.style.transform).toBe('translate3d(0, 144.5px, 0)');

    const activeIcon = view
      .getItem('projects')
      ?.findFirst((el) => el.tagName.toLowerCase() === 'svg');
    expect(activeIcon?.className).toContain('text-[var(--zv-sidebar-active-icon)]');
    expect(activeIcon?.className).toContain('size-[19px]');
    expect(activeIcon?.getAttribute('data-sidebar-icon')).toBe('projects');
    expect(activeIcon?.getAttribute('data-icon-state')).toBe('solid');

    const idleIcon = view.getItem('skills')?.findFirst((el) => el.tagName.toLowerCase() === 'svg');
    expect(idleIcon?.getAttribute('data-sidebar-icon')).toBe('skills');
    expect(idleIcon?.getAttribute('data-icon-state')).toBe('outline');
    expect(idleIcon?.className).toContain('text-[#52525b]');

    view.setCollapsed(true);
    const collapsedIcon = view
      .getItem('projects')
      ?.findFirst((el) => el.tagName.toLowerCase() === 'svg');
    expect(collapsedIcon?.className).toContain('size-[21px]');

    // Verify all 8 locales carry exact Manage and Connect group labels
    const localePairs: Array<[Record<string, string>, string, string]> = [
      [zhCnCommon, '管理', '连接'],
      [zhTwCommon, '管理', '連線'],
      [enCommon, 'Manage', 'Connect'],
      [jaCommon, '管理', '接続'],
      [koCommon, '관리', '연결'],
      [deCommon, 'Verwalten', 'Verbinden'],
      [frCommon, 'Gestion', 'Connexion'],
      [esCommon, 'Gestión', 'Conexión'],
    ];
    for (const [dict, manage, connect] of localePairs) {
      expect([dict['nav.group.manage'], dict['nav.group.connect']]).toEqual([manage, connect]);
    }
  });
});
