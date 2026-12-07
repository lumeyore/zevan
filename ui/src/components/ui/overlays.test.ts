import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Drawer } from '@/components/motion/drawer';
import {
  APP_MAIN_OVERLAY_HOST_ID,
  AppDrawer,
  getPopoverMotionProps,
  OVERLAY_ENTER_TRANSITION,
  OVERLAY_EXIT_TRANSITION,
  resolveAppDrawerLayout,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';

describe('app drawer overlay layout and backdrop regressions', () => {
  it('anchors contained drawer inside main canvas host without sidebar offset or bottom margin', () => {
    expect(APP_MAIN_OVERLAY_HOST_ID).toBe('zevan-main-overlay-root');

    const rightLayout = resolveAppDrawerLayout('right', true);
    expect(rightLayout.backdropClassName).not.toContain('--zv-sidebar-width');
    expect(rightLayout.backdropClassName).not.toContain('--zv-header-height');
    expect(rightLayout.backdropClassName).not.toContain('inset-auto');
    expect(rightLayout.panelClassName).toContain('top-3');
    expect(rightLayout.panelClassName).toContain('bottom-3');
    expect(rightLayout.panelClassName).toContain('right-3');
    expect(rightLayout.panelClassName).toContain('w-[min(32rem,calc(100%-24px))]');
    expect(rightLayout.panelClassName).not.toContain('--zv-sidebar-width');

    const leftLayout = resolveAppDrawerLayout('left', true);
    expect(leftLayout.panelClassName).toContain('left-3');
    expect(leftLayout.panelClassName).not.toContain('right-3');

    const fallbackLayout = resolveAppDrawerLayout('right', false);
    expect(fallbackLayout.backdropClassName).toContain('top-[var(--zv-header-height)]');
    expect(fallbackLayout.backdropClassName).toContain('bottom-0');
    expect(fallbackLayout.backdropClassName).toContain('left-0');
    expect(fallbackLayout.backdropClassName).toContain('right-0');
    expect(fallbackLayout.backdropClassName).not.toContain('--zv-sidebar-width');
  });

  it('renders contained drawer backdrop with absolute inset-0 full coverage and zero margin', () => {
    const html = renderToStaticMarkup(
      createElement(
        Drawer,
        {
          open: true,
          contained: true,
          onOpenChange: () => {},
          ariaLabel: '测试抽屉',
          backdropClassName: 'bg-black/22',
        },
        createElement('div', null, 'drawer-body'),
      ),
    );
    expect(html).toContain('absolute');
    expect(html).toContain('inset-0');
    expect(html).toContain('m-0');
    expect(html).toContain('h-full');
    expect(html).toContain('w-full');
    expect(html).toContain('role="dialog"');
    expect(html).not.toContain('--zv-sidebar-width');
  });

  it('renders fallback AppDrawer without sidebar pixel offset when host container is absent', () => {
    const html = renderToStaticMarkup(
      createElement(
        AppDrawer,
        {
          open: true,
          onOpenChange: () => {},
          ariaLabel: '添加 MCP 服务',
        },
        createElement('div', null, 'sheet-body'),
      ),
    );
    expect(html).toContain('fixed');
    expect(html).toContain('m-0');
    expect(html).toContain('bottom-0');
    expect(html).toContain('left-0');
    expect(html).toContain('right-0');
    expect(html).not.toContain('--zv-sidebar-width');
  });

  it('resolves popover transform origin by placement and respects reduced motion', () => {
    expect(resolvePopoverTransformOrigin('bottom-start')).toBe('top left');
    expect(resolvePopoverTransformOrigin('bottom-end')).toBe('top right');
    expect(resolvePopoverTransformOrigin('top-start')).toBe('bottom left');
    expect(resolvePopoverTransformOrigin('top-end')).toBe('bottom right');
    expect(resolvePopoverTransformOrigin('right-end')).toBe('center left');
    expect(resolvePopoverTransformOrigin('left-start')).toBe('center right');

    const normal = getPopoverMotionProps(false);
    expect(normal.initial).toEqual({ opacity: 0, scale: 0.97 });
    expect(normal.animate).toEqual({
      opacity: 1,
      scale: 1,
      transition: OVERLAY_ENTER_TRANSITION,
    });
    expect(normal.exit).toEqual({
      opacity: 0,
      scale: 0.97,
      transition: OVERLAY_EXIT_TRANSITION,
    });

    const reduced = getPopoverMotionProps(true);
    expect(reduced.initial).toEqual({ opacity: 0 });
    expect(reduced.animate).toEqual({ opacity: 1, scale: 1, transition: { duration: 0 } });
    expect(reduced.exit).toEqual({ opacity: 0, transition: { duration: 0 } });
  });
});
