import { describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { parseSmartPasteMcpConfig } from '../servers/mcp-v3-helpers';
import {
  defaults,
  fetchCatalog,
  firstPosInt,
  getDetail,
  parseCatalog,
  validDirectory,
} from './catalog';

describe('market directory adapters', () => {
  it('keeps the skill project, artwork, marketUrl and download targets distinct', () => {
    const { items } = parseCatalog(
      {
        data: {
          skills: [
            {
              id: '@pskoett/self-improving-agent',
              display_name: 'self-improvement',
              source_url: 'https://github.com/pskoett/self-improving-agent',
              logo_url: 'https://example.org/photo.jpg',
            },
            {
              id: 'iic/fun-denoise',
              display_name: 'fun-denoise',
              source_url: '',
            },
          ],
          total: 2,
        },
      },
      'skills',
      defaults.skills[0],
      '',
      1,
      false,
    );
    expect(items[0]).toMatchObject({
      name: 'self-improvement',
      marketUrl: 'https://www.modelscope.cn/skills/@pskoett/self-improving-agent',
      source: 'https://github.com/pskoett/self-improving-agent',
      logo: 'https://example.org/photo.jpg',
      download: 'https://www.modelscope.cn/skills/@pskoett/self-improving-agent/archive/zip/master',
    });
    expect(items[1]).toMatchObject({
      name: 'fun-denoise',
      marketUrl: 'https://www.modelscope.cn/skills/iic/fun-denoise',
      source: undefined,
      download: 'https://www.modelscope.cn/skills/iic/fun-denoise/archive/zip/master',
    });
  });
  it('handles relative archive URLs, local search and integrity fields', () => {
    const src = { name: 'team', id: 'custom-team', url: 'https://example.org/skills/index.json' };
    const page = parseCatalog(
      {
        skills: [
          {
            name: 'Test',
            type: 'archive',
            digest: 'sha256:123',
            url: './files/test.tar.gz',
            source_url: 'javascript:alert(1)',
          },
          { name: 'other' },
        ],
      },
      'skills',
      src,
      'TeSt',
      1,
      false,
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0].download).toBe('https://example.org/skills/files/test.tar.gz');
    expect(page.items[0].digest).toBe('sha256:123');
    expect(page.items[0].source).toBeUndefined();
    expect(validDirectory('https://name:secret@example.org')).toBeUndefined();
    expect(validDirectory('http://127.0.0.1')).toBeUndefined();
    expect(validDirectory('https://127.0.0.1')).toBeUndefined();
    expect(validDirectory('https://internal.local')).toBeUndefined();
  });
  it('passes the official registry cursor and builds a disabled-review compatible draft', async () => {
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      servers: [
        {
          server: {
            name: 'org.example/demo',
            remotes: [
              {
                type: 'streamable-http',
                url: 'https://example.org/mcp',
                headers: [{ name: 'Authorization', value: 'ignored' }],
              },
            ],
          },
        },
      ],
      metadata: { nextCursor: 'next!' },
    });
    try {
      const page = await fetchCatalog(
        'mcp',
        defaults.mcp[0],
        'hello',
        2,
        'cursor/1',
        true,
        new AbortController().signal,
      );
      const request = JSON.parse(String(spy.mock.calls[0][1]?.body));
      expect(new URL(request.url).searchParams.get('cursor')).toBe('cursor/1');
      expect(page.cursor).toBe('next!');
      expect(parseSmartPasteMcpConfig(page.items[0].config ?? '')).toMatchObject({
        url: 'https://example.org/mcp',
        transport: 'http',
        headers: {},
      });
    } finally {
      spy.mockRestore();
    }
  });
  it('accepts only supported package launchers, not arbitrary scripts', async () => {
    const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
      data: {
        source_url: 'https://github.com/group/mcp-server-fetch',
        server_config: [
          {
            mcpServers: {
              unsafe: { command: 'sh', args: ['bad'] },
              fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
            },
          },
        ],
      },
    });
    try {
      const page = parseCatalog(
        { data: { mcp_server_list: [{ id: '@group/fetch', name: 'Fetch' }], total_count: 250 } },
        'mcp',
        defaults.mcp[1],
        '',
        5,
        false,
      );
      expect(page.more).toBe(false);
      expect(page.limited).toBe(true);
      expect(page.items[0].marketUrl).toBe('https://www.modelscope.cn/mcp/servers/@group/fetch');
      expect(page.items[0].source).toBeUndefined();
      const item = await getDetail(page.items[0], new AbortController().signal);
      expect(item.marketUrl).toBe('https://www.modelscope.cn/mcp/servers/@group/fetch');
      expect(item.source).toBe('https://github.com/group/mcp-server-fetch');
      expect(parseSmartPasteMcpConfig(item.config ?? '')).toMatchObject({
        name: 'fetch',
        command: 'uvx',
        args: ['mcp-server-fetch'],
      });
    } finally {
      spy.mockRestore();
    }
  });
});

