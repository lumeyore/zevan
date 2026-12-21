import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom } from '@/test-utils/mini-dom';
import { defaults, type Item } from './catalog';
import { MarketSkillDetailView } from './MarketSkillDetailView';

afterEach(() => {
  vi.restoreAllMocks();
});

const SAMPLE_SOURCE = defaults.skills[0];

const SAMPLE_ITEM: Item = {
  name: 'skill-creator',
  description: 'Create and validate agent skills cleanly.',
  author: 'anthropics',
  license: 'MIT',
  category: 'skill-management',
  marketUrl: 'https://www.modelscope.cn/skills/@anthropics/skill-creator',
  source: 'https://github.com/anthropics/skills',
  subpath: 'skills/skill-creator',
  download: 'https://www.modelscope.cn/skills/@anthropics/skill-creator/archive/zip/master',
  stats: { stars: 121, downloads: 25600 },
};

describe('MarketSkillDetailView zero-disk preview', () => {
  it('renders memory_zip preview immediately from default_content, reads secondary files, forwards preview_id to import/stage, and never calls DELETE on exit', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const onBack = vi.fn();
    const onInspect = vi.fn();

    const stagedInspection = {
      stagingId: 'stg-from-preview-1',
      sourceType: 'archive',
      sourceRef: 'skill-creator.zip',
      candidates: [
        {
          subpath: '.',
          dirName: 'skill-creator',
          displayName: 'skill-creator',
          description: 'From frontmatter',
          tags: [],
          contentHash: 'hash-1',
          fileCount: 2,
          totalBytes: 120,
          warnings: [],
        },
      ],
    };

    const spy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path, init) => {
      if (path === '/market/skills/preview') {
        expect(JSON.parse(String(init?.body))).toEqual({
          url: SAMPLE_ITEM.download,
          subpath: SAMPLE_ITEM.subpath,
          force_git_clone: false,
        });
        return {
          mode: 'memory_zip',
          preview_id: 'prev-zip-1',
          files: [
            {
              relPath: 'SKILL.md',
              isBinary: false,
              isTooLarge: false,
              sizeBytes: 80,
              contentHash: 'h1',
            },
            {
              relPath: 'scripts/check.sh',
              isBinary: false,
              isTooLarge: false,
              sizeBytes: 40,
              contentHash: 'h2',
            },
          ],
          default_path: 'SKILL.md',
          default_content:
            '---\nname: skill-creator\ndescription: Frontmatter summary\n---\n# Guide Heading\n',
        };
      }
      if (path === '/market/skills/preview/prev-zip-1/read?path=scripts%2Fcheck.sh') {
        return {
          relPath: 'scripts/check.sh',
          isBinary: false,
          isTooLarge: false,
          sizeBytes: 40,
          contentHash: 'h2',
          text: 'echo ok',
        };
      }
      if (path === '/skills/import/stage') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.preview_id).toBe('prev-zip-1');
        return stagedInspection;
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <MarketSkillDetailView
              item={SAMPLE_ITEM}
              source={SAMPLE_SOURCE}
              captureLogoThumbnail={() => undefined}
              onBack={onBack}
              onInspect={onInspect}
            />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Workbench renders immediately from default_content without a secondary /read request
      expect(
        host.findFirst((el) => el.getAttribute('data-skill-file-workbench') === 'true'),
      ).not.toBeNull();
      expect(host.textContent).toContain('Guide Heading');
      expect(host.textContent).toContain('Frontmatter summary');
      expect(spy.mock.calls.filter(([p]) => p.includes('/read?'))).toHaveLength(0);
      expect(spy.mock.calls.filter(([p]) => p === '/skills/import/stage')).toHaveLength(0);

      // Clicking a secondary file fetches from /market/skills/preview/{preview_id}/read
      const scriptNode = host.findFirst(
        (el) => el.getAttribute('data-file-tree-file') === 'scripts/check.sh',
      );
      expect(scriptNode).not.toBeNull();
      await act(async () => scriptNode?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(host.textContent).toContain('echo ok');
      expect(spy.mock.calls.filter(([p]) => p.includes('/read?'))).toHaveLength(1);

      // Clicking Import calls POST /skills/import/stage with preview_id and opens modal via onInspect
      const importBtn = host.findFirst(
        (el) => el.getAttribute('data-market-detail-import') === 'true',
      );
      await act(async () => importBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(onInspect).toHaveBeenCalledTimes(1);
      expect(onInspect).toHaveBeenCalledWith(stagedInspection, {
        id: SAMPLE_SOURCE.id,
        name: SAMPLE_SOURCE.name,
        homepage: SAMPLE_SOURCE.homepage,
      });

      // Clicking Back and unmounting must NEVER fire DELETE /skills/import/staging
      const backBtn = host.findFirst((el) => el.getAttribute('data-detail-back') === 'true');
      await act(async () => backBtn?.click());
      expect(onBack).toHaveBeenCalledTimes(1);
      await act(async () => root.unmount());
      expect(spy.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    } finally {
      dom.cleanup();
    }
  });

  it('supports manual_git_required mode with on-demand Load file preview button passing force_git_clone: true', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const previewPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path, init) => {
      if (path === '/market/skills/preview') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        previewPayloads.push(body);
        if (!body.force_git_clone) {
          return {
            mode: 'manual_git_required',
            reason: 'non_github_git_requires_manual_preview',
            files: [],
          };
        }
        return {
          mode: 'fallback',
          preview_id: 'mprev_git_2',
          reason: 'git_clone_preview',
          files: [
            {
              path: 'SKILL.md',
              size: 19,
              is_dir: false,
            },
            {
              path: 'notes/extra.txt',
              size: 12,
              is_dir: false,
            },
          ],
          default_file: 'SKILL.md',
          default_content: {
            path: 'SKILL.md',
            content: '# Loaded On Demand',
            size: 19,
            binary: false,
            truncated: false,
          },
        };
      }
      if (path === '/market/skills/preview/mprev_git_2/read?path=notes%2Fextra.txt') {
        return {
          path: 'notes/extra.txt',
          content: 'extra cloned',
          size: 12,
          binary: false,
          truncated: false,
        };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <MarketSkillDetailView
              item={SAMPLE_ITEM}
              source={SAMPLE_SOURCE}
              captureLogoThumbnail={() => undefined}
              onBack={vi.fn()}
            />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(
        host.findFirst((el) => el.getAttribute('data-market-detail-manual-git') === 'true'),
      ).not.toBeNull();
      expect(host.textContent).toContain('Create and validate agent skills cleanly.');
      const loadBtn = host.findFirst(
        (el) => el.getAttribute('data-market-detail-load-preview') === 'true',
      );
      expect(loadBtn).not.toBeNull();
      expect(loadBtn?.textContent).toContain('Load file preview');

      await act(async () => loadBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(previewPayloads).toHaveLength(2);
      expect(previewPayloads[0]?.force_git_clone).toBe(false);
      expect(previewPayloads[1]?.force_git_clone).toBe(true);
      expect(host.textContent).toContain('Loaded On Demand');

      const extraNode = host.findFirst(
        (el) => el.getAttribute('data-file-tree-file') === 'notes/extra.txt',
      );
      expect(extraNode).not.toBeNull();
      await act(async () => extraNode?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(host.textContent).toContain('extra cloned');
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('renders smooth fallback summary without red error alerts when mode is fallback or preview fails', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path) => {
      if (path === '/market/skills/preview') {
        return {
          mode: 'fallback',
          preview_id: null,
          files: [],
          default_content: null,
        };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <MarketSkillDetailView
              item={SAMPLE_ITEM}
              source={SAMPLE_SOURCE}
              captureLogoThumbnail={() => undefined}
              onBack={vi.fn()}
            />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(
        host.findFirst((el) => el.getAttribute('data-market-detail-fallback') === 'true'),
      ).not.toBeNull();
      expect(host.textContent).toContain('Create and validate agent skills cleanly.');
      expect(host.findFirst((el) => el.getAttribute('role') === 'alert')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('forwards optional format field to preview request for non-ZIP catalog formats', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const spy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path, init) => {
      if (path === '/market/skills/preview') {
        expect(JSON.parse(String(init?.body))).toEqual({
          url: 'https://skill0.io/api/skills/demo/download',
          force_git_clone: false,
          format: 'skill0-json',
        });
        return {
          mode: 'memory_zip',
          preview_id: 'mprev_skill0',
          files: [{ path: 'SKILL.md', size: 12, is_dir: false }],
          default_file: 'SKILL.md',
          default_content: {
            path: 'SKILL.md',
            content: '# Skill0 Doc',
            size: 12,
            binary: false,
            truncated: false,
          },
        };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <MarketSkillDetailView
              item={{
                name: 'skill0-demo',
                description: 'Skill0 item',
                author: 'tester',
                download: 'https://skill0.io/api/skills/demo/download',
                format: 'skill0-json',
              }}
              source={SAMPLE_SOURCE}
              captureLogoThumbnail={() => undefined}
              onBack={vi.fn()}
            />
          </LocaleProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('Skill0 Doc');
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });
});
