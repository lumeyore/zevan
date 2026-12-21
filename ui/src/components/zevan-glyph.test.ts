import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  TOPOLOGY_AMBIENT_SPARKS,
  TOPOLOGY_TIP_SPARKS,
  TopologyHubNode,
} from '@/components/topology-hub-node';
import { ZEVAN_GLYPH_PATHS, ZevanGlyph } from '@/components/zevan-glyph';

describe('ZevanGlyph', () => {
  it('renders H1 refracted lightning geometry in frameless monochrome mode by default', () => {
    const markup = renderToStaticMarkup(createElement(ZevanGlyph));
    expect(markup).toContain('viewBox="0 0 64 64"');
    expect(markup).toContain(`d="${ZEVAN_GLYPH_PATHS.top}"`);
    expect(markup).toContain(`d="${ZEVAN_GLYPH_PATHS.midLeft}"`);
    expect(markup).toContain('rotate(180 32 32)');
    expect(markup).toContain('scale(0.94)');
    expect(markup.match(/fill="currentColor"/g)).toHaveLength(4);
    expect(markup).not.toContain('<rect');
  });

  it('renders light plate with white background, slate mid bar, and Puerto Rico teal wings', () => {
    const markup = renderToStaticMarkup(createElement(ZevanGlyph, { variant: 'light', size: 28 }));
    expect(markup).toContain('width="28"');
    expect(markup).toContain('height="28"');
    expect(markup).toContain('rx="16"');
    expect(markup).toContain('fill="#FFFFFF"');
    expect(markup).toContain('stroke="#cfd8e3"');
    expect(markup).toContain('scale(0.8)');
    expect(markup.match(/fill="#19C5B1"/g)).toHaveLength(2);
    expect(markup.match(/fill="#354057"/g)).toHaveLength(2);
  });

  it('renders dark plate with slate background, white mid bar, and Puerto Rico teal wings', () => {
    const markup = renderToStaticMarkup(createElement(ZevanGlyph, { variant: 'dark', size: 40 }));
    expect(markup).toContain('rx="14.5"');
    expect(markup).toContain('fill="#354057"');
    expect(markup).toContain('stroke="rgba(255,255,255,0.16)"');
    expect(markup.match(/fill="#19C5B1"/g)).toHaveLength(2);
    expect(markup.match(/fill="#FFFFFF"/g)).toHaveLength(2);
  });

  it('renders adaptive light/dark plate and mid-bar Tailwind classes', () => {
    const markup = renderToStaticMarkup(
      createElement(ZevanGlyph, { variant: 'adaptive', size: 24, className: 'size-6' }),
    );
    expect(markup).toContain('class="size-6"');
    expect(markup).toContain('stroke-width="2.2"');
    expect(markup).toContain('fill-[#FFFFFF] dark:fill-[#354057]');
    expect(markup).toContain('stroke-[#cfd8e3] dark:stroke-white/[0.16]');
    expect(markup.match(/fill-\[#354057\] dark:fill-\[#FFFFFF\]/g)).toHaveLength(2);
    expect(markup.match(/fill="#19C5B1"/g)).toHaveLength(2);
  });

  it('uses a fluid 4.8s 4-piece relay charge cycle with 0.17s stagger and reduced-motion override', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain(
      'animation: zv-bolt-relay 4.8s cubic-bezier(0.22, 1, 0.36, 1) infinite 0s;',
    );
    expect(css).toContain(
      'animation: zv-bolt-relay 4.8s cubic-bezier(0.22, 1, 0.36, 1) infinite 0.17s;',
    );
    expect(css).toContain(
      'animation: zv-bolt-relay 4.8s cubic-bezier(0.22, 1, 0.36, 1) infinite 0.34s;',
    );
    expect(css).toContain(
      'animation: zv-bolt-relay 4.8s cubic-bezier(0.22, 1, 0.36, 1) infinite 0.51s;',
    );
    expect(css).toContain('7.5% {');
    expect(css).toContain('22%,');
  });

  it('keeps static/sidebar ZevanGlyph spark-free and renders restrained light/dark tip sparks in TopologyHubNode', () => {
    const sidebarMarkup = renderToStaticMarkup(
      createElement(ZevanGlyph, { variant: 'adaptive', size: 32 }),
    );
    const staticHubMarkup = renderToStaticMarkup(
      createElement(ZevanGlyph, { variant: 'light', framed: false, size: 38 }),
    );
    const relayGlyphMarkup = renderToStaticMarkup(
      createElement(ZevanGlyph, { variant: 'light', framed: false, relayCharge: true, size: 38 }),
    );
    for (const markup of [sidebarMarkup, staticHubMarkup, relayGlyphMarkup]) {
      expect(markup).not.toContain('data-zevan-tip-sparks');
      expect(markup).not.toContain('data-zevan-spark=');
    }

    const dummyRef = { current: null };
    const lightHub = renderToStaticMarkup(
      createElement(TopologyHubNode, { isDark: false, tagRef: dummyRef, circleRef: dummyRef }),
    );
    expect(lightHub).toContain('overflow-hidden');
    expect(lightHub).toContain('data-zevan-tip-sparks="true"');
    expect(lightHub.match(/data-zevan-spark="/g)).toHaveLength(12);
    expect(lightHub.match(/data-zevan-spark-ambient="true"/g)).toHaveLength(2);
    expect(lightHub.match(/data-spark-shape="diamond"/g)).toHaveLength(4);
    expect(lightHub.match(/data-spark-shape="dot"/g)).toHaveLength(8);
    expect(lightHub.match(/data-spark-tone="primary"/g)).toHaveLength(9);
    expect(lightHub.match(/data-spark-tone="secondary"/g)).toHaveLength(3);
    // Light mode: 2 base teal wings + 2 ambient teal dots + 9 primary teal sparks; 2 slate bars + 3 secondary slate sparks
    expect(lightHub.match(/fill="#19C5B1"/g)).toHaveLength(15);
    expect(lightHub.match(/fill="#354057"/g)).toHaveLength(5);

    const darkHub = renderToStaticMarkup(
      createElement(TopologyHubNode, { isDark: true, tagRef: dummyRef, circleRef: dummyRef }),
    );
    expect(darkHub).toContain('data-zevan-tip-sparks="true"');
    expect(darkHub.match(/fill="#2DE0CA"/g)).toHaveLength(11);
    expect(darkHub.match(/fill="#E2E8F0"/g)).toHaveLength(3);

    // Every spark origin + travel endpoint must remain inside the 50px inner hub disc (r <= 42.1u, safe margin <= 37u)
    for (const [, , , , ox, oy, dx, dy] of TOPOLOGY_TIP_SPARKS) {
      expect(Math.hypot(ox - 32, oy - 32)).toBeGreaterThan(24);
      expect(Math.hypot(ox + dx - 32, oy + dy - 32)).toBeLessThanOrEqual(37);
    }
    for (const [cx, cy] of TOPOLOGY_AMBIENT_SPARKS) {
      expect(Math.hypot(cx - 32, cy - 32)).toBeLessThanOrEqual(37);
    }
  });

  it('syncs tip spark keyframes to the 4.8s relay tokens and hides sparks under prefers-reduced-motion', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain('--zv-bolt-relay-duration: 4.8s;');
    expect(css).toContain('--zv-bolt-relay-d1: 0s;');
    expect(css).toContain('--zv-bolt-relay-d2: 0.17s;');
    expect(css).toContain('--zv-bolt-relay-d3: 0.34s;');
    expect(css).toContain('--zv-bolt-relay-d4: 0.51s;');
    expect(css).toContain('@keyframes zv-bolt-spark-a');
    expect(css).toContain('@keyframes zv-bolt-spark-b');
    expect(css).toContain('@keyframes zv-bolt-spark-c');
    expect(css).toContain('@keyframes zv-bolt-ambient');
    expect(css).toContain('animation-delay: var(--zv-bolt-relay-d1);');
    expect(css).toContain('animation-delay: var(--zv-bolt-relay-d2);');
    expect(css).toContain('animation-delay: var(--zv-bolt-relay-d3);');
    expect(css).toContain('animation-delay: var(--zv-bolt-relay-d4);');

    const reducedBlocks = Array.from(
      css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g),
      (match) => match[0],
    );
    const sparkReducedBlock = reducedBlocks.find((block) => block.includes('.zv-bolt-spark,'));
    expect(sparkReducedBlock).toBeDefined();
    expect(sparkReducedBlock).toContain('.zv-bolt-spark-ambient');
    expect(sparkReducedBlock).toContain('animation: none;');
    expect(sparkReducedBlock).toContain('[data-zevan-tip-sparks]');
    expect(sparkReducedBlock).toContain('display: none;');
  });
});
