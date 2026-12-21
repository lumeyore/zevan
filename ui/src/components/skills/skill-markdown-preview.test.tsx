import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillMarkdownPreview } from '@/components/skills/skill-markdown-preview';
import { LocaleProvider } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { loadLocaleBundle } from '@/locales/loader';
import { installMiniDom } from '@/test-utils/mini-dom';

describe('SkillMarkdownPreview tables and ordered lists', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  async function renderMarkdown(
    content: string,
    options?: { locale?: ResolvedLanguage; collapseFrontmatter?: boolean },
  ) {
    teardown?.();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        <LocaleProvider locale={options?.locale ?? 'en'} persist={false}>
          <SkillMarkdownPreview
            content={content}
            collapseFrontmatter={options?.collapseFrontmatter}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });
    return host;
  }

  it('renders GFM pipe tables with header alignment, inline formatting, and escaped pipes', async () => {
    const md = [
      'Overview sentence before table:',
      '| Feature | Mode | Link | Notes |',
      '| :--- | :---: | ---: | --- |',
      '| **Sync** | `auto` | [Docs](https://example.com) | A \\| B |',
      '| Check | *manual* | Safe |',
    ].join('\n');

    const host = await renderMarkdown(md);
    const tables = host.findAll((el) => el.tagName === 'TABLE');
    expect(tables).toHaveLength(1);

    const headers = tables[0].findAll((el) => el.tagName === 'TH');
    expect(headers.map((th) => th.textContent.trim())).toEqual([
      'Feature',
      'Mode',
      'Link',
      'Notes',
    ]);
    expect(headers[1].className).toContain('text-center');
    expect(headers[2].className).toContain('text-right');

    const bodyRows = tables[0]
      .findFirst((el) => el.tagName === 'TBODY')
      ?.findAll((el) => el.tagName === 'TR');
    expect(bodyRows).toHaveLength(2);
    expect(bodyRows?.[0].findFirst((el) => el.tagName === 'STRONG')?.textContent).toBe('Sync');
    expect(bodyRows?.[0].findFirst((el) => el.tagName === 'CODE')?.textContent).toBe('auto');
    expect(bodyRows?.[0].findFirst((el) => el.tagName === 'A')?.getAttribute('href')).toBe(
      'https://example.com',
    );
    const firstRowCells = bodyRows?.[0].findAll((el) => el.tagName === 'TD') ?? [];
    expect(firstRowCells[3].textContent.trim()).toBe('A | B');
    const secondRowCells = bodyRows?.[1].findAll((el) => el.tagName === 'TD') ?? [];
    expect(secondRowCells).toHaveLength(4);
    expect(secondRowCells[3].textContent.trim()).toBe('');
  });

  it('keeps loose ordered list items and nested sublists in one ol element and preserves start number', async () => {
    const md = [
      '1. Gather context',
      '   - Inspect `SKILL.md`',
      '   - Check install mode',
      '',
      '2. Apply changes',
      '   3. Nested substep starting at 3',
      '   4. Nested substep 4',
      '',
      '3. Final verification',
    ].join('\n');

    const host = await renderMarkdown(md);
    const topContainer = host.findFirst(
      (el) => el.getAttribute('data-skill-markdown-preview') === 'true',
    );
    const topOrderedLists = (topContainer?.children ?? []).filter((el) => el.tagName === 'OL');
    expect(topOrderedLists).toHaveLength(1);
    expect(topOrderedLists[0].getAttribute('start')).toBeNull();

    const nestedOrdered = topOrderedLists[0]
      .findAll((el) => el.tagName === 'OL')
      .find((el) => el !== topOrderedLists[0]);
    expect(nestedOrdered).toBeDefined();
    expect(nestedOrdered?.getAttribute('start')).toBe('3');
    expect(nestedOrdered?.findAll((el) => el.tagName === 'LI')).toHaveLength(2);
    expect(topOrderedLists[0].findFirst((el) => el.tagName === 'UL')).not.toBeNull();
  });

  it('sets start attribute on top-level ordered list when first item index is greater than 1', async () => {
    const md = ['5. Fifth step', '', '6. Sixth step'].join('\n');
    const host = await renderMarkdown(md);
    const orderedLists = host.findAll((el) => el.tagName === 'OL');
    expect(orderedLists).toHaveLength(1);
    expect(orderedLists[0].getAttribute('start')).toBe('5');
    expect(orderedLists[0].findAll((el) => el.tagName === 'LI')).toHaveLength(2);
  });

  it('handles escaped backslashes before pipes and keeps trailing escaped-pipe text outside tables', async () => {
    const md = [
      '| Pattern | Meaning |',
      '| --- | --- |',
      '| a \\\\| split here |',
      '| c \\| d | literal pipe |',
      'Paragraph with x \\| y right after table.',
    ].join('\n');

    const host = await renderMarkdown(md);
    const tables = host.findAll((el) => el.tagName === 'TABLE');
    expect(tables).toHaveLength(1);

    const bodyRows = tables[0]
      .findFirst((el) => el.tagName === 'TBODY')
      ?.findAll((el) => el.tagName === 'TR');
    expect(bodyRows).toHaveLength(2);

    const row1Cells = bodyRows?.[0].findAll((el) => el.tagName === 'TD') ?? [];
    expect(row1Cells.map((cell) => cell.textContent.trim())).toEqual(['a \\\\', 'split here']);

    const row2Cells = bodyRows?.[1].findAll((el) => el.tagName === 'TD') ?? [];
    expect(row2Cells.map((cell) => cell.textContent.trim())).toEqual(['c | d', 'literal pipe']);

    const paragraphs = host.findAll((el) => el.tagName === 'P');
    expect(paragraphs.some((p) => p.textContent.includes('Paragraph with x'))).toBe(true);
  });

  it('uses localized fallback labels for collapsible frontmatter metadata', async () => {
    const md = ['---', 'name: demo-skill', 'description: Demo summary', '---', '# Heading'].join(
      '\n',
    );
    const enHost = await renderMarkdown(md, { locale: 'en', collapseFrontmatter: true });
    const enBtn = enHost.findFirst((el) => el.tagName === 'BUTTON');
    expect(enBtn?.textContent).toContain('Show full metadata (2)');

    await act(async () => {
      enBtn?.click();
      await Promise.resolve();
    });
    expect(enBtn?.textContent).toContain('Hide metadata');

    const zhBundle = await loadLocaleBundle('zh-CN');
    const zhHost = await renderMarkdown(md, { locale: 'zh-CN', collapseFrontmatter: true });
    const zhBtn = zhHost.findFirst((el) => el.tagName === 'BUTTON');
    expect(zhBtn?.textContent).toContain(
      zhBundle.messages['skills.detail.metadataToggleShow'].replace('{count}', '2'),
    );
  });
});