it.each(['custom/catalog', 'v0.1/servers/'])('supports cursor and search at %s', async (path) => {
  const src = { id: 'custom-x', name: 'Team', url: `https://example.org/${path}?tag=dev` };
  const signal = new AbortController().signal;
  const spy = vi.spyOn(api, 'apiRequest').mockImplementation(async (_route, init) => {
    const params = new URL(JSON.parse(String(init?.body)).url).searchParams;
    return { servers: [], metadata: { nextCursor: params.has('cursor') ? 'b' : 'a/b' } };
  });

  try {
    const first = await fetchCatalog('mcp', src, '', 1, '', true, signal);
    const next = await fetchCatalog('mcp', src, 'demo', 2, first.cursor, true, signal);
    const url = new URL(JSON.parse(String(spy.mock.calls.at(-1)?.[1]?.body)).url);
    expect(url.searchParams.get('version')).toBe('latest');
    expect(url.searchParams.get('cursor')).toBe('a/b');
    expect(url.searchParams.get('search')).toBe('demo');
    expect(url.searchParams.get('tag')).toBe('dev');
    await expect(fetchCatalog('mcp', src, 'demo', 3, next.cursor, true, signal)).rejects.toThrow(
      'Repeated catalog cursor',
    );
  } finally {
    spy.mockRestore();
  }
});
it('keeps static MCP catalogs intact and searches locally', async () => {
  const src = {
    id: 'custom-static',
    name: 'Team',
    url: 'https://example.org/team.json?filter=stable',
  };
  const spy = vi
    .spyOn(api, 'apiRequest')
    .mockResolvedValue({ servers: [{ name: 'alpha' }, { name: 'beta' }] });
  try {
    const page = await fetchCatalog('mcp', src, 'alpha', 1, '', true, new AbortController().signal);
    expect(page.items.map((item) => item.name)).toEqual(['alpha']);
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body)).url).toBe(src.url);
  } finally {
    spy.mockRestore();
  }
});
it('keeps required configuration names, not values or unsupported launch directives', () => {
  const pkg = {
    registryType: 'npm',
    identifier: 'example',
    version: '1.0.0',
    transport: { type: 'stdio' },
    environmentVariables: [{ name: 'TOKEN', isRequired: true, value: 'not-copied' }],
  };
  const parse = (record: object) =>
    parseCatalog(
      { servers: [{ server: { name: 'demo', ...record } }] },
      'mcp',
      defaults.mcp[0],
      '',
      1,
      true,
    ).items[0];
  const item = parse({ packages: [pkg] });
  expect(item.required).toEqual(['TOKEN']);
  expect(item.config).not.toContain('not-copied');
  expect(parseSmartPasteMcpConfig(item.config ?? '')).toMatchObject({
    command: 'npx',
    args: ['example@1.0.0'],
  });
  const remote = parse({
    remotes: [
      {
        type: 'sse',
        url: 'https://example.org/events',
        headers: [{ name: 'X-Key', isRequired: true, value: 'not-copied' }],
      },
    ],
  });
  expect(remote.required).toEqual(['X-Key']);
  expect(remote.config).not.toContain('not-copied');
  for (const unsupported of [
    { transport: { type: 'streamable-http' } },
    { runtimeArguments: [{ type: 'named', isRequired: true }] },
    { packageArguments: [{ type: 'positional', value: 'required-path' }] },
    { runtimeHint: 'other' },
  ]) {
    expect(parse({ packages: [{ ...pkg, ...unsupported }] }).config).toBeUndefined();
  }
});
it('requires ModelScope configuration values to be supplied locally', async () => {
  const spy = vi.spyOn(api, 'apiRequest').mockResolvedValue({
    data: {
      server_config: [
        {
          mcpServers: {
            demo: { command: 'uvx', args: ['demo'], env: { DEMO_KEY: 'not-copied' } },
          },
        },
      ],
    },
  });
  try {
    const item = await getDetail(
      { name: 'demo', description: '', author: '', detail: 'https://example.org/details' },
      new AbortController().signal,
    );
    expect(item.required).toEqual(['DEMO_KEY']);
    expect(item.config).not.toContain('not-copied');
  } finally {
    spy.mockRestore();
  }
});

