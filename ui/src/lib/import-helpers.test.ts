import { describe, expect, it } from 'vitest';
import {
  extractImportClientName,
  formatImportInlineWarning,
  formatImportSourceLabel,
  formatImportSourceMtime,
  formatImportUnhitTooltip,
  isSafeImportGroup,
  summarizeImportScanClients,
} from '@/lib/import-helpers';
import deBundle from '@/locales/de';
import frBundle from '@/locales/fr';
import { registerLocaleBundle } from '@/locales/loader';
import zhTwBundle from '@/locales/zh-TW';

describe('import-helpers v5 scanning and safety rules', () => {
  it('separates hit clients from unhit scanned clients', () => {
    const summary = summarizeImportScanClients(
      [
        {
          sourceKind: 'Claude Code (~/.claude.json)',
          clientName: 'Claude Code',
          scopeKind: 'user',
          scopeHint: 'global',
          path: '~/.claude.json',
          exists: true,
          entryCount: 2,
        },
        {
          sourceKind: 'Cursor (~/.cursor/mcp.json)',
          clientName: 'Cursor',
          scopeKind: 'user',
          scopeHint: 'global',
          path: '~/.cursor/mcp.json',
          exists: false,
          entryCount: 0,
        },
      ],
      [['Claude Code'], ['Claude Code']],
    );
    expect(summary.hitClients).toEqual([{ client: 'Claude Code', count: 2 }]);
    expect(summary.unhitClients.map((c) => c.client)).toEqual(['Cursor']);
  });

  it('marks only clean unmanaged non-conflict candidates as safe for bulk select', () => {
    expect(isSafeImportGroup({ isConflict: false, managedUpstream: null, warnings: [] })).toBe(
      true,
    );
    expect(isSafeImportGroup({ isConflict: true, managedUpstream: null, warnings: [] })).toBe(
      false,
    );
    expect(
      isSafeImportGroup({ isConflict: false, managedUpstream: null, warnings: ['missing env'] }),
    ).toBe(false);
  });

  it('extracts concise inline warnings including versioned app paths', () => {
    expect(
      formatImportInlineWarning({
        command: 'C:/AppData/Local/App/app-1.2.3/bin/mcp.exe',
        args: [],
        warnings: [],
      }),
    ).toContain('版本变动');
    expect(
      formatImportInlineWarning({
        command: 'npx',
        args: ['-y', 'demo'],
        warnings: ['需要手动配置 API Key'],
      }),
    ).toBe('需要手动配置 API Key');
  });

  it('uses structured clientName and scopeKind without splitting sourceLabel on parentheses', () => {
    registerLocaleBundle('de', deBundle);
    const structured = {
      sourceLabel: 'Legacy (Do Not Split)',
      clientName: 'Client (Beta)',
      scopeKind: 'project' as const,
      sourcePath: '/workspace/demo/.mcp.json',
    };
    expect(extractImportClientName(structured)).toBe('Client (Beta)');
    expect(formatImportSourceLabel(structured, 'en')).toBe('Client (Beta) (Project)');
    expect(formatImportSourceLabel(structured, 'zh-CN')).toBe('Client (Beta) (项目级)');
    expect(formatImportSourceLabel(structured, 'de')).toBe('Client (Beta) (Projekt)');

    const userSource = { ...structured, scopeKind: 'user' as const };
    expect(formatImportSourceLabel(userSource, 'en')).toBe('Client (Beta) (User)');
    expect(formatImportSourceLabel(userSource, 'zh-CN')).toBe('Client (Beta) (用户级)');

    const nowMs = 1_700_010_000_000;
    expect(formatImportSourceMtime(nowMs - 20_000, nowMs, 'en')).toBe('Just now');
    expect(formatImportSourceMtime(nowMs - 60_000, nowMs, 'en')).toBe('1 min ago');
    expect(formatImportSourceMtime(nowMs - 5 * 60_000, nowMs, 'en')).toBe('5 mins ago');
    expect(formatImportSourceMtime(nowMs - 3 * 3_600_000, nowMs, 'zh-CN')).toBe('3 小时前');
  });

  it('formats clarified unhit-client tooltip text with localized prefixes and separators', () => {
    registerLocaleBundle('de', deBundle);
    registerLocaleBundle('fr', frBundle);
    registerLocaleBundle('zh-TW', zhTwBundle);
    const unhit = [{ client: 'Antigravity' }, { client: 'Claude Code' }];

    expect(formatImportUnhitTooltip(unhit, 'zh-CN')).toBe(
      '未配置外部 MCP，或仅接入了 Zevan：Antigravity、Claude Code',
    );
    expect(formatImportUnhitTooltip(unhit, 'zh-TW')).toBe(
      '未設定外部 MCP，或僅接入了 Zevan：Antigravity、Claude Code',
    );
    expect(formatImportUnhitTooltip(unhit, 'en')).toBe(
      'No external MCP configured, or only connected to Zevan: Antigravity, Claude Code',
    );
    expect(formatImportUnhitTooltip(unhit, 'de')).toBe(
      'Kein externer MCP konfiguriert oder nur mit Zevan verbunden: Antigravity, Claude Code',
    );
    expect(formatImportUnhitTooltip(unhit, 'fr')).toBe(
      'Aucun MCP externe configuré, ou connecté uniquement à Zevan : Antigravity, Claude Code',
    );
  });
});
