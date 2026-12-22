import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { enBundle } from '@/locales/en';
import { registerLocaleBundle } from '@/locales/loader';
import {
  formatCompactCount,
  formatMarketCategoryLabel,
  getServerCategoryOptions,
} from '@/locales/v3/market-categories';
import zhCnBundle from '@/locales/zh-CN';
import { parseSmartPasteMcpConfig } from '../servers/mcp-v3-helpers';
import {
  DEFAULT_PAGE_SIZE,
  defaults,
  fetchCatalog,
  fixedPageSize,
  getDetail,
  PAGE_SIZE_OPTIONS,
  parseCatalog,
} from './catalog';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('built-in market sources and page sizes', () => {
  it('exposes 7 skill sources and 2 MCP sources with official homepages', () => {
    expect(defaults.skills.map((s) => s.id)).toEqual([
      'ms',
      'tencent',
      'clawhub',
      'cocoloop',
      'skill0',
      'vercel',
      'cf',
    ]);
    expect(defaults.mcp.map((s) => s.id)).toEqual(['registry', 'ms']);
    for (const src of [...defaults.skills, ...defaults.mcp]) {
      expect(src.homepage, `missing homepage for ${src.id}`).toMatch(/^https:\/\//);
    }
    expect(DEFAULT_PAGE_SIZE).toBe(24);
    expect(PAGE_SIZE_OPTIONS).toEqual([12, 24, 36, 48]);
    expect(fixedPageSize({ id: 'skill0' })).toBe(12);
    expect(fixedPageSize({ id: 'ms' })).toBeUndefined();
  });

  it('computes dynamic ModelScope MCP maxPages and sends page_size in request body', async () => {
    const msMcp = defaults.mcp[1];
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      data: { mcp_server_list: [{ id: '@org/demo', name: 'Demo' }], total_count: 250 },
    });
    const res36 = await fetchCatalog(
      'mcp',
      msMcp,
      '',
      2,
      '',
      false,
      new AbortController().signal,
      36,
    );
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toMatchObject({
      page: 2,
      page_size: 36,
    });
    // Math.floor(100 / 36) === 2 -> page 2 is the last reachable page
    expect(res36.more).toBe(false);
    expect(res36.limited).toBe(true);

    const res12Page7 = parseCatalog(
      { data: { mcp_server_list: [{ id: '@org/demo', name: 'Demo' }], total_count: 250 } },
      'mcp',
      msMcp,
      '',
      7,
      false,
      false,
      12,
    );
    // Math.floor(100 / 12) === 8 -> page 7 still has page 8
    expect(res12Page7.more).toBe(true);
    expect(res12Page7.limited).toBe(false);

    const res12Page8 = parseCatalog(
      { data: { mcp_server_list: [{ id: '@org/demo', name: 'Demo' }], total_count: 250 } },
      'mcp',
      msMcp,
      '',
      8,
      false,
      false,
      12,
    );
    expect(res12Page8.more).toBe(false);
    expect(res12Page8.limited).toBe(true);
  });
});

