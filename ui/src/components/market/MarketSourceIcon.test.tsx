import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { installMiniDom } from '@/test-utils/mini-dom';
import {
  type MarketSourceBrand,
  MarketSourceIcon,
  resolveMarketSourceBrand,
} from './MarketSourceIcon';

describe('MarketSourceIcon', () => {
  it.each<[string | undefined, string | undefined, string | undefined, MarketSourceBrand]>([
    ['ms', undefined, undefined, 'ms'],
    ['custom-1', 'https://www.modelscope.cn/openapi/v1/skills', undefined, 'ms'],
    ['tencent', undefined, undefined, 'tencent'],
    ['custom-2', 'https://api.skillhub.cn/api/skills', undefined, 'tencent'],
    ['custom-3', undefined, 'https://skillhub.tencent.com', 'tencent'],
    ['cf', undefined, undefined, 'cf'],
    ['custom-4', 'https://developers.cloudflare.com/.well-known/index.json', undefined, 'cf'],
    ['vercel', undefined, undefined, 'vercel'],
    ['custom-5', 'https://vercel.com/.well-known/agent-skills/index.json', undefined, 'vercel'],
    ['registry', undefined, undefined, 'registry'],
    ['custom-6', 'https://registry.modelcontextprotocol.io/v0.1/servers', undefined, 'registry'],
    ['clawhub', undefined, undefined, 'clawhub'],
    ['custom-7', 'https://cn.clawhub-mirror.com/api/v1/search', undefined, 'clawhub'],
    ['custom-8', undefined, 'https://clawhub.ai', 'clawhub'],
    ['cocoloop', undefined, undefined, 'cocoloop'],
    ['custom-9', 'https://api.cocoloop.cn/api/v1/store/skills', undefined, 'cocoloop'],
    ['skill0', undefined, undefined, 'skill0'],
    ['custom-10', 'https://skill0.io/api/skills', undefined, 'skill0'],
    ['custom-11', 'https://example.org/index.json', undefined, 'custom'],
    ['custom-12', 'https://evil-modelscope.cn.attacker.org/skills', undefined, 'custom'],
  ])('resolves brand for id=%s url=%s homepage=%s -> %s', (id, url, homepage, expected) => {
    expect(resolveMarketSourceBrand(id, url, homepage)).toBe(expected);
  });

  it('renders brand SVGs for built-ins and Phosphor Globe for custom sources', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const cases: Array<{
      props: Parameters<typeof MarketSourceIcon>[0];
      brand: MarketSourceBrand;
    }> = [
      { props: { sourceId: 'ms' }, brand: 'ms' },
      { props: { sourceId: 'tencent' }, brand: 'tencent' },
      { props: { sourceId: 'cf' }, brand: 'cf' },
      { props: { sourceId: 'vercel' }, brand: 'vercel' },
      { props: { sourceId: 'registry' }, brand: 'registry' },
      { props: { sourceId: 'clawhub' }, brand: 'clawhub' },
      { props: { sourceId: 'cocoloop' }, brand: 'cocoloop' },
      { props: { sourceId: 'skill0' }, brand: 'skill0' },
      {
        props: { sourceId: 'custom-team', url: 'https://team.example.org/catalog.json' },
        brand: 'custom',
      },
    ];

    try {
      await act(async () => {
        root.render(
          <div>
            {cases.map((c) => (
              <MarketSourceIcon key={c.brand} {...c.props} className="size-3.5" />
            ))}
          </div>,
        );
      });

      for (const c of cases) {
        const el = host.findFirst((node) => node.getAttribute('data-market-brand') === c.brand);
        expect(el, `expected brand ${c.brand}`).not.toBeNull();
        expect(el?.tagName.toLowerCase()).toBe('svg');
      }
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });
});
