import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import Market from './Market';
import { MarketCategoryStrip } from './MarketCategoryStrip';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...actual,
    Dialog: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogContent: box,
    DialogDescription: box,
    DialogFooter: box,
    DialogTitle: box,
    DialogHeader: box,
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MarketCategoryStrip', () => {
  it('applies solid teal tile active styling, omits an All button, and toggles filter off on second click', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const onSelect = vi.fn();

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <MarketCategoryStrip
              categories={['skill-management', 'developer-tools']}
              activeCategory="developer-tools"
              onSelectCategory={onSelect}
            />
          </LocaleProvider>,
        );
      });

      const buttons = host.findAll((el) => el.tagName === 'BUTTON');
      expect(buttons).toHaveLength(2);
      expect(host.textContent).not.toContain('全部分类');

      const activeBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-item') === 'developer-tools',
      );
      expect(activeBtn?.getAttribute('aria-pressed')).toBe('true');
      const activeTile = activeBtn?.findFirst(
        (el) => el.getAttribute('data-market-category-tile') === 'true',
      );
      expect(activeTile?.className).toContain('zv-market-cat-tile-active');
      expect(activeTile?.className).not.toContain('bg-[#19C5B1]');

      await act(async () => activeBtn?.click());
      expect(onSelect).toHaveBeenLastCalledWith('');

      const inactiveBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-item') === 'skill-management',
      );
      await act(async () => inactiveBtn?.click());
      expect(onSelect).toHaveBeenLastCalledWith('skill-management');
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('shows edge fades and paging arrows when overflowing and maps vertical wheel to horizontal scroll', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <MarketCategoryStrip
              categories={[
                'ai-agent',
                'office-efficiency',
                'it-ops-security',
                'content-creation',
                'design-media',
                'knowledge-management',
              ]}
              activeCategory=""
              onSelectCategory={vi.fn()}
            />
          </LocaleProvider>,
        );
      });

      const strip = host.findFirst(
        (el) => el.getAttribute('data-market-category-strip') === 'true',
      ) as
        | (MiniElement & {
            scrollWidth: number;
            clientWidth: number;
            scrollLeft: number;
            scrollBy?: (opts: ScrollToOptions) => void;
          })
        | null;
      if (!strip) throw new Error('Expected category strip');

      // Initially not overflowing in empty MiniDom -> no arrows
      expect(
        host.findFirst((el) => el.getAttribute('data-market-category-scroll') === 'right'),
      ).toBeNull();

      // Simulate horizontal overflow and fire scroll to update arrow state
      strip.clientWidth = 400;
      strip.scrollWidth = 960;
      strip.scrollLeft = 0;
      const scrollBySpy = vi.fn((opts: ScrollToOptions) => {
        strip.scrollLeft = Math.max(0, Math.min(560, strip.scrollLeft + (opts.left ?? 0)));
      });
      strip.scrollBy = scrollBySpy;

      await act(async () => {
        strip.dispatchEvent({ type: 'scroll', target: strip } as unknown as Event);
      });

      expect(
        host.findFirst((el) => el.getAttribute('data-market-category-scroll') === 'left'),
      ).toBeNull();
      const rightBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-scroll') === 'right',
      );
      expect(rightBtn).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-market-category-fade') === 'right'),
      ).not.toBeNull();

      // Clicking right arrow scrolls smoothly and reveals left arrow
      await act(async () => rightBtn?.click());
      expect(scrollBySpy).toHaveBeenCalledWith({ left: 260, behavior: 'smooth' });
      expect(strip.scrollLeft).toBe(260);
      expect(
        host.findFirst((el) => el.getAttribute('data-market-category-scroll') === 'left'),
      ).not.toBeNull();

      // Vertical wheel translates to smooth horizontal scroll and calls preventDefault
      const preventDefault = vi.fn();
      await act(async () => {
        strip.dispatchEvent({
          type: 'wheel',
          deltaY: 120,
          deltaX: 0,
          preventDefault,
        } as unknown as Event);
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(scrollBySpy).toHaveBeenLastCalledWith({ left: 120, behavior: 'smooth' });
      expect(strip.scrollLeft).toBe(380);
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('shows icon category strip for verified server-filterable sources, supports click-again clear, and hides on uncategorized sources', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const spy = vi
      .spyOn(api, 'apiRequest')
      .mockResolvedValueOnce({
        data: {
          skills: [
            {
              id: 'org/ms-skill',
              display_name: 'ms-skill',
              description: 'ModelScope skill',
              category: 'developer-tools',
              downloads: 3200,
            },
          ],
          total: 1,
        },
      })
      .mockResolvedValueOnce({
        Data: {
          TotalCount: 1,
          SkillList: [
            {
              Path: 'org',
              Name: 'ms-filtered',
              DisplayName: 'ms-filtered',
              Description: 'Filtered MS',
              DownloadCount: 500,
              L1: { CatalogID: 'developer-tools' },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          skills: [
            {
              slug: 'hub-skill',
              name: 'hub-skill',
              description: 'SkillHub item',
              category: 'office-efficiency',
              stars: 4600,
              downloads: 1965000,
            },
          ],
          total: 1,
        },
      })
      .mockResolvedValueOnce({
        data: {
          skills: [
            {
              slug: 'hub-filtered',
              name: 'hub-filtered',
              description: 'Filtered SkillHub item',
              category: 'ai-agent',
              stars: 210,
            },
          ],
          total: 1,
        },
      })
      .mockResolvedValueOnce({
        data: {
          skills: [
            {
              slug: 'hub-all-again',
              name: 'hub-all-again',
              description: 'Cleared SkillHub item',
              category: 'office-efficiency',
            },
          ],
          total: 1,
        },
      })
      .mockResolvedValueOnce({
        results: [{ slug: 'claw-1', displayName: 'claw-1', summary: 'Claw item' }],
      });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Market kind="skills" refresh={0} />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const msStrip = host.findFirst(
        (el) => el.getAttribute('data-market-category-strip') === 'true',
      );
      expect(msStrip).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-market-stat') === 'downloads')?.textContent,
      ).toBe('3.2k');
      const devToolsBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-item') === 'developer-tools',
      );
      await act(async () => devToolsBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(devToolsBtn?.getAttribute('data-active')).toBe('true');
      const msCatBody = JSON.parse(String(spy.mock.calls[1][1]?.body));
      expect(msCatBody.url).toBe('https://www.modelscope.cn/api/v1/dolphin/skills');
      expect(msCatBody.category).toBe('developer-tools');

      const sourceTrigger = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Source',
      );
      await act(async () => sourceTrigger?.click());
      const tencentOpt = dom.doc.body.findFirst(
        (el: MiniElement) =>
          el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === 'tencent',
      );
      await act(async () => tencentOpt?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const aiAgentBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-item') === 'ai-agent',
      );
      expect(aiAgentBtn).not.toBeNull();
      await act(async () => aiAgentBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const hubCatBody = JSON.parse(String(spy.mock.calls[3][1]?.body));
      expect(new URL(hubCatBody.url).searchParams.get('category')).toBe('ai-agent');
      expect(
        host.findFirst((el) => el.getAttribute('data-market-stat') === 'stars')?.textContent,
      ).toBe('210');

      const activeAiBtn = host.findFirst(
        (el) => el.getAttribute('data-market-category-item') === 'ai-agent',
      );
      await act(async () => activeAiBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const clearedBody = JSON.parse(String(spy.mock.calls[4][1]?.body));
      expect(new URL(clearedBody.url).searchParams.get('category')).toBeNull();

      await act(async () => sourceTrigger?.click());
      const clawOpt = dom.doc.body.findFirst(
        (el: MiniElement) =>
          el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === 'clawhub',
      );
      await act(async () => clawOpt?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-market-category-strip') === 'true'),
      ).toBeNull();
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });
});
