import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { CommandLineInput } from '@/components/upstream-command-input';
import {
  isTemplateVariableRef,
  kvMapToRows,
  kvRowsToMap,
  kvTextToRows,
  mergeKvPasteIntoRows,
  parseKvPasteText,
} from '@/components/upstream-kv-field';
import { REDACTED_MASK } from '@/lib/redact';
import {
  formatCommandChipDisplay,
  formatCommandLine,
  hasMultilineCommandArgs,
  parseSmartPasteInput,
  splitCommandLine,
  tokenizeCommandLine,
} from '@/lib/upstream-command';
import { installMiniDom } from '@/test-utils/mini-dom';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('upstream-command shell tokenize & lossless roundtrip', () => {
  it.each([
    [
      'npx -y @modelcontextprotocol/server-github',
      'npx',
      ['-y', '@modelcontextprotocol/server-github'],
    ],
    [
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Temp\\my server\\index.js"',
      'C:\\Program Files\\nodejs\\node.exe',
      ['C:\\Temp\\my server\\index.js'],
    ],
    [
      'C:\\Tools\\mcp.exe --dir C:\\Work\\app --flag="a b"',
      'C:\\Tools\\mcp.exe',
      ['--dir', 'C:\\Work\\app', '--flag=a b'],
    ],
    ['node -e \'console.log("hi")\' ""', 'node', ['-e', 'console.log("hi")', '']],
    ['/usr/local/bin/my\\ dir/mcp --port 8080', '/usr/local/bin/my dir/mcp', ['--port', '8080']],
    ['   ', '', []],
  ])('splits %j into command + args', (line, expectedCmd, expectedArgs) => {
    expect(splitCommandLine(line)).toEqual({ command: expectedCmd, args: expectedArgs });
  });

  it.each<[string, string[]]>([
    ['npx', ['-y', '@modelcontextprotocol/server-github']],
    ['C:\\Program Files\\nodejs\\node.exe', ['C:\\Temp\\my server\\index.js']],
    ['cmd', ['C:\\Tools\\', 'next', '']],
    ['node', ['-e', 'console.log("hi")', "it's ok", 'a\\b\\c']],
    ['python', ['-m', 'mcp_server', '--filter', '{"a": "b"}', 'foo\\ bar']],
  ])('roundtrips %s + %j losslessly', (command, args) => {
    const formatted = formatCommandLine(command, args);
    expect(tokenizeCommandLine(formatted)).toEqual([command, ...args]);
  });

  it('detects multiline arguments so multiline editing stays locked', () => {
    expect(hasMultilineCommandArgs('node', ['-e', 'line1\nline2'])).toBe(true);
    expect(hasMultilineCommandArgs('npx', ['-y', 'pkg'])).toBe(false);
  });

  it.each([
    [
      'D:\\Environment\\SoftWare\\OpenIDEA\\openidea.exe',
      'D:\\Environment\\SoftWare\\OpenIDEA\\openidea.exe',
    ],
    [
      'D:\\Workspaces\\agent-learning\\agent-project',
      'D:\\Workspaces\\agent-learning\\agent-project',
    ],
    [
      'D:\\Environment\\SoftWare\\Vendors\\JetBrains\\OpenIDEA\\openidea.exe',
      'D:\\Environment\\…\\OpenIDEA\\openidea.exe',
    ],
    ['/opt/workspace/company/services/mcp-servers/docs/dist/index.js', '/opt/…/dist/index.js'],
    [
      '\\\\fileserver\\tools\\organization\\platform\\team\\mcp\\bin\\runner.exe',
      '\\\\fileserver\\tools\\organization\\…\\bin\\runner.exe',
    ],
    [
      'https://example.com/very/long/api/v1/mcp/streamable/endpoint/path',
      'https://example.com/very/long/api/v1/mcp/streamable/endpoint/path',
    ],
    [
      '@modelcontextprotocol/server-everything-very-long-package-name-12345',
      '@modelcontextprotocol/server-everything-very-long-package-name-12345',
    ],
    [
      '{"endpoint":"/api/v1/projects/alpha/tools/search/preview","limit":20}',
      '{"endpoint":"/api/v1/projects/alpha/tools/search/preview","limit":20}',
    ],
  ])('formats command chip display %j -> %j', (raw, expected) => {
    expect(formatCommandChipDisplay(raw)).toBe(expected);
  });
});

