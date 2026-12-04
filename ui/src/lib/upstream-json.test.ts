import { describe, expect, it } from 'vitest';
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

describe('upstream-json', () => {
  it('validates service names with unified 服务名称 messages', () => {
    expect(validateUpstreamSlug('')).toBe('请填写服务名称');
    expect(validateUpstreamSlug('   ')).toBe('请填写服务名称');
    expect(validateUpstreamSlug('a'.repeat(17))).toBe('服务名称长度须在 1 到 16 个字符之间');
    expect(validateUpstreamSlug('-github')).toBe('服务名称不能以连字符开头或结尾');
    expect(validateUpstreamSlug('github-')).toBe('服务名称不能以连字符开头或结尾');
    expect(validateUpstreamSlug('GitHub_1')).toBe('服务名称仅支持小写字母、数字和连字符');
    expect(validateUpstreamSlug('中文服务')).toBe('服务名称仅支持小写字母、数字和连字符');
    expect(validateUpstreamSlug('github-mcp-2')).toBeNull();
  });

  it('extracts name from bare service objects and wrapper keys', () => {
    const bareWithName = parseSingleUpstreamJson(
      JSON.stringify({
        name: 'Remote_Docs',
        url: 'https://example.com/mcp',
        headers: { 'X-Client': 'demo' },
      }),
    );
    expect(bareWithName.kind).toBe('single');
    if (bareWithName.kind === 'single') {
      expect(bareWithName.item.rawName).toBe('Remote_Docs');
      expect(bareWithName.item.suggestedName).toBe('remote-docs');
      expect(resolveCandidateServiceName(bareWithName.item)).toBe('remote-docs');
      expect(bareWithName.item.draft.transport).toBe('http');
      expect(bareWithName.item.draft.url).toBe('https://example.com/mcp');
      expect(bareWithName.item.fieldError).toBeNull();
    }

    const bareNonAscii = parseSingleUpstreamJson(
      JSON.stringify({
        name: '中文服务',
        command: 'npx',
      }),
    );
    expect(bareNonAscii.kind).toBe('single');
    if (bareNonAscii.kind === 'single') {
      expect(bareNonAscii.item.rawName).toBe('中文服务');
      expect(bareNonAscii.item.suggestedName).toBeNull();
      expect(resolveCandidateServiceName(bareNonAscii.item)).toBe('中文服务');
    }

    const bareWithoutName = parseSingleUpstreamJson(
      JSON.stringify({
        name: '   ',
        command: 'npx',
      }),
    );
    expect(bareWithoutName.kind).toBe('single');
    if (bareWithoutName.kind === 'single') {
      expect(bareWithoutName.item.rawName).toBeNull();
      expect(bareWithoutName.item.suggestedName).toBeNull();
      expect(resolveCandidateServiceName(bareWithoutName.item)).toBeNull();
    }
  });

  it('formats valid JSON with comments and trailing commas on paste', () => {
    const rawWithComments = `{
      // 注释内容
      "mcpServers": {
        "My_Server": {
          "command": "npx",
          "args": ["-y", "@example/mcp",],
        },
      },
    }`;
    const res = formatUpstreamJsonOnPaste(rawWithComments);

    expect(res.formatted).toBe(true);
    expect(res.resolvedName).toBe('my-server');
    expect(res.parsed.kind).toBe('single');
    expect(res.text).toBe(
      JSON.stringify(
        {
          mcpServers: {
            My_Server: {
              command: 'npx',
              args: ['-y', '@example/mcp'],
            },
          },
        },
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
    if (syntaxRes.parsed.kind === 'error') {
      expect(syntaxRes.parsed.error).toContain('JSON 语法错误');
    }

    const nonObjectRoot = '["not-an-object"]';
    const rootRes = formatUpstreamJsonOnPaste(nonObjectRoot);
    expect(rootRes.formatted).toBe(false);
    expect(rootRes.text).toBe(nonObjectRoot);
    expect(rootRes.parsed).toEqual({
      kind: 'error',
      error: '根节点必须为 JSON 对象',
    });

    const missingEndpoint = '{"mcpServers":{"gh":{"args":["-y"]}}}';
    const fieldRes = formatUpstreamJsonOnPaste(missingEndpoint);
    expect(fieldRes.formatted).toBe(false);
    expect(fieldRes.text).toBe(missingEndpoint);
    expect(fieldRes.resolvedName).toBeNull();
    expect(fieldRes.parsed.kind).toBe('single');
    if (fieldRes.parsed.kind === 'single') {
      expect(fieldRes.parsed.item.fieldError).toContain('缺少必填字段');
    }
  });

  it('gives pinned form name priority over pasted JSON service name', () => {
    const wrappedRes = formatUpstreamJsonOnPaste(
      '{"mcpServers":{"filesystem":{"command":"npx","args":["-y","fs"]}}}',
      { overrideName: 'custom-fs' },
    );
    expect(wrappedRes.formatted).toBe(true);
    expect(wrappedRes.resolvedName).toBe('custom-fs');
    expect(wrappedRes.parsed.kind).toBe('single');
    if (wrappedRes.parsed.kind === 'single') {
      expect(wrappedRes.parsed.item.rawName).toBe('custom-fs');
      expect(wrappedRes.parsed.item.draft.command).toBe('npx');
      expect(wrappedRes.parsed.item.draft.argsText).toBe('-y\nfs');
    }
    expect(JSON.parse(wrappedRes.text)).toEqual({
      mcpServers: {
        'custom-fs': {
          command: 'npx',
          args: ['-y', 'fs'],
        },
      },
    });

    const bareRes = formatUpstreamJsonOnPaste(
      '{"name":"old-bare","url":"https://example.com/mcp","headers":{"X-Mode":"test"}}',
      { overrideName: 'pinned-api' },
    );
    expect(bareRes.formatted).toBe(true);
    expect(bareRes.resolvedName).toBe('pinned-api');
    expect(JSON.parse(bareRes.text)).toEqual({
      name: 'pinned-api',
      url: 'https://example.com/mcp',
      headers: { 'X-Mode': 'test' },
    });

    const bareNoNameRes = formatUpstreamJsonOnPaste('{"command":"uvx","args":["mcp-demo"]}', {
      overrideName: 'my-uvx',
    });
    expect(bareNoNameRes.formatted).toBe(true);
    expect(bareNoNameRes.resolvedName).toBe('my-uvx');
    expect(JSON.parse(bareNoNameRes.text)).toEqual({
      name: 'my-uvx',
      command: 'uvx',
      args: ['mcp-demo'],
    });
  });

  it('syncs service name across wrapper, single-layer, and bare JSON without dropping fields', () => {
    const mcpServersJson = JSON.stringify(
      {
        theme: 'dark',
        mcpServers: {
          old: {
            command: 'npx',
            args: ['-y', 'pkg'],
            env: { DEMO: '1' },
            extraFlag: true,
          },
        },
      },
      null,
      2,
    );
    expect(JSON.parse(syncServiceNameInJson(mcpServersJson, 'renamed'))).toEqual({
      theme: 'dark',
      mcpServers: {
        renamed: {
          command: 'npx',
          args: ['-y', 'pkg'],
          env: { DEMO: '1' },
          extraFlag: true,
        },
      },
    });

    const nestedMcpJson = JSON.stringify({
      mcp: {
        version: 2,
        servers: {
          old: {
            type: 'http',
            url: 'https://example.com/mcp',
          },
        },
      },
    });
    expect(JSON.parse(syncServiceNameInJson(nestedMcpJson, 'docs'))).toEqual({
      mcp: {
        version: 2,
        servers: {
          docs: {
            type: 'http',
            url: 'https://example.com/mcp',
          },
        },
      },
    });

    const singleLayerJson = JSON.stringify({
      legacy: {
        command: 'node',
        args: ['server.js'],
        cwd: '/tmp/demo',
      },
    });
    expect(JSON.parse(syncServiceNameInJson(singleLayerJson, 'modern'))).toEqual({
      modern: {
        command: 'node',
        args: ['server.js'],
        cwd: '/tmp/demo',
      },
    });

    const bareWithName = JSON.stringify({
      name: 'alpha',
      command: 'npx',
      args: ['-y', 'tool'],
      customMeta: 'keep',
    });
    expect(JSON.parse(syncServiceNameInJson(bareWithName, 'beta'))).toEqual({
      name: 'beta',
      command: 'npx',
      args: ['-y', 'tool'],
      customMeta: 'keep',
    });

    const bareWithoutName = JSON.stringify({
      url: 'https://example.com/sse',
      headers: { Accept: 'text/event-stream' },
    });
    expect(JSON.parse(syncServiceNameInJson(bareWithoutName, 'stream'))).toEqual({
      name: 'stream',
      url: 'https://example.com/sse',
      headers: { Accept: 'text/event-stream' },
    });

    // 清空名称或遇到非法/多服务 JSON 时保持原样
    expect(syncServiceNameInJson(mcpServersJson, '')).toBe(mcpServersJson);
    expect(syncServiceNameInJson(mcpServersJson, '   ')).toBe(mcpServersJson);
    expect(syncServiceNameInJson('{ invalid', 'renamed')).toBe('{ invalid');

    const multiJson = JSON.stringify({
      mcpServers: {
        a: { command: 'npx' },
        b: { command: 'uvx' },
      },
    });
    expect(syncServiceNameInJson(multiJson, 'renamed')).toBe(multiJson);
  });

  it('syncs service icon across wrapper, single-layer, bare, and multi-selected JSON', () => {
    const mcpServersJson = JSON.stringify(
      {
        theme: 'dark',
        mcpServers: {
          pg: {
            command: 'npx',
            args: ['-y', '@example/pg-mcp'],
            extraFlag: true,
          },
        },
      },
      null,
      2,
    );

    // 写入自定义图标并保留其余字段
    const withIcon = syncServiceIconInJson(mcpServersJson, 'DB');
    expect(JSON.parse(withIcon)).toEqual({
      theme: 'dark',
      mcpServers: {
        pg: {
          icon: 'db',
          command: 'npx',
          args: ['-y', '@example/pg-mcp'],
          extraFlag: true,
        },
      },
    });

    // 重复写入相同图标时保持原串不变
    expect(syncServiceIconInJson(withIcon, 'db')).toBe(withIcon);

    // 恢复默认图标时移除 icon 字段
    expect(JSON.parse(syncServiceIconInJson(withIcon, undefined))).toEqual({
      theme: 'dark',
      mcpServers: {
        pg: {
          command: 'npx',
          args: ['-y', '@example/pg-mcp'],
          extraFlag: true,
        },
      },
    });
    expect(JSON.parse(syncServiceIconInJson(withIcon, 'bridge'))).toEqual({
      theme: 'dark',
      mcpServers: {
        pg: {
          command: 'npx',
          args: ['-y', '@example/pg-mcp'],
          extraFlag: true,
        },
      },
    });
    expect(syncServiceIconInJson(mcpServersJson, 'protocol-bridge')).toBe(mcpServersJson);

    // 嵌套 mcp.servers 包裹结构
    const nestedMcpJson = JSON.stringify({
      mcp: {
        version: 2,
        servers: {
          docs: {
            type: 'http',
            url: 'https://example.com/mcp',
          },
        },
      },
    });
    expect(JSON.parse(syncServiceIconInJson(nestedMcpJson, 'book'))).toEqual({
      mcp: {
        version: 2,
        servers: {
          docs: {
            icon: 'book',
            type: 'http',
            url: 'https://example.com/mcp',
          },
        },
      },
    });

    // 单层带名对象
    const singleLayerJson = JSON.stringify({
      legacy: {
        command: 'node',
        args: ['server.js'],
      },
    });
    expect(JSON.parse(syncServiceIconInJson(singleLayerJson, 'terminal'))).toEqual({
      legacy: {
        icon: 'terminal',
        command: 'node',
        args: ['server.js'],
      },
    });

    // 顶层裸服务对象
    const bareWithName = JSON.stringify({
      name: 'alpha',
      command: 'npx',
      args: ['-y', 'tool'],
    });
    expect(JSON.parse(syncServiceIconInJson(bareWithName, 'spark'))).toEqual({
      name: 'alpha',
      icon: 'spark',
      command: 'npx',
      args: ['-y', 'tool'],
    });

    // 多服务 JSON 未选中候选时保持原样，选中候选时仅更新目标项
    const multiJson = JSON.stringify({
      mcpServers: {
        a: { command: 'npx' },
        b: { command: 'uvx' },
      },
    });
    expect(syncServiceIconInJson(multiJson, 'bolt')).toBe(multiJson);
    expect(JSON.parse(syncServiceIconInJson(multiJson, 'bolt', 'b'))).toEqual({
      mcpServers: {
        a: { command: 'npx' },
        b: { icon: 'bolt', command: 'uvx' },
      },
    });

    // 空串与非法 JSON 保持原样
    expect(syncServiceIconInJson('', 'db')).toBe('');
    expect(syncServiceIconInJson('{ invalid', 'db')).toBe('{ invalid');
  });

  it('validates icon field in JSON mode and preserves valid out-of-catalog slugs', () => {
    expect(validateUpstreamIconSlug(undefined)).toBeNull();
    expect(validateUpstreamIconSlug('bridge')).toBeNull();
    expect(validateUpstreamIconSlug('BRIDGE')).toBeNull();
    expect(validateUpstreamIconSlug('Protocol-Bridge')).toBeNull();
    expect(validateUpstreamIconSlug('custom-plugin-01')).toBeNull();
    expect(validateUpstreamIconSlug(123)).toBe('字段 "icon" 必须为字符串');
    expect(validateUpstreamIconSlug('-bad')).toContain('连字符');
    expect(validateUpstreamIconSlug('Bad_Icon')).toContain('小写字母');
    expect(validateUpstreamIconSlug('a'.repeat(33))).toContain('1 到 32');

    expect(normalizeUpstreamIconValue('custom-plugin-01')).toBe('custom-plugin-01');
    expect(normalizeUpstreamIconValue('BRIDGE')).toBeUndefined();
    expect(normalizeUpstreamIconValue('Protocol-Bridge')).toBeUndefined();

    // 目录外合法 slug 解析与序列化均保留
    const customSlug = parseSingleUpstreamJson(
      JSON.stringify({
        mcpServers: {
          demo: {
            icon: 'custom-plugin-01',
            command: 'npx',
            args: ['-y', 'demo'],
          },
        },
      }),
    );
    expect(customSlug.kind).toBe('single');
    if (customSlug.kind === 'single') {
      expect(customSlug.item.fieldError).toBeNull();
      expect(customSlug.item.draft.icon).toBe('custom-plugin-01');
    }

    // 非字符串与非法 slug 图标在 JSON 模式返回明确错误
    const nonStringIcon = parseSingleUpstreamJson(
      JSON.stringify({
        mcpServers: {
          demo: {
            icon: 42,
            command: 'npx',
          },
        },
      }),
    );
    expect(nonStringIcon.kind).toBe('single');
    if (nonStringIcon.kind === 'single') {
      expect(nonStringIcon.item.fieldError).toBe('字段 "icon" 必须为字符串');
    }

    const invalidSlugIcon = parseSingleUpstreamJson(
      JSON.stringify({
        mcpServers: {
          demo: {
            icon: 'Invalid_Slug',
            command: 'npx',
          },
        },
      }),
    );
    expect(invalidSlugIcon.kind).toBe('single');
    if (invalidSlugIcon.kind === 'single') {
      expect(invalidSlugIcon.item.fieldError).toContain('小写字母');
    }

    // 序列化省略大小写无关默认别名
    const serialized = JSON.parse(
      serializeUpstreamToJson('demo', {
        icon: 'BRIDGE',
        transport: 'stdio',
        command: 'npx',
      }),
    ) as { mcpServers: Record<string, { icon?: string }> };
    expect(serialized.mcpServers.demo?.icon).toBeUndefined();
  });
});
