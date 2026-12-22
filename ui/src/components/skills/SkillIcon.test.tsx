import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { CatalogLogo } from './CatalogLogo';
import { extractGitHubOwner, SkillIcon } from './SkillIcon';

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

describe('SkillIcon & extractGitHubOwner', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    vi.restoreAllMocks();
    teardown = null;
  });

  function mount(sourceUrl?: string | null) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    const render = async (nextUrl?: string | null, nextLogoId?: string | null) => {
      await act(async () => {
        root.render(<SkillIcon sourceUrl={nextUrl} logoId={nextLogoId} />);
      });
    };
    const renderCard = (logoId?: string) =>
      act(async () => {
        root.render(<SkillIcon variant="card" active logoId={logoId} />);
      });
    const renderBare = (logoId?: string) =>
      act(async () => {
        root.render(<SkillIcon variant="bare" active logoId={logoId} />);
      });
    const renderCatalog = (mcp = false) =>
      act(async () => {
        root.render(<CatalogLogo mcp={mcp} />);
      });
    return {
      host,
      renderCard,
      renderBare,
      renderCatalog,
      render: (u: string | null | undefined = sourceUrl, logoId?: string | null) =>
        render(u, logoId),
    };
  }

  it('renders clean card tile without inline dot, keeps bare row dot, and falls back locally on stored logo error', async () => {
    const { host, renderCard, renderBare } = mount();
    const id = 'a'.repeat(64);
    const png = 'data:image/png;base64,abcd';
    const get = vi
      .spyOn(api, 'apiRequest')
      .mockResolvedValueOnce(png)
      .mockRejectedValueOnce(new Error('missing'));
    const image = () => host.findFirst((el) => el.tagName === 'IMG');
    const glyph = () => host.findFirst((el) => el.tagName === 'svg');
    await renderBare();
    expect(byAttr(host, 'data-skill-status', 'active')).not.toBeNull();
    await renderCard();
    expect(glyph()).not.toBeNull();
    expect(byAttr(host, 'data-skill-status-dot')).toBeNull();
    await renderCard('..');
    expect(get).not.toHaveBeenCalled();
    await renderCard(id);
    expect(get.mock.calls[0][0]).toBe(`/skills/logos/${id}`);
    expect(image()?.getAttribute('src')).toBe(png);
    const img = image();
    const propsKey = Object.keys(img ?? {}).find((k) => k.startsWith('__reactProps$'));
    if (!propsKey) throw new Error('missing image');
    await act(async () => {
      (img as unknown as Record<string, { onError: () => void }>)[propsKey].onError();
    });
    expect(image()).toBeNull();
    expect(glyph()).not.toBeNull();
    await renderCard('b'.repeat(64));
    expect(image()).toBeNull();
    expect(glyph()).not.toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('extracts GitHub owner across HTTPS, SCP SSH, ssh://, git+https, and subpath URLs', () => {
    expect(extractGitHubOwner('https://github.com/anthropics/skills')).toBe('anthropics');
    expect(extractGitHubOwner('https://github.com/vercel-labs/agent-skills.git')).toBe(
      'vercel-labs',
    );
    expect(extractGitHubOwner('https://github.com/yetone/magpie/tree/main/skills/foo')).toBe(
      'yetone',
    );
    expect(extractGitHubOwner('http://www.github.com/lumeyore/zevan')).toBe('lumeyore');
    expect(extractGitHubOwner('git+https://github.com/org-1/repo.git')).toBe('org-1');
    expect(extractGitHubOwner('ssh://git@github.com/org-2/repo.git')).toBe('org-2');
    expect(extractGitHubOwner('git@github.com:anthropics/skills.git')).toBe('anthropics');
    expect(extractGitHubOwner('github.com/a/b')).toBe('a');

    expect(extractGitHubOwner('https://github.com/anthropics')).toBeNull();
    expect(extractGitHubOwner('https://gitlab.com/group/repo')).toBeNull();
    expect(extractGitHubOwner('/mock/local/skill')).toBeNull();
    expect(extractGitHubOwner('D:\\mock\\skills\\demo')).toBeNull();
    expect(extractGitHubOwner('shared')).toBeNull();
    expect(extractGitHubOwner(null)).toBeNull();
  });

  it('renders 26px rounded-[6px] GitHub avatar and falls back to FileText tile on img error or local skills', async () => {
    const { host, render } = mount('git@github.com:yetone/magpie.git');
    await render();

    const wrapper = byAttr(host, 'data-skill-icon');
    expect(wrapper?.getAttribute('data-skill-icon')).toBe('github');
    expect(wrapper?.getAttribute('data-skill-icon-owner')).toBe('yetone');
    expect(wrapper?.className).toContain('size-[26px]');
    expect(wrapper?.className).toContain('rounded-[6px]');

    const img = host.findFirst((el) => el.tagName === 'IMG');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('https://github.com/yetone.png?size=96');
    expect(img?.getAttribute('referrerPolicy') ?? img?.getAttribute('referrerpolicy')).toBe(
      'no-referrer',
    );
    expect(img?.className).toContain('object-cover');

    // Simulate offline / 404 image load failure -> falls back to FileText tile
    const propsKey = Object.keys(img ?? {}).find((k) => k.startsWith('__reactProps$'));
    const reactProps = propsKey
      ? (img as unknown as Record<string, { onError?: () => void }>)[propsKey]
      : null;
    await act(async () => {
      reactProps?.onError?.();
    });

    expect(byAttr(host, 'data-skill-icon')?.getAttribute('data-skill-icon')).toBe('fallback');
    expect(host.findFirst((el) => el.tagName === 'IMG')).toBeNull();
    expect(byAttr(host, 'data-default-skill-glyph', 'true')).not.toBeNull();

    // Switching to another GitHub owner resets error state and attempts new avatar
    await render('https://github.com/anthropics/skills');
    expect(byAttr(host, 'data-skill-icon')?.getAttribute('data-skill-icon')).toBe('github');
    expect(host.findFirst((el) => el.tagName === 'IMG')?.getAttribute('src')).toBe(
      'https://github.com/anthropics.png?size=96',
    );

    // Local / non-GitHub skill renders I2 geometric sparkle fallback directly
    await render('/local/skills/custom');
    expect(byAttr(host, 'data-skill-icon')?.getAttribute('data-skill-icon')).toBe('fallback');
    expect(host.findFirst((el) => el.tagName === 'IMG')).toBeNull();
    expect(byAttr(host, 'data-default-skill-glyph', 'true')).not.toBeNull();
  });

  it('prioritizes stored logoId over GitHub avatar in default variant and uses I2 glyph in CatalogLogo', async () => {
    const { host, render, renderCatalog } = mount();
    const id = 'c'.repeat(64);
    const png = 'data:image/png;base64,wxyz';
    const get = vi.spyOn(api, 'apiRequest').mockResolvedValueOnce(png);

    await render('https://github.com/yetone/magpie', id);
    expect(get).toHaveBeenCalledWith(
      `/skills/logos/${id}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(byAttr(host, 'data-skill-icon')?.getAttribute('data-skill-icon')).toBe('logo');
    const img = host.findFirst((el) => el.tagName === 'IMG');
    expect(img?.getAttribute('src')).toBe(png);

    // Falling back on stored logo image error reveals GitHub avatar
    const propsKey = Object.keys(img ?? {}).find((k) => k.startsWith('__reactProps$'));
    if (!propsKey) throw new Error('missing logo img');
    await act(async () => {
      (img as unknown as Record<string, { onError?: () => void }>)[propsKey].onError?.();
    });
    expect(byAttr(host, 'data-skill-icon')?.getAttribute('data-skill-icon')).toBe('github');

    // CatalogLogo non-MCP fallback uses I2 DefaultSkillGlyph while MCP keeps UpstreamIconGlyph
    await renderCatalog(false);
    expect(byAttr(host, 'data-default-skill-glyph', 'true')).not.toBeNull();
    await renderCatalog(true);
    expect(byAttr(host, 'data-default-skill-glyph', 'true')).toBeNull();
  });
});