describe('CommandLineInput chip truncation and click-to-multiline', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    cleanupDom?.();
    cleanupDom = null;
  });

  it('avoids flex+truncate hard clip on cmd chip, aligns chip heights, and switches to multiline on cmd click', async () => {
    const longCmd = 'D:\\Environment\\SoftWare\\Vendors\\JetBrains\\OpenIDEA\\openidea.exe';
    const argPath = 'D:\\Workspaces\\agent-learning\\agent-project';
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(
        createElement(
          Provider,
          { delay: 0 },
          createElement(CommandLineInput, {
            label: '启动命令',
            command: longCmd,
            args: ['mcp', argPath],
            placeholder: 'npx -y @scope/mcp-server',
            onChange: () => {},
          }),
        ),
      );
      await Promise.resolve();
    });

    const cmdChip = host.findFirst((el) => el.getAttribute('data-command-chip') === 'cmd');
    const argChips = host.findAll((el) => el.getAttribute('data-command-chip') === 'arg');
    expect(cmdChip).not.toBeNull();
    expect(cmdChip?.tagName).toBe('BUTTON');
    // Outer flex container must not carry truncate directly; delegate truncation to inner span
    expect(cmdChip?.className.split(/\s+/)).not.toContain('truncate');
    expect(cmdChip?.className).toContain('max-w-full');
    expect(cmdChip?.className).toContain('min-h-[22px]');
    expect(cmdChip?.getAttribute('title')).toContain(longCmd);
    expect(cmdChip?.textContent).toBe('D:\\Environment\\…\\OpenIDEA\\openidea.exe');
    expect(cmdChip?.findFirst((el) => el.className.includes('truncate'))).not.toBeNull();

    expect(argChips).toHaveLength(2);
    expect(argChips[1].className).toContain('min-h-[22px]');
    expect(argChips[1].className).toContain('max-w-full');
    expect(argChips[1].textContent).toBe(argPath);
    expect(host.textContent).not.toContain('max-w-[14rem]');

    // Clicking the command chip switches directly into multiline edit mode
    await act(async () => {
      cmdChip?.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('可执行命令');
    expect(host.textContent).toContain('参数（每行一项）');

    await act(async () => {
      root.unmount();
    });
  });
});

describe('upstream-command smart paste recognition', () => {
  it.each([
    [
      '{"mcpServers":{"github":{"command":"npx","args":["-y","@modelcontextprotocol/server-github"]}}}',
      'json',
      'github',
    ],
    [
      '{"mcpServers":{"a":{"command":"npx","args":["-y","pkg-a"]},"b":{"url":"https://example.com/mcp"}}}',
      'json',
      'a',
    ],
    ['npx -y @modelcontextprotocol/server-github', 'command', 'github'],
    ['GITHUB_TOKEN=ghp_demo uvx mcp-server-fetch --port 8080', 'command', 'fetch'],
    ['$ node ./dist/my-custom/index.js --stdio', 'command', 'my-custom'],
    ['https://mcp.context7.com/mcp', 'url', 'context7'],
    ['https://example.com/v1/sse', 'url', 'example'],
    ['curl -H "Authorization: Bearer demo-tok" https://api.acme.dev/mcp', 'url', 'acme'],
  ])('recognizes smart paste payload %j', (raw, expectedKind, expectedName) => {
    const hit = parseSmartPasteInput(raw);
    expect(hit).not.toBeNull();
    expect(hit?.kind).toBe(expectedKind);
    if (hit?.kind === 'json') {
      expect(hit.candidate.suggestedName).toBe(expectedName);
    } else if (hit?.kind === 'command') {
      expect(hit.suggestedName).toBe(expectedName);
    } else if (hit?.kind === 'url') {
      expect(hit.suggestedName).toBe(expectedName);
    }
  });

  it('extracts leading env vars, curl headers, and SSE transport accurately', () => {
    const cmdHit = parseSmartPasteInput(
      'export API_KEY="secret-1"\nLOG_LEVEL=debug\nnpx -y @scope/demo-mcp --flag',
    );
    expect(cmdHit).toMatchObject({
      kind: 'command',
      command: 'npx',
      args: ['-y', '@scope/demo-mcp', '--flag'],
      env: { API_KEY: 'secret-1', LOG_LEVEL: 'debug' },
      suggestedName: 'demo',
    });

    const curlHit = parseSmartPasteInput(
      'curl -X POST -H "Authorization: Bearer tok_123" -H "X-Tenant: team-a" https://demo.example.com/sse',
    );
    expect(curlHit).toMatchObject({
      kind: 'url',
      transport: 'sse',
      url: 'https://demo.example.com/sse',
      headers: { Authorization: 'Bearer tok_123', 'X-Tenant': 'team-a' },
    });

    expect(parseSmartPasteInput('hello world plain sentence')).toBeNull();
    expect(parseSmartPasteInput('justaword')).toBeNull();
    expect(parseSmartPasteInput('   ')).toBeNull();
  });
});

