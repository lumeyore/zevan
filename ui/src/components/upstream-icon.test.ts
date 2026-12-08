import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UPSTREAM_ICON_ID,
  filterUpstreamIconCatalog,
  normalizeUpstreamIconValue,
  resolveUpstreamIconButtonState,
  resolveUpstreamIconMeta,
  UPSTREAM_ICON_CATALOG,
  UPSTREAM_ICON_CATEGORIES,
  UpstreamIconButton,
  UpstreamIconGlyph,
} from '@/components/upstream-icon';
import { parseSingleUpstreamJson, serializeUpstreamToJson } from '@/lib/upstream-json';

describe('upstream-icon catalog and persistence', () => {
  it('provides 32 unique monochrome semantic icons across 4 balanced categories', () => {
    expect(UPSTREAM_ICON_CATEGORIES).toHaveLength(4);
    expect(UPSTREAM_ICON_CATALOG).toHaveLength(32);

    const uniqueIds = new Set(UPSTREAM_ICON_CATALOG.map((item) => item.id));
    expect(uniqueIds.size).toBe(32);
    expect(UPSTREAM_ICON_CATALOG[0]?.id).toBe(DEFAULT_UPSTREAM_ICON_ID);
    expect(UPSTREAM_ICON_CATALOG[0]?.name).toBe('协议桥接');

    for (const category of UPSTREAM_ICON_CATEGORIES) {
      const itemsInCat = UPSTREAM_ICON_CATALOG.filter((item) => item.category === category.id);
      expect(itemsInCat).toHaveLength(8);
    }
  });

  it('renders pure vector interlocking chain-link paths for default protocol bridge icon', () => {
    const markup = renderToStaticMarkup(createElement(UpstreamIconGlyph));
    expect(markup).toContain('viewBox="0 0 24 24"');
    expect(markup).toContain('stroke-width="1.75"');
    expect(markup).toContain('d="M14.75 11.9V12.25A2.5 2.5 0 0 1 12.25 14.75H5.25');
    expect(markup).toContain('d="M9.25 12.1V11.75A2.5 2.5 0 0 1 11.75 9.25H18.75');
    expect(markup).not.toContain('<circle');
  });

  it('falls back visually to protocol bridge while retaining valid out-of-catalog slugs on persistence', () => {
    expect(resolveUpstreamIconMeta(undefined).id).toBe('bridge');
    expect(resolveUpstreamIconMeta(null).id).toBe('bridge');
    expect(resolveUpstreamIconMeta('   ').id).toBe('bridge');
    expect(resolveUpstreamIconMeta('protocol-bridge').id).toBe('bridge');
    expect(resolveUpstreamIconMeta('non-existent-icon').id).toBe('bridge');
    expect(resolveUpstreamIconMeta('DB').id).toBe('db');

    expect(normalizeUpstreamIconValue(undefined)).toBeUndefined();
    expect(normalizeUpstreamIconValue('bridge')).toBeUndefined();
    expect(normalizeUpstreamIconValue('BRIDGE')).toBeUndefined();
    expect(normalizeUpstreamIconValue('protocol-bridge')).toBeUndefined();
    expect(normalizeUpstreamIconValue('Protocol-Bridge')).toBeUndefined();
    expect(normalizeUpstreamIconValue('custom-mcp-icon')).toBe('custom-mcp-icon');
    expect(normalizeUpstreamIconValue('terminal')).toBe('terminal');
    expect(normalizeUpstreamIconValue('bad_icon!')).toBeUndefined();
    expect(normalizeUpstreamIconValue('-leading')).toBeUndefined();
    expect(normalizeUpstreamIconValue('a'.repeat(33))).toBeUndefined();
  });

  it('filters catalog by category and Chinese/English keywords', () => {
    const devOnly = filterUpstreamIconCatalog('dev', '');
    expect(devOnly).toHaveLength(8);
    expect(devOnly.every((item) => item.category === 'dev')).toBe(true);

    const pgMatch = filterUpstreamIconCatalog('all', 'postgres');
    expect(pgMatch.map((item) => item.id)).toContain('db');

    for (const kw of [
      '协议桥接',
      '桥接',
      '协议',
      '连接',
      '默认',
      'bridge',
      'protocol',
      'default',
    ]) {
      expect(filterUpstreamIconCatalog('all', kw).map((item) => item.id)).toContain('bridge');
    }

    const scopedMiss = filterUpstreamIconCatalog('work', 'postgres');
    expect(scopedMiss).toHaveLength(0);
  });

  it('roundtrips custom icon in upstream JSON and omits default bridge icon', () => {
    const parsedCustom = parseSingleUpstreamJson(
      JSON.stringify({
        mcpServers: {
          'postgres-dev': {
            icon: 'db',
            command: 'npx',
            args: ['-y', '@example/postgres-mcp'],
          },
        },
      }),
    );
    expect(parsedCustom.kind).toBe('single');
    if (parsedCustom.kind === 'single') {
      expect(parsedCustom.item.draft.icon).toBe('db');
    }

    const withCustomJson = JSON.parse(
      serializeUpstreamToJson('postgres-dev', {
        icon: 'db',
        transport: 'stdio',
        command: 'npx',
      }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(withCustomJson.mcpServers['postgres-dev']?.icon).toBe('db');

    const withDefaultJson = JSON.parse(
      serializeUpstreamToJson('postgres-dev', {
        icon: 'bridge',
        transport: 'stdio',
        command: 'npx',
      }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(withDefaultJson.mcpServers['postgres-dev']?.icon).toBeUndefined();

    const withUpperAliasJson = JSON.parse(
      serializeUpstreamToJson('postgres-dev', {
        icon: 'PROTOCOL-BRIDGE',
        transport: 'stdio',
        command: 'npx',
      }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(withUpperAliasJson.mcpServers['postgres-dev']?.icon).toBeUndefined();

    // Valid custom slugs outside the preset catalog round-trip cleanly without silent clearing
    const withCustomSlugJson = JSON.parse(
      serializeUpstreamToJson('postgres-dev', {
        icon: 'custom-mcp-2',
        transport: 'stdio',
        command: 'npx',
      }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(withCustomSlugJson.mcpServers['postgres-dev']?.icon).toBe('custom-mcp-2');
  });

  it('renders dashed plus guide slot when unselected in drawer and switches to solid tile on selection', () => {
    expect(resolveUpstreamIconButtonState(undefined, true)).toEqual({
      mode: 'placeholder',
      tooltip: '选择图标（未选将使用默认图标）',
      ariaLabel: '选择服务图标',
    });
    expect(resolveUpstreamIconButtonState('   ', true).mode).toBe('placeholder');
    expect(resolveUpstreamIconButtonState('db', true)).toEqual({
      mode: 'selected',
      tooltip: '更换图标',
      ariaLabel: '更换服务图标',
      resolvedIconId: 'db',
    });
    expect(resolveUpstreamIconButtonState('bridge', true)).toEqual({
      mode: 'selected',
      tooltip: '更换图标',
      ariaLabel: '更换服务图标',
      resolvedIconId: 'bridge',
    });
    expect(resolveUpstreamIconButtonState(undefined, false)).toEqual({
      mode: 'selected',
      tooltip: '更换图标',
      ariaLabel: '更换服务图标',
      resolvedIconId: 'bridge',
    });

    const placeholderHtml = renderToStaticMarkup(
      createElement(UpstreamIconButton, {
        icon: undefined,
        size: 'lg',
        placeholderWhenEmpty: true,
        onClick: () => {},
      }),
    );
    expect(placeholderHtml).toContain('data-upstream-icon-empty="true"');
    expect(placeholderHtml).toContain('aria-label="选择服务图标"');
    expect(placeholderHtml).toContain('border-dashed');
    expect(placeholderHtml).toContain('size-[38px]');
    expect(placeholderHtml).toContain('rounded-[9px]');
    expect(placeholderHtml).not.toContain('data-upstream-icon="bridge"');

    const selectedHtml = renderToStaticMarkup(
      createElement(UpstreamIconButton, {
        icon: 'db',
        size: 'lg',
        placeholderWhenEmpty: true,
        onClick: () => {},
      }),
    );
    expect(selectedHtml).toContain('data-upstream-icon="db"');
    expect(selectedHtml).toContain('aria-label="更换服务图标"');
    expect(selectedHtml).not.toContain('data-upstream-icon-empty');
    expect(selectedHtml).not.toContain('border-dashed');

    const displayFallbackHtml = renderToStaticMarkup(
      createElement(UpstreamIconButton, {
        icon: undefined,
        size: 'lg',
        showEditBadge: true,
        onClick: () => {},
      }),
    );
    expect(displayFallbackHtml).toContain('data-upstream-icon="bridge"');
    expect(displayFallbackHtml).toContain('data-upstream-icon-edit-badge="true"');
    expect(displayFallbackHtml).not.toContain('border-dashed');
  });
});