describe('new skill market adapters', () => {
  it('fetches and parses ClawHub with limit clamped to 20 and marker cursor', async () => {
    const clawhub = defaults.skills.find((s) => s.id === 'clawhub');
    expect(clawhub).toBeDefined();
    if (!clawhub) return;
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      results: [
        {
          slug: 'agent-browser',
          displayName: 'Agent Browser',
          summary: 'Fallback summary',
          metaContent: { DisplayDescription: 'Meta description', owner: 'meta-owner' },
          ownerHandle: 'claw-dev',
          version: '1.2.0',
        },
        {
          slug: 'plain-skill',
          summary: 'Plain summary',
          metaContent: { owner: 'only-meta' },
        },
        {
          slug: 'orphan-skill',
          summary: 'No owner',
        },
      ],
      nextMarker: 'm-next',
    });

    const page = await fetchCatalog(
      'skills',
      clawhub,
      '',
      1,
      'm-prev',
      false,
      new AbortController().signal,
      36,
    );
    const reqUrl = new URL(JSON.parse(String(spy.mock.calls[0][1]?.body)).url);
    expect(reqUrl.searchParams.get('q')).toBe('');
    expect(reqUrl.searchParams.get('limit')).toBe('20');
    expect(reqUrl.searchParams.get('marker')).toBe('m-prev');

    expect(page.cursor).toBe('m-next');
    expect(page.more).toBe(true);
    expect(page.items[0]).toMatchObject({
      name: 'Agent Browser',
      description: 'Meta description',
      author: 'claw-dev',
      marketUrl: 'https://cn.clawhub-mirror.com/claw-dev/agent-browser',
      source: undefined,
      download: 'https://cn.clawhub-mirror.com/api/v1/download?slug=agent-browser&version=1.2.0',
    });
    expect(page.items[1]).toMatchObject({
      name: 'plain-skill',
      description: 'Plain summary',
      author: 'only-meta',
      marketUrl: 'https://cn.clawhub-mirror.com/only-meta/plain-skill',
      source: undefined,
      download: 'https://cn.clawhub-mirror.com/api/v1/download?slug=plain-skill',
    });
    expect(page.items[2]).toMatchObject({
      name: 'orphan-skill',
      marketUrl: 'https://cn.clawhub-mirror.com/skill/orphan-skill',
      source: undefined,
    });
  });

  it('fetches and parses CocoLoop omitting sort when keyword is present and ignoring emoji icons', async () => {
    const cocoloop = defaults.skills.find((s) => s.id === 'cocoloop');
    expect(cocoloop).toBeDefined();
    if (!cocoloop) return;
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      items: [
        {
          id: 'sk-42',
          name: 'Safe Audit',
          brief: 'Security skill brief',
          subtitle: 'Subtitle fallback',
          author: 'cocoloop-sec',
          icon: '🛡️',
          download_url: 'https://cdn.cocoloop.cn/skills/sk-42.zip',
        },
        {
          id: 99,
          name: 'Unsafe Link',
          subtitle: 'Uses subtitle',
          download_url: 'http://insecure.example.com/a.zip',
        },
      ],
      total: 60,
    });

    const browse = await fetchCatalog(
      'skills',
      cocoloop,
      '',
      1,
      '',
      false,
      new AbortController().signal,
      24,
    );
    const browseUrl = new URL(JSON.parse(String(spy.mock.calls[0][1]?.body)).url);
    expect(browseUrl.searchParams.get('sort')).toBe('downloads');
    expect(browseUrl.searchParams.get('keyword')).toBeNull();
    expect(browseUrl.searchParams.get('page_size')).toBe('24');
    expect(browse.more).toBe(true);
    expect(browse.items[0]).toMatchObject({
      name: 'Safe Audit',
      description: 'Security skill brief',
      author: 'cocoloop-sec',
      logo: undefined,
      marketUrl: 'https://hub.cocoloop.cn/skills/sk-42',
      source: undefined,
      download: 'https://cdn.cocoloop.cn/skills/sk-42.zip',
    });
    expect(browse.items[1].download).toBeUndefined();
    expect(browse.items[1].marketUrl).toBe('https://hub.cocoloop.cn/skills/99');
    expect(browse.items[1].source).toBeUndefined();

    await fetchCatalog('skills', cocoloop, 'audit', 1, '', false, new AbortController().signal, 24);
    const searchUrl = new URL(JSON.parse(String(spy.mock.calls[1][1]?.body)).url);
    expect(searchUrl.searchParams.get('keyword')).toBe('audit');
    expect(searchUrl.searchParams.get('sort')).toBeNull();
  });

  it('fetches and parses Skill0 using pagination.hasNext, authorAvatar, https-only githubUrl and skill0-json format', async () => {
    const skill0 = defaults.skills.find((s) => s.id === 'skill0');
    expect(skill0).toBeDefined();
    if (!skill0) return;
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      skills: [
        {
          id: 's0/code-review',
          name: 'Code Review',
          description: 'Reviews diffs',
          author: 'alice',
          authorAvatar: 'https://avatars.githubusercontent.com/u/1',
          githubUrl: 'https://github.com/alice/code-review',
        },
        {
          id: 'native-one',
          name: 'Native Skill',
          githubUrl: 'native://builtin/skill',
        },
      ],
      pagination: { hasNext: true },
    });

    const page = await fetchCatalog(
      'skills',
      skill0,
      'review',
      2,
      '',
      false,
      new AbortController().signal,
      36,
    );
    const reqBody = JSON.parse(String(spy.mock.calls[0][1]?.body));
    const reqUrl = new URL(reqBody.url);
    expect(reqUrl.searchParams.get('page')).toBe('2');
    expect(reqUrl.searchParams.get('search')).toBe('review');
    expect(reqBody.page_size).toBe(12);
    expect(page.more).toBe(true);
    expect(page.items[0]).toMatchObject({
      name: 'Code Review',
      logo: 'https://avatars.githubusercontent.com/u/1',
      marketUrl: 'https://skill0.io/zh/skills/s0%2Fcode-review',
      source: 'https://github.com/alice/code-review',
      download: 'https://skill0.io/api/skills/s0%2Fcode-review/download',
      format: 'skill0-json',
    });
    expect(page.items[1].marketUrl).toBe('https://skill0.io/zh/skills/native-one');
    expect(page.items[1].source).toBeUndefined();
    expect(page.items[1].format).toBe('skill0-json');

    const enPage = parseCatalog(
      {
        skills: [
          {
            id: 'pytorch-pytorch-.claude-skills-skill-writer-skill-md',
            name: 'Skill Writer',
            githubUrl: 'https://github.com/pytorch/pytorch/tree/main/.claude/skills/skill-writer',
          },
        ],
        pagination: { hasNext: false },
      },
      'skills',
      skill0,
      '',
      1,
      true,
    );
    expect(enPage.items[0]).toMatchObject({
      marketUrl: 'https://skill0.io/en/skills/pytorch-pytorch-.claude-skills-skill-writer-skill-md',
      source: 'https://github.com/pytorch/pytorch/tree/main/.claude/skills/skill-writer',
    });

    const lastPage = parseCatalog(
      {
        skills: Array.from({ length: 12 }, (_, i) => ({ id: `id-${i}`, name: `Skill ${i}` })),
        pagination: { hasNext: false },
      },
      'skills',
      skill0,
      '',
      1,
      false,
    );
    expect(lastPage.more).toBe(false);
  });

  it('builds SkillHub marketUrl, maps upstream_url to source, and discards HTTP 405 api.skillhub.cn homepage', () => {
    const tencent = defaults.skills.find((s) => s.id === 'tencent');
    expect(tencent).toBeDefined();
    if (!tencent) return;

    const page = parseCatalog(
      {
        data: {
          skills: [
            {
              slug: 'tencent-docs',
              name: 'Tencent Docs',
              version: '1.0.0',
              homepage: 'https://api.skillhub.cn/tencent-adm/tencent-docs',
              namespace: { handle: 'tencent-adm', publicSlug: 'tencent-docs' },
            },
            {
              slug: 'self-improving-agent',
              name: 'Self Improving',
              homepage: 'https://api.skillhub.cn/pskoett/self-improving-agent',
              upstream_url: 'https://clawhub.ai/pskoett/self-improving-agent',
              namespace: { handle: 'pskoett', publicSlug: 'self-improving-agent' },
            },
            {
              slug: 'fallback-slug',
              name: 'Fallback Skill',
              homepage: 'https://api.skillhub.cn/fallback-slug',
              labels: { pricing_type: 'paid' },
            },
          ],
          total: 3,
        },
      },
      'skills',
      tencent,
      '',
      1,
      false,
    );

    expect(page.items[0]).toMatchObject({
      marketUrl: 'https://skillhub.cn/skills/tencent-adm/tencent-docs',
      source: undefined,
      download: 'https://api.skillhub.cn/api/v1/download?slug=tencent-docs&version=1.0.0',
    });
    expect(page.items[1]).toMatchObject({
      marketUrl: 'https://skillhub.cn/skills/pskoett/self-improving-agent',
      source: 'https://clawhub.ai/pskoett/self-improving-agent',
      download: 'https://api.skillhub.cn/api/v1/download?slug=self-improving-agent',
    });
    expect(page.items[2]).toMatchObject({
      marketUrl: 'https://skillhub.cn/skills/fallback-slug',
      source: undefined,
    });
    expect(page.items[2].download).toBeUndefined();
  });
});

