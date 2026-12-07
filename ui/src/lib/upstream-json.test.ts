import { describe, expect, it } from 'vitest';
import {
  buildUpstreamDefinition,
  createDefaultUpstreamFormState,
  formStateFromDraft,
  parseComposeServices,
  validateManagedCoreFields,
} from '@/components/upstream-sheet-model';
import {
  formatUpstreamJsonOnPaste,
  normalizeUpstreamIconValue,
  parseSingleUpstreamJson,
  resolveCandidateServiceName,
  serializeUpstreamToJson,
  syncServiceIconInJson,
  syncServiceNameInJson,
  validateUpstreamIconSlug,
  validateUpstreamSlug,
} from './upstream-json';

function parseSingleOk(payload: unknown) {
  const res = parseSingleUpstreamJson(JSON.stringify(payload));
  expect(res.kind).toBe('single');
  if (res.kind !== 'single') throw new Error('expected single');
  return res.item;
}

describe('upstream-json', () => {
  it.each([
    ['', '请填写服务名称'],
    ['   ', '请填写服务名称'],
    ['a'.repeat(17), '服务名称长度须在 1 到 16 个字符之间'],
    ['-github', '服务名称不能以连字符开头或结尾'],
    ['github-', '服务名称不能以连字符开头或结尾'],
    ['GitHub_1', '服务名称仅支持小写字母、数字和连字符'],
    ['中文服务', '服务名称仅支持小写字母、数字和连字符'],
    ['zevan', '服务名称不能使用保留名称 zevan'],
    ['github-mcp-2', null],
  ])('validates service slug %j -> %j', (slug, expected) => {
    expect(validateUpstreamSlug(slug)).toBe(expected);
  });

  it('extracts name from bare service objects and wrapper keys', () => {
    const bareWithName = parseSingleOk({
      name: 'Remote_Docs',
      url: 'https://example.com/mcp',
      headers: { 'X-Client': 'demo' },
    });
    expect(bareWithName.rawName).toBe('Remote_Docs');
    expect(bareWithName.suggestedName).toBe('remote-docs');
    expect(resolveCandidateServiceName(bareWithName)).toBe('remote-docs');
    expect(bareWithName.draft.transport).toBe('http');
    expect(bareWithName.draft.url).toBe('https://example.com/mcp');
    expect(bareWithName.fieldError).toBeNull();

    const bareNonAscii = parseSingleOk({ name: '中文服务', command: 'npx' });
    expect(bareNonAscii.rawName).toBe('中文服务');
    expect(bareNonAscii.suggestedName).toBeNull();
    expect(resolveCandidateServiceName(bareNonAscii)).toBe('中文服务');

    const bareWithoutName = parseSingleOk({ name: '   ', command: 'npx' });
    expect(bareWithoutName.rawName).toBeNull();
    expect(bareWithoutName.suggestedName).toBeNull();
    expect(resolveCandidateServiceName(bareWithoutName)).toBeNull();
  });

  it('formats valid JSON with comments and trailing commas on paste', () => {
    const res = formatUpstreamJsonOnPaste(`{
      // 注释内容
      "mcpServers": {
        "My_Server": {
          "command": "npx",
          "args": ["-y", "@example/mcp",],
        },
      },
    }`);
    expect(res.formatted).toBe(true);
    expect(res.resolvedName).toBe('my-server');
    expect(res.parsed.kind).toBe('single');
    expect(res.text).toBe(
      JSON.stringify(
        { mcpServers: { My_Server: { command: 'npx', args: ['-y', '@example/mcp'] } } },
        null,
        2,
      ),
    );
  });

  it('preserves raw text and surfaces error on invalid paste payloads', () => {
    const syntaxBroken = '{"mcpServers": {"gh": {"command": }}}';
    const syntaxRes = formatUpstreamJsonOnPaste(syntaxBroken);
    expect(syntaxRes.formatted).toBe(false);
    expect(syntaxRes.text).toBe(syntaxBroken);
    expect(syntaxRes.resolvedName).toBeNull();
    expect(syntaxRes.parsed.kind).toBe('error');
    if (syntaxRes.parsed.kind === 'error')
      expect(syntaxRes.parsed.error).toContain('JSON 语法错误');

    const nonObjectRoot = '["not-an-object"]';
    const rootRes = formatUpstreamJsonOnPaste(nonObjectRoot);
    expect(rootRes.formatted).toBe(false);
    expect(rootRes.text).toBe(nonObjectRoot);
    expect(rootRes.parsed).toEqual({ kind: 'error', error: '根节点必须为 JSON 对象' });

    const missingEndpoint = '{"mcpServers":{"gh":{"args":["-y"]}}}';
    const fieldRes = formatUpstreamJsonOnPaste(missingEndpoint);
    expect(fieldRes.formatted).toBe(false);
    expect(fieldRes.text).toBe(missingEndpoint);
    expect(fieldRes.resolvedName).toBeNull();
    expect(fieldRes.parsed.kind).toBe('single');
    if (fieldRes.parsed.kind === 'single')
      expect(fieldRes.parsed.item.fieldError).toContain('缺少必填字段');
  });

  it.each([
    [
      '{"mcpServers":{"filesystem":{"command":"npx","args":["-y","fs"]}}}',
      'custom-fs',
      { mcpServers: { 'custom-fs': { command: 'npx', args: ['-y', 'fs'] } } },
    ],
    [
      '{"name":"old-bare","url":"https://example.com/mcp","headers":{"X-Mode":"test"}}',
      'pinned-api',
      { name: 'pinned-api', url: 'https://example.com/mcp', headers: { 'X-Mode': 'test' } },
    ],
    [
      '{"command":"uvx","args":["mcp-demo"]}',
      'my-uvx',
      { name: 'my-uvx', command: 'uvx', args: ['mcp-demo'] },
    ],
  ])('gives pinned overrideName=%s priority over pasted JSON', (raw, overrideName, expectedObj) => {
    const res = formatUpstreamJsonOnPaste(raw, { overrideName });
    expect(res.formatted).toBe(true);
    expect(res.resolvedName).toBe(overrideName);
    expect(res.parsed.kind).toBe('single');
    if (res.parsed.kind === 'single') {
      expect(res.parsed.item.rawName).toBe(overrideName);
    }
    expect(JSON.parse(res.text)).toEqual(expectedObj);
  });

  it.each([
    [
      {
        theme: 'dark',
        mcpServers: {
          old: { command: 'npx', args: ['-y', 'pkg'], env: { DEMO: '1' }, extraFlag: true },
        },
      },
      'renamed',
      {
        theme: 'dark',
        mcpServers: {
          renamed: { command: 'npx', args: ['-y', 'pkg'], env: { DEMO: '1' }, extraFlag: true },
        },
      },
    ],
    [
      { mcp: { version: 2, servers: { old: { type: 'http', url: 'https://example.com/mcp' } } } },
      'docs',
      { mcp: { version: 2, servers: { docs: { type: 'http', url: 'https://example.com/mcp' } } } },
    ],
    [
      { legacy: { command: 'node', args: ['server.js'], cwd: '/tmp/demo' } },
      'modern',
      { modern: { command: 'node', args: ['server.js'], cwd: '/tmp/demo' } },
    ],
    [
      { name: 'alpha', command: 'npx', args: ['-y', 'tool'], customMeta: 'keep' },
      'beta',
      { name: 'beta', command: 'npx', args: ['-y', 'tool'], customMeta: 'keep' },
    ],
    [
      { url: 'https://example.com/sse', headers: { Accept: 'text/event-stream' } },
      'stream',
      { name: 'stream', url: 'https://example.com/sse', headers: { Accept: 'text/event-stream' } },
    ],
  ])('syncs service name -> %s without dropping fields', (input, nextName, expected) => {
    expect(JSON.parse(syncServiceNameInJson(JSON.stringify(input), nextName))).toEqual(expected);
  });

  it('keeps JSON unchanged when syncing name with blank, invalid, or multi-service inputs', () => {
    const valid = JSON.stringify({ mcpServers: { a: { command: 'npx' } } });
    const multi = JSON.stringify({ mcpServers: { a: { command: 'npx' }, b: { command: 'uvx' } } });
    expect(syncServiceNameInJson(valid, '')).toBe(valid);
    expect(syncServiceNameInJson(valid, '   ')).toBe(valid);
    expect(syncServiceNameInJson('{ invalid', 'renamed')).toBe('{ invalid');
    expect(syncServiceNameInJson(multi, 'renamed')).toBe(multi);
  });

  it('syncs service icon across wrapper, single-layer, bare, and multi-selected JSON', () => {
    const baseObj = {
      theme: 'dark',
      mcpServers: { pg: { command: 'npx', args: ['-y', '@example/pg-mcp'], extraFlag: true } },
    };
    const mcpServersJson = JSON.stringify(baseObj, null, 2);

    const withIcon = syncServiceIconInJson(mcpServersJson, 'DB');
    expect(JSON.parse(withIcon)).toEqual({
      theme: 'dark',
      mcpServers: {
        pg: { icon: 'db', command: 'npx', args: ['-y', '@example/pg-mcp'], extraFlag: true },
      },
    });
    expect(syncServiceIconInJson(withIcon, 'db')).toBe(withIcon);
    expect(JSON.parse(syncServiceIconInJson(withIcon, undefined))).toEqual(baseObj);
    expect(JSON.parse(syncServiceIconInJson(withIcon, 'bridge'))).toEqual(baseObj);
    expect(syncServiceIconInJson(mcpServersJson, 'protocol-bridge')).toBe(mcpServersJson);

    const iconCases: Array<[unknown, string, unknown, string?]> = [
      [
        {
          mcp: { version: 2, servers: { docs: { type: 'http', url: 'https://example.com/mcp' } } },
        },
        'book',
        {
          mcp: {
            version: 2,
            servers: { docs: { icon: 'book', type: 'http', url: 'https://example.com/mcp' } },
          },
        },
      ],
      [
        { legacy: { command: 'node', args: ['server.js'] } },
        'terminal',
        { legacy: { icon: 'terminal', command: 'node', args: ['server.js'] } },
      ],
      [
        { name: 'alpha', command: 'npx', args: ['-y', 'tool'] },
        'spark',
        { name: 'alpha', icon: 'spark', command: 'npx', args: ['-y', 'tool'] },
      ],
      [
        { mcpServers: { a: { command: 'npx' }, b: { command: 'uvx' } } },
        'bolt',
        { mcpServers: { a: { command: 'npx' }, b: { icon: 'bolt', command: 'uvx' } } },
        'b',
      ],
    ];
    for (const [input, icon, expected, target] of iconCases) {
      expect(JSON.parse(syncServiceIconInJson(JSON.stringify(input), icon, target))).toEqual(
        expected,
      );
    }

    const multiJson = JSON.stringify({
      mcpServers: { a: { command: 'npx' }, b: { command: 'uvx' } },
    });
    expect(syncServiceIconInJson(multiJson, 'bolt')).toBe(multiJson);
    expect(syncServiceIconInJson('', 'db')).toBe('');
    expect(syncServiceIconInJson('{ invalid', 'db')).toBe('{ invalid');
  });

  it('validates icon field in JSON mode and preserves valid out-of-catalog slugs', () => {
    for (const ok of [undefined, 'bridge', 'BRIDGE', 'Protocol-Bridge', 'custom-plugin-01']) {
      expect(validateUpstreamIconSlug(ok)).toBeNull();
    }
    expect(validateUpstreamIconSlug(123)).toBe('字段 "icon" 必须为字符串');
    expect(validateUpstreamIconSlug('-bad')).toContain('连字符');
    expect(validateUpstreamIconSlug('Bad_Icon')).toContain('小写字母');
    expect(validateUpstreamIconSlug('a'.repeat(33))).toContain('1 到 32');

    expect(normalizeUpstreamIconValue('custom-plugin-01')).toBe('custom-plugin-01');
    expect(normalizeUpstreamIconValue('BRIDGE')).toBeUndefined();
    expect(normalizeUpstreamIconValue('Protocol-Bridge')).toBeUndefined();

    const customSlug = parseSingleOk({
      mcpServers: { demo: { icon: 'custom-plugin-01', command: 'npx', args: ['-y', 'demo'] } },
    });
    expect(customSlug.fieldError).toBeNull();
    expect(customSlug.draft.icon).toBe('custom-plugin-01');

    expect(parseSingleOk({ mcpServers: { demo: { icon: 42, command: 'npx' } } }).fieldError).toBe(
      '字段 "icon" 必须为字符串',
    );
    expect(
      parseSingleOk({ mcpServers: { demo: { icon: 'Invalid_Slug', command: 'npx' } } }).fieldError,
    ).toContain('小写字母');

    const serialized = JSON.parse(
      serializeUpstreamToJson('demo', { icon: 'BRIDGE', transport: 'stdio', command: 'npx' }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(serialized.mcpServers.demo?.icon).toBeUndefined();
  });

  it.each([
    [
      {
        type: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        managed: { enabled: true, runtime: 'node', command: 'node', args: '--port 8080' },
      },
      '字段 "managed.args" 必须为字符串数组',
    ],
    [
      {
        type: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        managed: { enabled: true, runtime: 'binary', command: './server', env: ['A=1'] },
      },
      '字段 "managed.env" 必须为 JSON 对象',
    ],
    [{ command: 'npx', args: ['-y', 'demo'], sleepPolicy: 'never_sleep' }, 'never_sleep'],
    [{ command: 'npx', sleepPolicy: 123 }, 'sleepPolicy'],
    [
      {
        type: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        managed: {
          enabled: true,
          runtime: 'docker',
          docker: { mode: 'managed', image: 'ghcr.io/demo/mcp:latest', ports: '8080:8080' },
        },
      },
      '字段 "managed.docker.ports" 必须为字符串数组',
    ],
    [
      {
        type: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        managed: {
          enabled: true,
          runtime: 'docker',
          docker: { mode: 'managed', image: 'ghcr.io/demo/mcp:latest', networkMode: ['bridge'] },
        },
      },
      '字段 "managed.docker.networkMode" 必须为字符串',
    ],
  ])(
    'reports explicit field error for invalid managed/sleepPolicy payload (P2-01)',
    (def, expectedFragment) => {
      const item = parseSingleOk({ mcpServers: { demo: def } });
      expect(item.fieldError).toContain(expectedFragment);
    },
  );

  it('parses and serializes managed.docker.networkMode and extraArgs cleanly (P0-04)', () => {
    const item = parseSingleOk({
      mcpServers: {
        docsvc: {
          type: 'http',
          url: 'http://127.0.0.1:3000/mcp',
          managed: {
            enabled: true,
            runtime: 'docker',
            docker: {
              mode: 'managed',
              image: 'ghcr.io/demo/mcp:latest',
              networkMode: 'bridge',
              ports: ['127.0.0.1:3000:3000'],
              extraArgs: ['--port', '3000'],
            },
          },
        },
      },
    });
    expect(item.fieldError).toBeNull();
    expect(item.draft.managed?.docker?.networkMode).toBe('bridge');
    expect(item.draft.managed?.docker?.extraArgs).toEqual(['--port', '3000']);

    const serialized = JSON.parse(
      serializeUpstreamToJson('docsvc', {
        transport: 'http',
        url: 'http://127.0.0.1:3000/mcp',
        managed: {
          enabled: true,
          runtime: 'docker',
          docker: {
            mode: 'managed',
            image: 'ghcr.io/demo/mcp:latest',
            networkMode: 'host',
            extraArgs: ['--port', '3000'],
          },
        },
      }),
    ) as {
      mcpServers: {
        docsvc: { managed?: { docker?: { networkMode?: string; extraArgs?: string[] } } };
      };
    };
    expect(serialized.mcpServers.docsvc.managed?.docker?.networkMode).toBe('host');
    expect(serialized.mcpServers.docsvc.managed?.docker?.extraArgs).toEqual(['--port', '3000']);
  });

  it('roundtrips Docker Compose fields losslessly between form model and JSON and validates required files', () => {
    expect(parseComposeServices('api, worker  redis,api')).toEqual(['api', 'worker', 'redis']);

    const emptyCompose = {
      ...createDefaultUpstreamFormState(),
      transport: 'http' as const,
      url: 'http://127.0.0.1:18080/mcp',
      managedEnabled: true,
      managedRuntime: 'docker' as const,
      managedDockerMode: 'compose' as const,
    };
    expect(validateManagedCoreFields(emptyCompose)).toEqual({
      managedDockerComposeFiles: '请至少填写一个 Compose 编排文件路径',
    });

    const filled = {
      ...emptyCompose,
      managedDockerComposeFilesText:
        'D:/Services/demo/compose.yml\nD:/Services/demo/compose.override.yml',
      managedDockerComposeProject: 'demo-stack',
      managedDockerComposeEnvFile: 'D:/Services/demo/.env.local',
      managedDockerComposeServicesText: 'mcp, worker',
      managedStartTimeoutSec: '60',
    };
    expect(validateManagedCoreFields(filled)).toBeNull();

    const def = buildUpstreamDefinition(filled, { env: {}, headers: {}, managedEnv: {} });
    expect(def.managed?.env).toEqual({});
    expect(def.managed?.docker).toEqual({
      mode: 'compose',
      composeFiles: ['D:/Services/demo/compose.yml', 'D:/Services/demo/compose.override.yml'],
      composeProject: 'demo-stack',
      composeEnvFile: 'D:/Services/demo/.env.local',
      composeServices: ['mcp', 'worker'],
    });

    const jsonText = serializeUpstreamToJson('demo-compose', def);
    const parsed = parseSingleUpstreamJson(jsonText, null);
    expect(parsed.kind).toBe('single');
    if (parsed.kind !== 'single') return;
    expect(parsed.item.fieldError).toBeNull();
    const rehydrated = formStateFromDraft(parsed.item.draft);
    expect(rehydrated.managedDockerMode).toBe('compose');
    expect(rehydrated.managedDockerComposeFilesText).toBe(filled.managedDockerComposeFilesText);
    expect(rehydrated.managedDockerComposeProject).toBe('demo-stack');
    expect(rehydrated.managedDockerComposeEnvFile).toBe('D:/Services/demo/.env.local');
    expect(rehydrated.managedDockerComposeServicesText).toBe('mcp worker');
    expect(rehydrated.managedStartTimeoutSec).toBe('60');
  });
});