it('discovers a custom registry during search and keeps its final page without metadata', async () => {
  const src = { id: 'custom-start', name: 'Team', url: 'https://example.org/directory' };
  const signal = new AbortController().signal;
  const spy = vi
    .spyOn(api, 'apiRequest')
    .mockResolvedValueOnce({ servers: [{ name: 'unfiltered' }], metadata: { nextCursor: 'all' } })
    .mockResolvedValueOnce({ servers: [{ name: 'match' }], metadata: { nextCursor: 'after' } })
    .mockResolvedValueOnce({ servers: [{ name: 'last' }] });
  try {
    const first = await fetchCatalog('mcp', src, 'match', 1, '', true, signal);
    expect(first.items[0].name).toBe('match');
    expect(
      new URL(JSON.parse(String(spy.mock.calls[1][1]?.body)).url).searchParams.get('search'),
    ).toBe('match');
    const last = await fetchCatalog('mcp', src, 'match', 2, first.cursor, true, signal);
    expect(last.items[0].name).toBe('last');
    expect(last.more).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it('uses ModelScope dolphin L1 endpoint and CocoLoop tab param for server-side category filtering', async () => {
  const signal = new AbortController().signal;
  const spy = vi
    .spyOn(api, 'apiRequest')
    .mockResolvedValueOnce({
      Data: {
        TotalCount: 40,
        SkillList: [
          {
            Path: '@anthropics',
            Name: 'frontend-design',
            DisplayName: 'frontend-design',
            Description: 'Build crisp UI',
            SourceDeveloper: 'anthropics',
            SourceURL: 'https://github.com/anthropics/skills',
            SourceAvatar: 'https://resources.modelscope.cn/cover.png',
            DownloadCount: 17665,
            Likes: 29,
            L1: { CatalogID: 'frontend-development' },
          },
        ],
      },
    })
    .mockResolvedValueOnce({
      data: {
        total: 4934,
        items: [
          {
            id: 42,
            name: 'api-contract-diff',
            brief: 'Diff API schemas',
            author: 'team',
            category: '开发',
            downloads: 7100,
            download_url: 'https://api.cocoloop.cn/dl/42.zip',
          },
        ],
      },
    });
  try {
    const msPage = await fetchCatalog(
      'skills',
      defaults.skills[0],
      'ui',
      1,
      '',
      false,
      signal,
      24,
      'frontend-development',
    );
    const msBody = JSON.parse(String(spy.mock.calls[0][1]?.body));
    expect(msBody.url).toBe('https://www.modelscope.cn/api/v1/dolphin/skills');
    expect(msBody.category).toBe('frontend-development');
    expect(msBody.search).toBe('ui');
    expect(msPage.more).toBe(true);
    expect(msPage.items[0]).toMatchObject({
      name: 'frontend-design',
      category: 'frontend-development',
      marketUrl: 'https://www.modelscope.cn/skills/@anthropics/frontend-design',
      download: 'https://www.modelscope.cn/skills/@anthropics/frontend-design/archive/zip/master',
      stats: { downloads: 17665, stars: 29 },
    });

    const clSrc = defaults.skills.find((s) => s.id === 'cocoloop');
    expect(clSrc).toBeDefined();
    const clPage = await fetchCatalog(
      'skills',
      clSrc as (typeof defaults.skills)[number],
      '',
      1,
      '',
      false,
      signal,
      24,
      'development',
    );
    const clBody = JSON.parse(String(spy.mock.calls[1][1]?.body));
    expect(new URL(clBody.url).searchParams.get('tab')).toBe('development');
    expect(clPage.more).toBe(true);
    expect(clPage.items[0]).toMatchObject({
      name: 'api-contract-diff',
      category: '开发',
      stats: { downloads: 7100 },
    });
  } finally {
    spy.mockRestore();
  }
});

it('falls back past zero and fractional (0, 1) metrics when parsing market stats across sources', () => {
  expect(firstPosInt(0, '0', -3, 0.7, '0.99', Number.NaN, 120.8)).toBe(120);
  expect(firstPosInt(0, 0.5, null, undefined)).toBeUndefined();

  const cocoloopSrc = defaults.skills.find((s) => s.id === 'cocoloop');
  const clawhubSrc = defaults.skills.find((s) => s.id === 'clawhub');
  const tencentSrc = defaults.skills.find((s) => s.id === 'tencent');
  const skill0Src = defaults.skills.find((s) => s.id === 'skill0');
  const msSkillSrc = defaults.skills[0];
  const msMcpSrc = defaults.mcp.find((s) => s.id === 'ms');
  if (!cocoloopSrc || !clawhubSrc || !tencentSrc || !skill0Src || !msMcpSrc) {
    throw new Error('Expected built-in market sources');
  }

  const cocoloop = parseCatalog(
    {
      data: {
        total: 1,
        items: [
          {
            id: 1,
            name: 'cl-zero-fallback',
            downloads: 0.4,
            github_stars: 0,
            favorites: 120,
            views: 0,
            view_count: 88,
          },
        ],
      },
    },
    'skills',
    cocoloopSrc,
    '',
    1,
    true,
  );
  expect(cocoloop.items[0]?.stats).toEqual({ stars: 120, views: 88 });

  const clawhub = parseCatalog(
    {
      results: [
        {
          slug: 'claw-zero',
          displayName: 'Claw Zero',
          downloads: 0,
          installs: 500,
          stars: 0,
          github_stars: 0.8,
          metaContent: { stars: 42 },
        },
      ],
    },
    'skills',
    clawhubSrc,
    '',
    1,
    true,
  );
  expect(clawhub.items[0]?.stats).toEqual({ downloads: 500, stars: 42 });

  const tencent = parseCatalog(
    {
      data: {
        total: 1,
        skills: [{ slug: 'hub-zero', name: 'Hub Zero', downloads: 0, installs: 310, stars: 0.9 }],
      },
    },
    'skills',
    tencentSrc,
    '',
    1,
    true,
  );
  expect(tencent.items[0]?.stats).toEqual({ downloads: 310 });

  const skill0 = parseCatalog(
    {
      data: {
        skills: [{ id: 's0', title: 'Skill0 Zero', downloads: 0, installs: 75, stars: 0 }],
        pagination: { hasNext: false },
      },
    },
    'skills',
    skill0Src,
    '',
    1,
    true,
  );
  expect(skill0.items[0]?.stats).toEqual({ downloads: 75 });

  const msSkills = parseCatalog(
    {
      data: {
        total: 1,
        skills: [{ id: 'org/ms-zero', display_name: 'MS Zero', likes: 0, stars: 19, downloads: 0 }],
      },
    },
    'skills',
    msSkillSrc,
    '',
    1,
    true,
  );
  expect(msSkills.items[0]?.stats).toEqual({ stars: 19 });

  const msMcp = parseCatalog(
    {
      data: {
        total_count: 1,
        mcp_server_list: [
          { id: 'org/mcp-zero', name: 'MCP Zero', github_stars: 0, stars: 64, view_count: 0.5 },
        ],
      },
    },
    'mcp',
    msMcpSrc,
    '',
    1,
    true,
  );
  expect(msMcp.items[0]?.stats).toEqual({ stars: 64 });
});
