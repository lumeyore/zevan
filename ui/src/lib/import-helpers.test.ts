import { describe, expect, it } from 'vitest';
import {
  formatImportInlineWarning,
  isSafeImportGroup,
  summarizeImportScanClients,
} from '@/lib/import-helpers';

describe('import-helpers v5 scanning and safety rules', () => {
  it('separates hit clients from unhit scanned clients', () => {
    const summary = summarizeImportScanClients(
      [
        {
          sourceKind: 'Claude Code (~/.claude.json)',
          scopeHint: 'global',
          path: '~/.claude.json',
          exists: true,
          entryCount: 2,
        },
        {
          sourceKind: 'Cursor (~/.cursor/mcp.json)',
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
});