describe('ModelScope MCP parser fixes', () => {
  it.each([
    'streamable_http',
    'streamableHttp',
    'streamable-http',
    'streamablehttp',
    'http',
    'sse',
  ])(
    'normalizes remote type %s and extracts header_* parameters without copying secrets',
    async (rawType) => {
      vi.spyOn(api, 'apiRequest').mockResolvedValue({
        data: {
          server_config: [
            {
              mcpServers: {
                amap: {
                  type: rawType,
                  url: 'https://mcp.example.com/mcp',
                  headers: { 'X-Existing': 'secret-1' },
                },
              },
              parameters: {
                header_Authorization: 'Bearer leaked-value',
                'header_x-existing': 'duplicate-ignored',
                env_IGNORED_ON_REMOTE: 'nope',
                header___proto__: 'bad',
              },
            },
          ],
        },
      });
      const item = await getDetail(
        { name: 'amap', description: '', author: '', detail: 'https://modelscope.cn/detail' },
        new AbortController().signal,
      );
      expect(item.required).toEqual(['X-Existing', 'Authorization']);
      expect(item.config).not.toContain('secret-1');
      expect(item.config).not.toContain('leaked-value');
      expect(parseSmartPasteMcpConfig(item.config ?? '')).toMatchObject({
        name: 'amap',
        transport: rawType === 'sse' ? 'sse' : 'http',
        url: 'https://mcp.example.com/mcp',
      });
    },
  );

  it('accepts versioned packages, multi-arg npx/uvx, placeholder vars and env_* parameters while blocking shell metacharacters', async () => {
    const tokenArg = `Authorization: Bearer ${['$', '{API_TOKEN}'].join('')}`;
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValueOnce({
      data: {
        server_config: [
          {
            mcpServers: {
              remoteBridge: {
                command: 'npx',
                args: [
                  '-y',
                  'mcp-remote@latest',
                  'https://mcp.example.com/sse',
                  '--header',
                  tokenArg,
                ],
                env: { EXISTING_ENV: 'do-not-copy' },
              },
            },
            parameters: {
              env_EXISTING_ENV: 'dup',
              env_EXTRA_KEY: 'secret-param',
              header_IgnoredOnStdio: 'nope',
            },
          },
        ],
      },
    });

    const valid = await getDetail(
      { name: 'bridge', description: '', author: '', detail: 'https://modelscope.cn/detail' },
      new AbortController().signal,
    );
    expect(valid.required).toEqual(['EXISTING_ENV', 'EXTRA_KEY', 'API_TOKEN']);
    expect(valid.config).not.toContain('do-not-copy');
    expect(valid.config).not.toContain('secret-param');
    expect(parseSmartPasteMcpConfig(valid.config ?? '')).toMatchObject({
      command: 'npx',
      args: ['mcp-remote@latest', 'https://mcp.example.com/sse', '--header', tokenArg],
    });

    for (const badArgs of [
      ['-y', 'pkg', '--flag', 'a;rm -rf /'],
      ['-y', 'pkg', '$(whoami)'],
      ['-y', 'pkg', '`id`'],
      ['-y', 'pkg', 'foo | bar'],
      ['-y', 'pkg', 'line1\nline2'],
      ['-y', 'pkg', '$UNBRACED'],
    ]) {
      spy.mockResolvedValueOnce({
        data: {
          server_config: [{ mcpServers: { evil: { command: 'npx', args: badArgs } } }],
        },
      });
      const rejected = await getDetail(
        { name: 'evil', description: '', author: '', detail: 'https://modelscope.cn/detail' },
        new AbortController().signal,
      );
      expect(rejected.config, `expected rejection for ${badArgs.join(' ')}`).toBeUndefined();
    }
  });

  it('extracts real upstream categories and popularity stats and forwards verified server-side category filters', async () => {
    const msMcp = defaults.mcp.find((s) => s.id === 'ms');
    const skillhub = defaults.skills.find((s) => s.id === 'tencent');
    const cocoloop = defaults.skills.find((s) => s.id === 'cocoloop');
    expect(msMcp && skillhub && cocoloop).toBeTruthy();
    if (!msMcp || !skillhub || !cocoloop) return;
    const spy = vi
      .spyOn(api, 'apiRequest')
      .mockResolvedValueOnce({
        data: {
          mcp_server_list: [
            {
              id: 'org/browser-mcp',
              name: 'Browser MCP',
              description: 'Automates tabs',
              categories: ['browser-automation'],
              view_count: 15200,
              github_stars: 4600,
            },
          ],
          total_count: 1,
        },
      })
      .mockResolvedValueOnce({
        data: {
          skills: [
            {
              slug: 'ppt-helper',
              name: 'PPT Helper',
              description: 'Slide automation',
              category: 'office-efficiency',
              downloads: 1965000,
              stars: 4600,
            },
          ],
          total: 1,
        },
      });

    const mcpPage = await fetchCatalog(
      'mcp',
      msMcp,
      '',
      1,
      '',
      true,
      new AbortController().signal,
      24,
      'browser-automation',
    );
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body)).category).toBe('browser-automation');
    expect(mcpPage.items[0]).toMatchObject({
      category: 'browser-automation',
      stats: { views: 15200, stars: 4600 },
    });

    const skillPage = await fetchCatalog(
      'skills',
      skillhub,
      '',
      1,
      '',
      false,
      new AbortController().signal,
      24,
      'office-efficiency',
    );
    const skillUrl = new URL(JSON.parse(String(spy.mock.calls[1][1]?.body)).url);
    expect(skillUrl.searchParams.get('category')).toBe('office-efficiency');
    expect(skillPage.items[0]).toMatchObject({
      category: 'office-efficiency',
      stats: { downloads: 1965000, stars: 4600 },
    });

    const cocoParsed = parseCatalog(
      {
        items: [
          { id: 'c1', name: 'Sec Tool', category: '安全工具', downloads: 0, github_stars: 120 },
        ],
        total: 1,
      },
      'skills',
      cocoloop,
      '',
      1,
      true,
    );
    expect(cocoParsed.items[0]).toMatchObject({ category: '安全工具', stats: { stars: 120 } });
    expect(cocoParsed.items[0].stats?.downloads).toBeUndefined();

    expect(getServerCategoryOptions('mcp', 'ms')).toHaveLength(10);
    expect(getServerCategoryOptions('skills', 'ms')).toHaveLength(10);
    expect(getServerCategoryOptions('skills', 'tencent')).toHaveLength(11);
    expect(getServerCategoryOptions('skills', 'cocoloop')).toHaveLength(7);
    expect(getServerCategoryOptions('skills', 'clawhub')).toBeNull();
    expect(getServerCategoryOptions('mcp', 'registry')).toBeNull();
    registerLocaleBundle('en', enBundle);
    registerLocaleBundle('zh-CN', zhCnBundle);
    expect(formatMarketCategoryLabel('browser-automation', 'zh-CN')).toBe('浏览器自动化');
    expect(formatMarketCategoryLabel('office-efficiency', 'en')).toBe('Office & Efficiency');
    expect(formatMarketCategoryLabel('custom-cat', 'en')).toBe('custom-cat');
    expect(formatCompactCount(4600, 'zh-CN')).toBe('4.6 千');
    expect(formatCompactCount(1_965_000, 'zh-CN')).toBe('196.5 万');
    expect(formatCompactCount(4600, 'en')).toBe('4.6k');
    expect(formatCompactCount(1_965_000, 'en')).toBe('2M');
    expect(formatCompactCount(950, 'en')).toBe('950');
    expect(formatCompactCount(0, 'en')).toBe('');
  });
});
