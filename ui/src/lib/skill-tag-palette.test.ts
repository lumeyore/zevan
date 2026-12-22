import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getSkillTagChipClass,
  getSkillTagFilterChipClass,
  getSkillTagPillClass,
  getSkillTagToneClass,
  resolveSkillTagTone,
  SKILL_TAG_TONES,
  type SkillTagTone,
} from './skill-tag-palette';

interface ThemeTokens {
  bg: string;
  fg: string;
  activeBg: string;
  activeFg: string;
}

const EXPECTED_PALETTE: Record<SkillTagTone, { light: ThemeTokens; dark: ThemeTokens }> = {
  blue: {
    light: {
      bg: 'rgba(59, 130, 246, 0.13)',
      fg: '#3b82f6',
      activeBg: '#3b82f6',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(59, 130, 246, 0.2)',
      fg: '#60a5fa',
      activeBg: '#3b82f6',
      activeFg: '#ffffff',
    },
  },
  emerald: {
    light: {
      bg: 'rgba(34, 181, 107, 0.13)',
      fg: '#22b56b',
      activeBg: '#22b56b',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(34, 181, 107, 0.2)',
      fg: '#4ade80',
      activeBg: '#22b56b',
      activeFg: '#ffffff',
    },
  },
  violet: {
    light: {
      bg: 'rgba(139, 92, 246, 0.13)',
      fg: '#8b5cf6',
      activeBg: '#8b5cf6',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(139, 92, 246, 0.2)',
      fg: '#a78bfa',
      activeBg: '#8b5cf6',
      activeFg: '#ffffff',
    },
  },
  amber: {
    light: {
      bg: 'rgba(229, 154, 26, 0.14)',
      fg: '#e59a1a',
      activeBg: '#e59a1a',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(229, 154, 26, 0.2)',
      fg: '#fbbf24',
      activeBg: '#e59a1a',
      activeFg: '#ffffff',
    },
  },
  red: {
    light: {
      bg: 'rgba(239, 83, 91, 0.13)',
      fg: '#ef535b',
      activeBg: '#ef535b',
      activeFg: '#ffffff',
    },
    dark: { bg: 'rgba(239, 83, 91, 0.2)', fg: '#f87171', activeBg: '#ef535b', activeFg: '#ffffff' },
  },
  cyan: {
    light: {
      bg: 'rgba(25, 197, 177, 0.13)',
      fg: '#0f9f8f',
      activeBg: '#0f9f8f',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(25, 197, 177, 0.2)',
      fg: '#2de0cb',
      activeBg: '#0f9f8f',
      activeFg: '#ffffff',
    },
  },
  orange: {
    light: {
      bg: 'rgba(240, 120, 60, 0.13)',
      fg: '#f0783c',
      activeBg: '#f0783c',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(240, 120, 60, 0.2)',
      fg: '#fb923c',
      activeBg: '#f0783c',
      activeFg: '#ffffff',
    },
  },
  pink: {
    light: {
      bg: 'rgba(229, 92, 156, 0.13)',
      fg: '#e55c9c',
      activeBg: '#e55c9c',
      activeFg: '#ffffff',
    },
    dark: {
      bg: 'rgba(229, 92, 156, 0.2)',
      fg: '#f472b6',
      activeBg: '#e55c9c',
      activeFg: '#ffffff',
    },
  },
};