describe('upstream-kv-field paste parsing & lossless secret masking', () => {
  it.each<[string, 'key' | 'value' | 'button', string, Array<[string, string]> | null]>([
    [
      'API_KEY=sk-1\nBASE_URL=https://a.test',
      'key',
      '',
      [
        ['API_KEY', 'sk-1'],
        ['BASE_URL', 'https://a.test'],
      ],
    ],
    [
      '{"Authorization":"Bearer tok","X-Env":"prod"}',
      'key',
      '',
      [
        ['Authorization', 'Bearer tok'],
        ['X-Env', 'prod'],
      ],
    ],
    ['{"a":"1"}', 'value', 'JSON_PAYLOAD', null],
    ['https://example.com?a=1&b=2', 'value', 'ENDPOINT', null],
    ['TOKEN=abc123', 'key', '', [['TOKEN', 'abc123']]],
    ['X-Api-Key: secret', 'button', '', [['X-Api-Key', 'secret']]],
  ])('parses KV paste %j on %s (rowKey=%j)', (raw, field, rowKey, expected) => {
    expect(parseKvPasteText(raw, field, rowKey)).toEqual(expected);
  });

  it('preserves untouched masked secrets losslessly and keeps env template refs plaintext', () => {
    const envRef = ['$', '{env:MY_KEY}'].join('');
    const plain = {
      API_KEY: 'sk-real-secret',
      REF_KEY: envRef,
      AUTH: 'Bearer tok-real',
    };
    const redacted = {
      API_KEY: REDACTED_MASK,
      REF_KEY: envRef,
      AUTH: `Bearer ${REDACTED_MASK}`,
    };

    expect(isTemplateVariableRef(envRef)).toBe(true);
    expect(isTemplateVariableRef('sk-real-secret')).toBe(false);

    const rows = kvMapToRows(plain, redacted);
    expect(
      rows.map((r) => ({ key: r.key, masked: r.maskedOriginal, disp: r.maskedDisplay })),
    ).toEqual([
      { key: 'API_KEY', masked: true, disp: REDACTED_MASK },
      { key: 'REF_KEY', masked: false, disp: undefined },
      { key: 'AUTH', masked: true, disp: `Bearer ${REDACTED_MASK}` },
    ]);

    // Adding a new row preserves untouched redacted rows 100% verbatim without writing back ••••••••
    const merged = mergeKvPasteIntoRows(rows, null, [['DEBUG', '1']]);
    const submitted = kvRowsToMap(merged, plain, redacted);
    expect(submitted.error).toBeNull();
    expect(submitted.map).toEqual({
      API_KEY: 'sk-real-secret',
      REF_KEY: envRef,
      AUTH: 'Bearer tok-real',
      DEBUG: '1',
    });

    // Restore original secret value even when draft contains the redacted placeholder
    const fromRedactedText = kvTextToRows(`API_KEY=${REDACTED_MASK}\nNEW_K=ok`, plain, redacted);
    expect(kvRowsToMap(fromRedactedText, plain, redacted).map).toEqual({
      API_KEY: 'sk-real-secret',
      NEW_K: 'ok',
    });

    // Empty and duplicate keys report explicit validation errors
    expect(kvRowsToMap([{ id: '1', key: '', value: 'orphan' }]).error).toContain('未填写键名');
    expect(
      kvRowsToMap([
        { id: '1', key: 'DUP', value: '1' },
        { id: '2', key: 'DUP', value: '2' },
      ]).error,
    ).toContain('重复键名');
  });
});
