import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ClientAvatar,
  ClientIcon,
  type ClientIconId,
  PRESET_CLIENT_OPTIONS,
} from '@/components/client-icon';

describe('ClientIcon', () => {
  it('renders all 19 preset client icons without missing branches', () => {
    expect(PRESET_CLIENT_OPTIONS).toHaveLength(19);
    const uniqueIds = new Set<ClientIconId>(PRESET_CLIENT_OPTIONS.map((item) => item.id));
    expect(uniqueIds.size).toBe(19);

    for (const preset of PRESET_CLIENT_OPTIONS) {
      const markup = renderToStaticMarkup(createElement(ClientIcon, { id: preset.id }));
      expect(markup).toContain('aria-hidden="true"');
      if (preset.id === 'zcode') {
        expect(markup).toContain('<img ');
      } else {
        expect(markup).toContain('<svg ');
      }
    }
  });

  it('renders official TRAE monochrome svg path', () => {
    const markup = renderToStaticMarkup(createElement(ClientIcon, { id: 'trae' }));
    expect(markup).toContain('viewBox="0 0 24 24"');
    expect(markup).toContain('fill="currentColor"');
    expect(markup).toContain('fill-rule="evenodd"');
    expect(markup).toContain(
      'd="M24 20.541H3.428v-3.426H0V3.4h24V20.54zM3.428 17.115h17.144V6.827H3.428v10.288zm8.573-5.196l-2.425 2.424-2.424-2.424 2.424-2.424 2.425 2.424zm6.857-.001l-2.424 2.423-2.425-2.423 2.425-2.425 2.424 2.425z"',
    );
    expect(markup).not.toContain('#32F08C');
    expect(markup).not.toContain('<rect');
  });

  it('renders official CodeBuddy color svg with unique radialGradient ids per instance', () => {
    const markup = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(ClientIcon, { id: 'codebuddy' }),
        createElement(ClientIcon, { id: 'codebuddy' }),
      ),
    );
    expect(markup).toContain('viewBox="0 0 24 24"');
    expect(markup).toContain('gradientTransform="matrix(-9.00009 -16 16 -9.00009 21 24.5)"');
    expect(markup).toContain('stop-color="#2EA99D"');
    expect(markup).toContain('stop-color="#6C4DFF"');
    expect(markup).not.toContain('#006EFF');

    const gradIds = [...markup.matchAll(/<radialGradient[^>]*id="(zevan-codebuddy-[^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(gradIds).toHaveLength(2);
    expect(new Set(gradIds).size).toBe(2);
    for (const id of gradIds) {
      expect(markup).toContain(`fill="url(#${id})"`);
    }
  });

  it('renders official Kiro color svg with all three paths', () => {
    const markup = renderToStaticMarkup(createElement(ClientIcon, { id: 'kiro-cli' }));
    expect(markup).toContain('viewBox="0 0 24 24"');
    expect(markup).toContain('fill="#9046FF"');
    expect(markup).toContain(
      'd="M7.97 16.376c-1.644 3.642 1.86 4.556 4.443 2.424.76 2.39 3.608.607 4.631-1.247 2.251-4.084 1.342-8.249 1.108-9.108-1.6-5.859-9.6-5.869-10.976.03-.323 1.033-.328 2.206-.507 3.423-.09.617-.16 1.009-.393 1.655-.139.373-.323.7-.62 1.257-.458.865-.264 2.53 2.101 1.665l.224-.1h-.01l-.001.001z"',
    );
    expect(markup).toContain(
      'd="M12.722 10.985c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.218-.97a.61.61 0 01.537-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005zm2.703 0c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.219-.97a.61.61 0 01.536-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005z"',
    );
    expect(markup).not.toContain('#8C4FFF');
    expect(markup).not.toContain('<circle');
  });

  it('renders official ZCode png asset via static img element', () => {
    const markup = renderToStaticMarkup(createElement(ClientIcon, { id: 'zcode' }));
    expect(markup).toContain('<img ');
    expect(markup).toContain('alt=""');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('draggable="false"');
    expect(markup).toContain('rounded-[3px]');
    expect(markup).toContain('object-contain');
    expect(markup).toContain('ring-1');
    expect(markup).toContain('ring-inset');
    expect(markup).toContain('ring-black/8');
    expect(markup).toContain('dark:ring-white/10');
    expect(markup).toMatch(/src="[^"]+"/);
    expect(markup).not.toContain('<svg');
  });

  it('preserves full gradient stops for Antigravity and WorkBuddy icons', () => {
    const agMarkup = renderToStaticMarkup(createElement(ClientIcon, { id: 'antigravity' }));
    expect(agMarkup).toContain('viewBox="13 14.35 85.3 85.3"');
    expect(agMarkup.match(/<stop /g)).toHaveLength(150);

    const wbMarkup = renderToStaticMarkup(createElement(ClientIcon, { id: 'workbuddy' }));
    expect(wbMarkup).toContain('viewBox="0 0 64.0003 64"');
    expect(wbMarkup.match(/stop-color="#FFE255"/g)).toHaveLength(15);
  });

  it('renders ClientAvatar with resolved icon id or monogram fallback', () => {
    const zcodeAvatar = renderToStaticMarkup(
      createElement(ClientAvatar, { name: 'ZCode', clientKind: 'zcode' }),
    );
    expect(zcodeAvatar).toContain('data-client-icon="zcode"');
    expect(zcodeAvatar).toContain('<img ');

    const customAvatar = renderToStaticMarkup(
      createElement(ClientAvatar, { name: 'Custom Client' }),
    );
    expect(customAvatar).toContain('data-client-monogram="true"');
  });
});
