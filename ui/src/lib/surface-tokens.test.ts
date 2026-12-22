import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CARD_GRADIENT_TONES, resolveCardGradientTone } from '@/lib/utils';

describe('surface tokens, unified light cool-white-gray (#f8f9fd), unchanged #23252a dark, 4 palettes, horizontal 90deg mist gradients, and opaque shell', () => {
  it('deterministically distributes card keys and numeric indexes across mint, sky, and emerald tones', () => {
    expect(resolveCardGradientTone(0)).toBe('mint');
    expect(resolveCardGradientTone(1)).toBe('sky');
    expect(resolveCardGradientTone(2)).toBe('emerald');
    expect(resolveCardGradientTone(3)).toBe('mint');

    const keys = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'openviking', 'zevan'];
    const seen = new Set(keys.map((k) => resolveCardGradientTone(k)));
    expect(seen.size).toBe(CARD_GRADIENT_TONES.length);
    expect(resolveCardGradientTone('Alpha')).toBe(resolveCardGradientTone(' alpha '));
  });

  it('preserves #f8f9fd light, #23252a dark, 4 palettes, horizontal 90deg mist, opaque shell, and zero card shadows', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const appearanceCss = readFileSync(resolve(process.cwd(), 'src/appearance.css'), 'utf8');
    const extractBlock = (source: string, pattern: RegExp) => source.match(pattern)?.[1] ?? '';

    const rootBlock = extractBlock(css, /:root\s*\{([\s\S]*?)\}/);
    const darkBlock = extractBlock(css, /\.dark\s*\{([\s\S]*?)\}/);

    // Core light (#f8f9fd, nested #eceff6) and dark (#23252a) surface invariants
    for (const token of [
      '--frame: #f8f9fd;',
      '--zv-canvas: #ffffff;',
      '--zv-card-outer: #f8f9fd;',
      '--zv-mcp-card-bg: #f8f9fd;',
      '--secondary: #eceff6;',
      '--zv-card-gradient-mint: none;',
      '--zv-btn-primary-bg: #18181b;',
    ]) {
      expect(rootBlock).toContain(token);
    }
    for (const token of [
      '--frame: #23252a;',
      '--zv-canvas: #18191d;',
      '--zv-card-outer: #23252a;',
      '--zv-mcp-card-bg: #23252a;',
      '--zv-card-gradient-mint: none;',
      '--zv-btn-primary-bg: #fafafa;',
    ]) {
      expect(darkBlock).toContain(token);
    }

    // Legacy surfaces, retired amber palette, and translucent acrylic must remain absent
    expect(css).not.toMatch(/#eef0f3|#f5f6f8/i);
    expect(css).not.toContain('data-palette="amber"');
    expect(css).not.toContain('data-native-acrylic="true"');

    // Accented palettes keep horizontal 90deg mist gradients while mono remains flat
    for (const palette of ['teal', 'ocean', 'indigo'] as const) {
      expect(css).toContain(`html[data-palette="${palette}"]`);
      expect(css).toContain(`html.dark[data-palette="${palette}"]`);
    }
    expect(css).toContain('90deg,');
    expect(css).not.toContain('135deg');
    expect(css).toContain('html.theme-switching');
    expect(css).toContain('transition: none !important;');

    // Project cards derive horizontal mist from --zv-project-accent independently of UI palettes
    expect(rootBlock).toContain('--zv-project-card-mist-start: 8%;');
    expect(darkBlock).toContain('--zv-project-card-mist-start: 10.5%;');
    expect(css).toContain('var(--zv-project-accent, var(--zv-card-outer))');

    // Zero box-shadow contract across in-page cards, embedded slots, list rows, and topology nodes
    for (const pattern of [
      /\.zv-panel\s*\{([\s\S]*?)\}/,
      /\.zv-surface-card\s*\{([\s\S]*?)\}/,
      /\.zv-ms-card\s*\{([\s\S]*?)\}/,
      /\.zv-mcp-card\s*\{([\s\S]*?)\}/,
      /\.zv-ms-card-inner\s*\{([\s\S]*?)\}/,
      /\.zv-project-slot\s*\{([\s\S]*?)\}/,
      /\.zv-ms-list-row\s*\{([\s\S]*?)\}/,
      /\.zv-route-node-card\s*\{([\s\S]*?)\}/,
      /\.zv-route-server-node\s*\{([\s\S]*?)\}/,
      /(?<!\.dark )\.zv-topology-hub-disc\s*\{([\s\S]*?)\}/,
      /\.dark \.zv-topology-hub-disc\s*\{([\s\S]*?)\}/,
    ]) {
      expect(extractBlock(css, pattern)).toContain('box-shadow: none;');
    }
    const routeRipplesSrc = readFileSync(
      resolve(process.cwd(), 'src/lib/route-ripples.ts'),
      'utf8',
    );
    expect(routeRipplesSrc).not.toContain('.style.boxShadow');

    // Active tab counter tracks --zv-active-tab-fg and non-clickable containers omit hover borders
    expect(
      extractBlock(css, /\[role="tab"\]\[aria-selected="true"\] \.zv-tab-count\s*\{([\s\S]*?)\}/),
    ).toContain('color: var(--zv-active-tab-fg);');
    expect(css).not.toContain('.zv-surface-card:hover');
    expect(css).not.toContain('.zv-panel:hover');
    expect(appearanceCss).toContain('background-color: var(--frame);');
    expect(appearanceCss).toContain('prefers-reduced-motion: reduce');
  });

  it('anchors gradient cards to border-box with no-repeat and forbids background shorthand resets', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const msCardBlock = css.match(/\.zv-ms-card\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(msCardBlock).toContain('background-origin: border-box;');
    expect(msCardBlock).toContain('background-clip: border-box;');
    expect(msCardBlock).toContain('background-repeat: no-repeat;');

    const cardRulePattern = /([^{};]*\.zv-(?:ms|project)-card[^{};]*)\{([^{}]*)\}/g;
    const matchedSelectors: string[] = [];
    for (const match of css.matchAll(cardRulePattern)) {
      const selector = match[1].trim();
      const body = match[2];
      // Exclude nested sub-elements like .zv-ms-card-inner, .zv-ms-card-head, .zv-ms-card-foot
      if (/\.zv-ms-card-[a-z]/.test(selector)) continue;
      matchedSelectors.push(selector);
      expect(body, `selector "${selector}" must not use background shorthand`).not.toMatch(
        /(?:^|;|\s)background\s*:/,
      );
      for (const decl of body.matchAll(/background-origin\s*:\s*([^;]+)/g)) {
        expect(
          decl[1].trim(),
          `selector "${selector}" must keep background-origin: border-box`,
        ).toBe('border-box');
      }
      for (const decl of body.matchAll(/background-clip\s*:\s*([^;]+)/g)) {
        expect(decl[1].trim(), `selector "${selector}" must keep background-clip: border-box`).toBe(
          'border-box',
        );
      }
      for (const decl of body.matchAll(/background-repeat\s*:\s*([^;]+)/g)) {
        expect(
          decl[1].trim(),
          `selector "${selector}" must keep background-repeat: no-repeat`,
        ).toBe('no-repeat');
      }
    }

    expect(matchedSelectors.some((s) => s === '.zv-ms-card')).toBe(true);
    expect(matchedSelectors.some((s) => s.includes('[data-card-tone="mint"]'))).toBe(true);
    expect(matchedSelectors.some((s) => s.includes('[data-card-tone="sky"]'))).toBe(true);
    expect(matchedSelectors.some((s) => s.includes('[data-card-tone="emerald"]'))).toBe(true);
    expect(matchedSelectors.filter((s) => s === '.zv-ms-card.zv-project-card')).toHaveLength(2);
  });
});
