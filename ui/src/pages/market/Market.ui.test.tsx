import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import * as gitUrl from '@/lib/git-url';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import Market from './Market';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...actual,
    Dialog: ({
      children,
      onOpenChange,
    }: {
      children?: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) => (
      <div>
        {children}
        <button type="button" onClick={() => onOpenChange(false)}>
          Dismiss
        </button>
      </div>
    ),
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

describe('Market UI upgrades', () => {
  it('renders 4-column grid, SkillsViewModeToggle, official brand icons, homepage links in SourceManager, and passes source meta to onInspect', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const onInspect = vi.fn();

    const stagedPayload = {
      stagingId: 'stg-1',
      sourceType: 'archive',
      sourceRef: 'sample.zip',
      candidates: [
        {
          subpath: '.',
          dirName: 'sample-skill',
          displayName: 'sample-skill',
          description: '',
          tags: [],
          contentHash: 'h1',
          fileCount: 1,
          totalBytes: 24,
          warnings: [],
        },
      ],
    };
    const spy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path) => {
      if (path === '/market/catalog') {
        return {
          data: {
            skills: [
              {
                id: 'org/sample',
                display_name: 'sample-skill',
                source_url: 'https://github.com/org/sample',
              },
            ],
            total: 40,
          },
        };
      }
      if (path === '/market/skills/preview') {
        return {
          mode: 'memory_zip',
          preview_id: 'mprev_ui',
          files: [{ path: 'SKILL.md', size: 24, is_dir: false }],
          default_file: 'SKILL.md',
          default_content: {
            path: 'SKILL.md',
            content: '# Sample Skill',
            size: 24,
            binary: false,
            truncated: false,
          },
        };
      }
      if (path === '/skills/import/stage') return stagedPayload;
      return { removed: true };
    });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Market kind="skills" refresh={0} onInspect={onInspect} />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Default page_size is 24
      const firstBody = JSON.parse(String(spy.mock.calls[0][1]?.body));
      expect(firstBody.page_size).toBe(24);
      expect(new URL(firstBody.url).searchParams.get('page_size')).toBe('24');

      // 3-column grid class is mounted and SkillsViewModeToggle switches between grid and list
      const gridContainer = host.findFirst((el) =>
        (el.getAttribute('class') ?? '').includes('@[840px]:grid-cols-3'),
      );
      expect(gridContainer).not.toBeNull();
      expect(gridContainer?.getAttribute('class') ?? '').toContain('@[560px]:grid-cols-2');
      expect(gridContainer?.getAttribute('class') ?? '').not.toContain('grid-cols-4');
      const viewToggle = host.findFirst(
        (el) => el.getAttribute('data-skills-view-toggle') === 'true',
      );
      expect(viewToggle).not.toBeNull();
      // Card and list titles use F1 sans-serif font-[550] tracking-[-0.01em] without font-mono
      const titleBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'sample-skill',
      );
      expect(titleBtn?.className).toContain('font-sans');
      expect(titleBtn?.className).toContain('font-[550]');
      expect(titleBtn?.className).toContain('tracking-[-0.01em]');
      expect(titleBtn?.className).not.toContain('font-mono');
      expect(titleBtn?.className).not.toContain('font-semibold');

      const listBtn = host.findFirst((el) => el.getAttribute('data-view-mode') === 'list');
      expect(listBtn).not.toBeNull();
      await act(async () => listBtn?.click());
      expect(
        host.findFirst((el) => (el.getAttribute('class') ?? '').includes('@[840px]:grid-cols-3')),
      ).toBeNull();
      const listTitleBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'sample-skill',
      );
      expect(listTitleBtn?.className).toContain('font-sans');
      expect(listTitleBtn?.className).toContain('font-[550]');
      expect(listTitleBtn?.className).not.toContain('font-mono');
      const gridBtn = host.findFirst((el) => el.getAttribute('data-view-mode') === 'grid');
      await act(async () => gridBtn?.click());

      // Source selector trigger has brand icon and never uses max-w-[30%]
      const sourceTrigger = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Source',
      );
      expect(sourceTrigger).not.toBeNull();
      expect(sourceTrigger?.getAttribute('class') ?? '').not.toContain('max-w-[30%]');
      expect(
        sourceTrigger?.findFirst((el) => el.getAttribute('data-market-brand') === 'ms'),
      ).not.toBeNull();

      // SourceManager shows official homepage URLs and hides underlying API endpoints
      const manageBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Manage Data Sources',
      );
      await act(async () => manageBtn?.click());
      expect(host.textContent).toContain('https://www.modelscope.cn/skills');
      expect(host.textContent).toContain('https://skillhub.tencent.com');
      expect(host.textContent).toContain('https://cn.clawhub-mirror.com');
      expect(host.textContent).toContain('https://hub.cocoloop.cn');
      expect(host.textContent).toContain('https://skill0.io');
      expect(host.textContent).not.toContain('api.skillhub.cn/api/skills');
      expect(host.textContent).not.toContain('/openapi/v1/skills');
      const dismissBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss',
      );
      await act(async () => dismissBtn?.click());

      // Opening details enters full-width MarketSkillDetailView and passes source metadata on import
      const detailsBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'View details',
      );
      await act(async () => detailsBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-market-skill-detail') === 'true'),
      ).not.toBeNull();
      const importBtn = host.findFirst(
        (el) => el.getAttribute('data-market-detail-import') === 'true',
      );
      expect(importBtn).not.toBeNull();
      await act(async () => importBtn?.click());
      expect(onInspect).toHaveBeenCalledWith(stagedPayload, {
        id: 'ms',
        name: 'ModelScope',
        homepage: 'https://www.modelscope.cn/skills',
      });
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('resets to page 1 when changing page size and shows static fixed size for Skill0', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const spy = vi
      .spyOn(api, 'apiRequest')
      .mockResolvedValueOnce({
        data: { skills: [{ id: 'a/one', display_name: 'One' }], total: 80 },
      })
      .mockResolvedValueOnce({
        data: { skills: [{ id: 'a/two', display_name: 'Two' }], total: 80 },
      })
      .mockResolvedValueOnce({
        data: { skills: [{ id: 'a/three', display_name: 'Three' }], total: 80 },
      })
      .mockResolvedValueOnce({
        skills: [{ id: 's0-1', name: 'ZeroSkill' }],
        pagination: { hasNext: false },
      });

    const clickOption = async (value: string) => {
      const opt = dom.doc.body.findFirst(
        (el: MiniElement) =>
          el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === value,
      );
      expect(opt, `missing option ${value}`).not.toBeNull();
      await act(async () => opt?.click());
    };

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Market kind="skills" refresh={0} onInspect={vi.fn()} />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Advance to page 2
      const nextBtn = host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent === 'Next');
      await act(async () => nextBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(JSON.parse(String(spy.mock.calls[1][1]?.body)).page).toBe(2);

      // Change page size to 36 -> resets to page 1 with page_size 36
      await clickOption('36');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const resizedReq = JSON.parse(String(spy.mock.calls[2][1]?.body));
      expect(resizedReq.page).toBe(1);
      expect(resizedReq.page_size).toBe(36);
      expect(new URL(resizedReq.url).searchParams.get('page_size')).toBe('36');

      // Switch to Skill0 -> displays fixed 12/page badge instead of dropdown
      await clickOption('skill0');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const fixedBadge = host.findFirst(
        (el) => el.getAttribute('data-market-page-size-fixed') === '12',
      );
      expect(fixedBadge).not.toBeNull();
      expect(JSON.parse(String(spy.mock.calls[3][1]?.body)).page_size).toBe(12);
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('renders Scheme A dual-entry links in Review, deduplicates identical URLs, compacts GitHub subpaths, and prioritizes marketUrl on cards', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const openSpy = vi.spyOn(gitUrl, 'openWebUrl').mockResolvedValue(undefined);
    const deepGithub =
      'https://github.com/dhakalnirajan/blender-open-mcp/tree/main/packages/server';

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path, init) => {
      if (path === '/market/catalog') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (String(body.url).includes('cloudflare.com')) {
          return {
            skills: [{ name: 'cf-skill', description: 'Cloudflare skill', url: './cf.tar.gz' }],
          };
        }
        return {
          data: {
            skills: [
              {
                id: 'org/dual',
                display_name: 'Dual Skill',
                source_url: deepGithub,
              },
              {
                id: 'org/same',
                display_name: 'Same Link Skill',
                source_url: 'https://WWW.modelscope.cn/skills/org/same/',
              },
            ],
            total: 2,
          },
        };
      }
      return Promise.reject(new Error('offline'));
    });

    const clickOption = async (value: string) => {
      const opt = dom.doc.body.findFirst(
        (el: MiniElement) =>
          el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === value,
      );
      expect(opt, `missing option ${value}`).not.toBeNull();
      await act(async () => opt?.click());
    };

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Market kind="skills" refresh={0} onInspect={vi.fn()} />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Card footer link prioritizes marketUrl over upstream source
      const cardLink = host.findFirst(
        (el) =>
          el.tagName === 'A' &&
          el.getAttribute('href') === 'https://www.modelscope.cn/skills/org/dual',
      );
      expect(cardLink).not.toBeNull();
      expect(cardLink?.getAttribute('title')).toBe('https://www.modelscope.cn/skills/org/dual');
      await act(async () => cardLink?.click());
      expect(openSpy).toHaveBeenCalledWith('https://www.modelscope.cn/skills/org/dual');

      // Open full-width detail for dual-link item -> shows both market detail page and compacted GitHub link
      const dualBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Dual Skill',
      );
      await act(async () => dualBtn?.click());
      const detailRoot = () =>
        host.findFirst((el) => el.getAttribute('data-market-skill-detail') === 'true');
      const detailLink = detailRoot()?.findFirst(
        (el) => el.tagName === 'A' && el.textContent.includes('ModelScope page'),
      );
      const repoLink = detailRoot()?.findFirst(
        (el) =>
          el.tagName === 'A' &&
          el.textContent.includes('github.com/dhakalnirajan/blender-open-mcp'),
      );
      expect(detailLink?.getAttribute('href')).toBe('https://www.modelscope.cn/skills/org/dual');
      expect(detailLink?.getAttribute('title')).toBe('https://www.modelscope.cn/skills/org/dual');
      expect(repoLink?.getAttribute('href')).toBe(deepGithub);
      expect(repoLink?.getAttribute('title')).toBe(deepGithub);
      expect(repoLink?.textContent).not.toContain('/tree/main/');

      const backToList = async () => {
        const btn = host.findFirst((el) => el.getAttribute('data-detail-back') === 'true');
        await act(async () => btn?.click());
      };
      await backToList();

      // Open detail for identical normalized URLs -> only 1 market link rendered in detail header, no duplicate
      const sameBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Same Link Skill',
      );
      await act(async () => sameBtn?.click());
      const sameLinks = detailRoot()?.findAll(
        (el) =>
          el.tagName === 'A' &&
          (el.getAttribute('href') === 'https://www.modelscope.cn/skills/org/same' ||
            el.getAttribute('href') === 'https://WWW.modelscope.cn/skills/org/same/'),
      );
      expect(sameLinks).toHaveLength(1);
      await backToList();

      // Switch to Cloudflare (no marketUrl and no source) -> Detail header falls back to source.homepage
      await clickOption('cf');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const cfBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'cf-skill',
      );
      await act(async () => cfBtn?.click());
      const cfLinks = detailRoot()?.findAll(
        (el) =>
          el.tagName === 'A' && el.getAttribute('href') === 'https://developers.cloudflare.com',
      );
      expect(cfLinks?.length).toBe(1);
      expect(detailRoot()?.textContent).not.toContain('Cloudflare page');
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('preserves ModelScope MCP marketUrl alongside upstream source after getDetail and falls back on MCP Registry', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'apiRequest')
      .mockResolvedValueOnce({
        servers: [
          {
            server: {
              name: 'org.example/reg-demo',
              repository: { url: 'https://github.com/org/reg-demo/tree/main/server' },
              remotes: [{ type: 'streamable-http', url: 'https://example.org/mcp' }],
            },
          },
        ],
        metadata: {},
      })
      .mockResolvedValueOnce({
        data: {
          mcp_server_list: [{ id: '@dhakalnirajan/blender-open-mcp', name: 'blender-open-mcp' }],
          total_count: 1,
        },
      })
      .mockResolvedValueOnce({
        data: {
          source_url: 'https://github.com/dhakalnirajan/blender-open-mcp',
          server_config: [{ mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] } } }],
        },
      });

    const clickOption = async (value: string) => {
      const opt = dom.doc.body.findFirst(
        (el: MiniElement) =>
          el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === value,
      );
      expect(opt, `missing option ${value}`).not.toBeNull();
      await act(async () => opt?.click());
    };

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Market kind="mcp" refresh={0} onConfigure={vi.fn()} />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // MCP Registry uses ModelScope single-layer flat card (no inner box, no gradient, zero shadow)
      const regCard = host.findFirst(
        (el) => el.getAttribute('data-market-mcp-card') === 'org.example/reg-demo',
      );
      expect(regCard?.className).toContain('zv-mcp-card');
      expect(regCard?.className).toContain('shadow-none');
      expect(regCard?.getAttribute('data-card-tone')).toBeNull();
      expect(regCard?.findFirst((el) => el.hasAttribute('data-ms-card-inner'))).toBeNull();

      // MCP Registry has no marketUrl -> Review falls back to source name + compacted repo link
      const regBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'org.example/reg-demo',
      );
      await act(async () => regBtn?.click());
      const regRepoLink = host.findFirst(
        (el) => el.tagName === 'A' && el.textContent.includes('github.com/org/reg-demo'),
      );
      expect(regRepoLink?.getAttribute('title')).toBe(
        'https://github.com/org/reg-demo/tree/main/server',
      );
      expect(host.textContent).not.toContain('MCP Registry page');
      const dismissBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss',
      );
      await act(async () => dismissBtn?.click());

      // Switch to ModelScope MCP and open details -> both ModelScope page and GitHub link coexist
      await clickOption('ms');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const msBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'blender-open-mcp',
      );
      await act(async () => msBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const msPageLink = host.findFirst(
        (el) => el.tagName === 'A' && el.textContent.includes('ModelScope page'),
      );
      const msSourceLink = host.findFirst(
        (el) =>
          el.tagName === 'A' &&
          el.textContent.includes('github.com/dhakalnirajan/blender-open-mcp'),
      );
      expect(msPageLink?.getAttribute('href')).toBe(
        'https://www.modelscope.cn/mcp/servers/@dhakalnirajan/blender-open-mcp',
      );
      expect(msSourceLink?.getAttribute('href')).toBe(
        'https://github.com/dhakalnirajan/blender-open-mcp',
      );
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });
});