describe('skill-tag-palette deterministic 8-hue paired 13%<->100% hash mapping', () => {
  it('maps any tag name deterministically and case-insensitively across 8 tones', () => {
    expect(SKILL_TAG_TONES).toEqual([
      'blue',
      'emerald',
      'violet',
      'amber',
      'red',
      'cyan',
      'orange',
      'pink',
    ]);
    expect(resolveSkillTagTone('Engineering')).toBe(resolveSkillTagTone('  engineering  '));
    expect(resolveSkillTagTone('写作润色')).toBe(resolveSkillTagTone('写作润色'));
    expect(resolveSkillTagTone('')).toBe(resolveSkillTagTone('   '));

    const samples = [
      'Engineering',
      'QA',
      'Ops',
      '写作',
      'Design',
      'Cloudflare',
      'Security',
      'Database',
      'Frontend',
      'Release',
      'Docs',
      'Automation',
      'Memory',
      'Browser',
      'CLI',
      'MCP',
    ];
    const seen = new Set(samples.map((name) => resolveSkillTagTone(name)));
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });

  it('produces borderless flat chips and 6px filter chips with 13% idle and 100% active states', () => {
    const tone = resolveSkillTagTone('Engineering');
    expect(getSkillTagToneClass('Engineering')).toBe(`zv-tag-tone-${tone}`);
    expect(getSkillTagChipClass('Engineering')).toContain('zv-skill-tag');
    expect(getSkillTagChipClass('Engineering')).toContain('border-transparent');
    expect(getSkillTagChipClass('Engineering')).toContain(`zv-tag-tone-${tone}`);
    expect(getSkillTagPillClass('Engineering')).toContain('zv-skill-tag-pill');
    expect(getSkillTagPillClass('Engineering')).toContain('border-transparent');

    const idleCls = getSkillTagFilterChipClass('Engineering', false);
    const activeCls = getSkillTagFilterChipClass('Engineering', true);
    expect(idleCls).toContain(`zv-tag-tone-${tone}`);
    expect(idleCls).toContain('zv-skill-filter-chip-idle');
    expect(idleCls).toContain('border-transparent');
    expect(idleCls).not.toContain('zv-skill-filter-chip-active');
    expect(idleCls).toContain('rounded-[6px]');
    expect(idleCls).not.toContain('rounded-full');

    expect(activeCls).toContain(`zv-tag-tone-${tone}`);
    expect(activeCls).toContain('zv-skill-filter-chip-active');
    expect(activeCls).not.toContain('zv-skill-filter-chip-idle');
    expect(activeCls).toContain('rounded-[6px]');
    expect(activeCls).not.toContain('rounded-full');
  });

  it('keeps appearance.css synced with all 8 paired 13%<->100% tokens and 22px 6px chips', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/appearance.css'), 'utf8');
    for (const tone of SKILL_TAG_TONES) {
      const entry = EXPECTED_PALETTE[tone];
      const lightBlock =
        css.match(new RegExp(`(?<!\\.dark )\\.zv-tag-tone-${tone}\\s*\\{([\\s\\S]*?)\\}`))?.[1] ??
        '';
      const darkBlock =
        css.match(new RegExp(`\\.dark \\.zv-tag-tone-${tone}\\s*\\{([\\s\\S]*?)\\}`))?.[1] ?? '';
      expect(lightBlock).toContain(`--zv-tag-bg: ${entry.light.bg};`);
      expect(lightBlock).toContain(`--zv-tag-fg: ${entry.light.fg};`);
      expect(lightBlock).toContain(`--zv-tag-active-bg: ${entry.light.activeBg};`);
      expect(lightBlock).toContain(`--zv-tag-active-fg: ${entry.light.activeFg};`);
      expect(darkBlock).toContain(`--zv-tag-bg: ${entry.dark.bg};`);
      expect(darkBlock).toContain(`--zv-tag-fg: ${entry.dark.fg};`);
      expect(darkBlock).toContain(`--zv-tag-active-bg: ${entry.dark.activeBg};`);
      expect(darkBlock).toContain(`--zv-tag-active-fg: ${entry.dark.activeFg};`);
    }

    const baseTagBlock = css.match(/\.zv-skill-tag\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(baseTagBlock).toContain('border: 1px solid transparent;');
    expect(baseTagBlock).toContain('box-shadow: none;');

    const pillBlock = css.match(/\.zv-skill-tag-pill\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(pillBlock).toContain('height: 22px;');
    expect(pillBlock).toContain('border-radius: 6px;');
    expect(pillBlock).toContain('font-size: 11.5px;');

    const idleFilterBlock = css.match(/\.zv-skill-filter-chip-idle\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(idleFilterBlock).toContain('border-color: transparent;');
    expect(idleFilterBlock).toContain('background-color: var(--zv-tag-bg);');
    expect(idleFilterBlock).toContain('color: var(--zv-tag-fg);');
    expect(idleFilterBlock).toContain('box-shadow: none;');

    const activeFilterBlock =
      css.match(/\.zv-skill-filter-chip-active\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(activeFilterBlock).toContain('background-color: var(--zv-tag-active-bg);');
    expect(activeFilterBlock).toContain('color: var(--zv-tag-active-fg);');
    expect(activeFilterBlock).toContain('box-shadow: none;');
  });
});
