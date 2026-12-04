import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ZEVAN_GLYPH_PATHS, ZevanGlyph } from '@/components/zevan-glyph';

describe('ZevanGlyph', () => {
  it('renders D1 prism split geometry in monochrome mode by default', () => {
    const markup = renderToStaticMarkup(createElement(ZevanGlyph));
    expect(markup).toContain('viewBox="0 0 64 64"');
    expect(markup).toContain(`d="${ZEVAN_GLYPH_PATHS.stem}"`);
    expect(markup).toContain(`d="${ZEVAN_GLYPH_PATHS.upperWing}"`);
    expect(markup).toContain(`d="${ZEVAN_GLYPH_PATHS.lowerCorner}"`);
    expect(markup.match(/fill="currentColor"/g)).toHaveLength(3);
    expect(markup).not.toContain('10.5 49.5');
  });

  it('renders gloss fills with cool silver lower corner', () => {
    const markup = renderToStaticMarkup(createElement(ZevanGlyph, { variant: 'gloss', size: 28 }));
    expect(markup).toContain('width="28"');
    expect(markup).toContain('height="28"');
    expect(markup.match(/fill="#ffffff"/g)).toHaveLength(2);
    expect(markup.match(/fill="#d4d6dc"/g)).toHaveLength(1);
  });

  it('renders adaptive theme fills for light gloss and dark monochrome badges', () => {
    const markup = renderToStaticMarkup(
      createElement(ZevanGlyph, { variant: 'adaptive', className: 'size-full' }),
    );
    expect(markup).toContain('class="size-full"');
    expect(markup.match(/dark:fill-\[#111214\]/g)).toHaveLength(3);
    expect(markup.match(/fill-\[#ffffff\]/g)).toHaveLength(2);
    expect(markup.match(/fill-\[#d4d6dc\]/g)).toHaveLength(1);
  });
});
