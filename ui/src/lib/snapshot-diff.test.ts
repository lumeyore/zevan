import { describe, expect, it } from 'vitest';
import {
  buildFoldedDiffBlocks,
  computeLineDiff,
  maskSensitiveLine,
  splitNormalizedLines,
} from './snapshot-diff';

describe('snapshot-diff', () => {
  it('computes exact line diff for Claude JSON config merge and archive', () => {
    const oldText = [
      '{',
      '  "theme": "dark",',
      '  "mcpServers": {',
      '    "github": {',
      '      "command": "npx",',
      '      "args": ["-y", "gh-mcp"]',
      '    },',
      '    "keepme": {',
      '      "command": "npx",',
      '      "args": ["-y", "keep-mcp"]',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    const newText = [
      '{',
      '  "theme": "dark",',
      '  "mcpServers": {',
      '    "keepme": {',
      '      "command": "npx",',
      '      "args": ["-y", "keep-mcp"]',
      '    },',
      '    "zevan": {',
      '      "type": "http",',
      '      "url": "http://127.0.0.1:18765/gateway",',
      '      "headers": {',
      '        "Authorization": "Bearer zv_ent_test_12345678"',
      '      }',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    const res = computeLineDiff(oldText, newText);
    expect(res.removed).toBe(4);
    expect(res.added).toBe(7);
    expect(res.rows).toEqual([
      { type: 'ctx', oldLine: 1, newLine: 1, text: '{' },
      { type: 'ctx', oldLine: 2, newLine: 2, text: '  "theme": "dark",' },
      { type: 'ctx', oldLine: 3, newLine: 3, text: '  "mcpServers": {' },
      { type: 'del', oldLine: 4, newLine: null, text: '    "github": {' },
      { type: 'del', oldLine: 5, newLine: null, text: '      "command": "npx",' },
      { type: 'del', oldLine: 6, newLine: null, text: '      "args": ["-y", "gh-mcp"]' },
      { type: 'del', oldLine: 7, newLine: null, text: '    },' },
      { type: 'ctx', oldLine: 8, newLine: 4, text: '    "keepme": {' },
      { type: 'ctx', oldLine: 9, newLine: 5, text: '      "command": "npx",' },
      { type: 'ctx', oldLine: 10, newLine: 6, text: '      "args": ["-y", "keep-mcp"]' },
      { type: 'add', oldLine: null, newLine: 7, text: '    },' },
      { type: 'add', oldLine: null, newLine: 8, text: '    "zevan": {' },
      { type: 'add', oldLine: null, newLine: 9, text: '      "type": "http",' },
      {
        type: 'add',
        oldLine: null,
        newLine: 10,
        text: '      "url": "http://127.0.0.1:18765/gateway",',
      },
      { type: 'add', oldLine: null, newLine: 11, text: '      "headers": {' },
      {
        type: 'add',
        oldLine: null,
        newLine: 12,
        text: '        "Authorization": "Bearer zv_ent_test_12345678"',
      },
      { type: 'add', oldLine: null, newLine: 13, text: '      }' },
      { type: 'ctx', oldLine: 11, newLine: 14, text: '    }' },
      { type: 'ctx', oldLine: 12, newLine: 15, text: '  }' },
      { type: 'ctx', oldLine: 13, newLine: 16, text: '}' },
    ]);
  });

  it('computes exact line diff for Codex TOML with CRLF normalization', () => {
    const oldText = [
      'model = "o3"',
      '',
      '[mcp_servers.legacy]',
      'command = "npx"',
      'args = ["-y", "legacy-mcp"]',
      '',
      '[mcp_servers.keep]',
      'url = "http://127.0.0.1:19000/mcp"',
    ].join('\r\n');

    const newText = [
      'model = "o3"',
      '',
      '[mcp_servers.keep]',
      'url = "http://127.0.0.1:19000/mcp"',
      '',
      '[mcp_servers.zevan]',
      'url = "http://127.0.0.1:18765/gateway"',
      'bearer_token_env_var = "ZEVAN_TOKEN"',
    ].join('\n');

    const res = computeLineDiff(oldText, newText);
    expect(res.removed).toBe(4);
    expect(res.added).toBe(4);
    expect(res.rows).toEqual([
      { type: 'ctx', oldLine: 1, newLine: 1, text: 'model = "o3"' },
      { type: 'ctx', oldLine: 2, newLine: 2, text: '' },
      { type: 'del', oldLine: 3, newLine: null, text: '[mcp_servers.legacy]' },
      { type: 'del', oldLine: 4, newLine: null, text: 'command = "npx"' },
      { type: 'del', oldLine: 5, newLine: null, text: 'args = ["-y", "legacy-mcp"]' },
      { type: 'del', oldLine: 6, newLine: null, text: '' },
      { type: 'ctx', oldLine: 7, newLine: 3, text: '[mcp_servers.keep]' },
      { type: 'ctx', oldLine: 8, newLine: 4, text: 'url = "http://127.0.0.1:19000/mcp"' },
      { type: 'add', oldLine: null, newLine: 5, text: '' },
      { type: 'add', oldLine: null, newLine: 6, text: '[mcp_servers.zevan]' },
      { type: 'add', oldLine: null, newLine: 7, text: 'url = "http://127.0.0.1:18765/gateway"' },
      { type: 'add', oldLine: null, newLine: 8, text: 'bearer_token_env_var = "ZEVAN_TOKEN"' },
    ]);
  });

  it('handles empty baseline and folds long unchanged context blocks', () => {
    const created = computeLineDiff('', '{\n  "mcpServers": {}\n}\n');
    expect(created).toEqual({
      added: 3,
      removed: 0,
      rows: [
        { type: 'add', oldLine: null, newLine: 1, text: '{' },
        { type: 'add', oldLine: null, newLine: 2, text: '  "mcpServers": {}' },
        { type: 'add', oldLine: null, newLine: 3, text: '}' },
      ],
    });

    const unchangedLines = Array.from({ length: 18 }, (_, i) => `line-${i + 1}`).join('\n');
    const identical = computeLineDiff(unchangedLines, unchangedLines);
    expect(identical.added).toBe(0);
    expect(identical.removed).toBe(0);
    const unchangedBlocks = buildFoldedDiffBlocks(identical.rows, 3);
    expect(unchangedBlocks).toHaveLength(13);
    expect(unchangedBlocks[12]).toMatchObject({
      kind: 'fold',
      id: 'fold-12-18',
    });

    const oldLong = Array.from({ length: 24 }, (_, i) => `  "k${i + 1}": ${i + 1},`);
    const newLong = [...oldLong];
    newLong[1] = '  "k2": 200,';
    newLong[22] = '  "k23": 2300,';
    const diff = computeLineDiff(oldLong.join('\n'), newLong.join('\n'));
    const blocks = buildFoldedDiffBlocks(diff.rows, 3);
    const folds = blocks.filter((b) => b.kind === 'fold');
    expect(folds).toHaveLength(1);
    expect(folds[0]).toMatchObject({
      kind: 'fold',
      lines: expect.arrayContaining([
        expect.objectContaining({ type: 'ctx', text: '  "k10": 10,' }),
      ]),
    });
    expect(folds[0].kind === 'fold' ? folds[0].lines.length : 0).toBe(14);
  });

  it('masks sensitive JSON and TOML fields while preserving placeholders', () => {
    expect(maskSensitiveLine('  "Authorization": "Bearer zv_ent_test_12345678",')).toBe(
      '  "Authorization": "Bearer zv_ent••••••••••••5678",',
    );
    expect(maskSensitiveLine('  "api_key": "test-secret-abcdef9876",')).toBe(
      '  "api_key": "test-s••••••••••••9876",',
    );
    expect(maskSensitiveLine('token = "test-secret-abcdef9876"')).toBe(
      'token = "test-s••••••••••••9876"',
    );
    expect(maskSensitiveLine("password = 'short'")).toBe("password = '••••••••'");
    expect(maskSensitiveLine('  "api_key": "<REDACTED>",')).toBe('  "api_key": "<REDACTED>",');
    const envLine = '  "token": "$' + '{ZEVAN_TOKEN}",';
    expect(maskSensitiveLine(envLine)).toBe(envLine);
    const bearerEnvLine = '  "Authorization": "Bearer $' + '{ZEVAN_TOKEN}",';
    expect(maskSensitiveLine(bearerEnvLine)).toBe(bearerEnvLine);
    expect(maskSensitiveLine('  "Authorization": "Bearer <REDACTED>",')).toBe(
      '  "Authorization": "Bearer <REDACTED>",',
    );
    expect(maskSensitiveLine('  "token_url": "http://127.0.0.1:18765/gateway",')).toBe(
      '  "token_url": "http://127.0.0.1:18765/gateway",',
    );
    expect(
      maskSensitiveLine(
        '  "url": "https://alice:test-secret-pw123@mcp.example.com/sse?api_key=test-secret-abcdef9876#token=zv_ent_test_12345678",',
      ),
    ).toBe(
      '  "url": "https://alice:test-s••••••••••••w123@mcp.example.com/sse?api_key=test-s••••••••••••9876#token=zv_ent••••••••••••5678",',
    );
    expect(splitNormalizedLines('a\r\nb\r\n')).toEqual(['a', 'b']);
  });

  it('degrades oversized mid diff to linear delete-then-add while keeping prefix and suffix', () => {
    const count = 2000;
    const prefix = ['{', '  "theme": "dark",'];
    const suffix = ['  "tail": true', '}'];
    const oldMid = Array.from({ length: count }, (_, i) => `  "old_${i}": ${i},`);
    const newMid = Array.from({ length: count }, (_, i) => `  "new_${i}": ${i},`);

    const res = computeLineDiff(
      [...prefix, ...oldMid, ...suffix].join('\n'),
      [...prefix, ...newMid, ...suffix].join('\n'),
    );

    expect(res.removed).toBe(count);
    expect(res.added).toBe(count);
    expect(res.rows).toHaveLength(prefix.length + count * 2 + suffix.length);
    expect(res.rows.slice(0, 2)).toEqual([
      { type: 'ctx', oldLine: 1, newLine: 1, text: '{' },
      { type: 'ctx', oldLine: 2, newLine: 2, text: '  "theme": "dark",' },
    ]);
    expect(res.rows[2]).toEqual({
      type: 'del',
      oldLine: 3,
      newLine: null,
      text: '  "old_0": 0,',
    });
    expect(res.rows[2 + count - 1]).toEqual({
      type: 'del',
      oldLine: 2 + count,
      newLine: null,
      text: `  "old_${count - 1}": ${count - 1},`,
    });
    expect(res.rows[2 + count]).toEqual({
      type: 'add',
      oldLine: null,
      newLine: 3,
      text: '  "new_0": 0,',
    });
    expect(res.rows[2 + count * 2 - 1]).toEqual({
      type: 'add',
      oldLine: null,
      newLine: 2 + count,
      text: `  "new_${count - 1}": ${count - 1},`,
    });
    expect(res.rows.slice(-2)).toEqual([
      { type: 'ctx', oldLine: 3 + count, newLine: 3 + count, text: '  "tail": true' },
      { type: 'ctx', oldLine: 4 + count, newLine: 4 + count, text: '}' },
    ]);
  });
});
