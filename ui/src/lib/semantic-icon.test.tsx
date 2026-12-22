import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { McpSemanticIcon } from '@/components/semantic-icon-badge';
import { SkillIcon } from '@/components/skills/SkillIcon';
import {
  hashSemanticSeed,
  resolveMcpSemanticIcon,
  resolveSkillSemanticIcon,
} from '@/lib/semantic-icon';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

describe('semantic-icon functional-first classification and neutral porcelain tile', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  it('ships Scheme 1 white/dark theme-token icon tile CSS with disabled gray fade', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const lightBlock = css.match(/(?<!\.dark )\.zv-icon-tile\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const darkBlock = css.match(/\.dark \.zv-icon-tile\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const disabledBlock =
      css.match(/\.zv-icon-tile\[data-icon-disabled="true"\][\s\S]*?\{([\s\S]*?)\}/)?.[1] ?? '';

    expect(lightBlock).toContain('background-color: var(--zv-card-inner);');
    expect(lightBlock).toContain('background-image: none;');
    expect(lightBlock).toContain('color: var(--zv-icon-tile-fg);');
    expect(lightBlock).toContain('box-shadow: none;');
    expect(lightBlock).not.toContain('linear-gradient');

    expect(darkBlock).toContain('background-color: var(--zv-card-inner);');
    expect(darkBlock).toContain('background-image: none;');
    expect(darkBlock).toContain('color: var(--zv-icon-tile-fg);');
    expect(darkBlock).toContain('box-shadow: none;');
    expect(darkBlock).not.toContain('linear-gradient');

    expect(disabledBlock).toContain('color: #9ca3af;');

    expect(hashSemanticSeed('Alpha-Tool')).toBe(hashSemanticSeed('  alpha-tool  '));
  });

  it('prioritizes specific functional domains ahead of collaboration brand names like lark/feishu/dingtalk', () => {
    const brandedCases: ReadonlyArray<readonly [string, string]> = [
      ['lark-todo', 'todo'],
      ['dingtalk-approval-task', 'todo'],
      ['lark-contact', 'contact'],
      ['feishu-user-directory', 'contact'],
      ['lark-minutes', 'minutes'],
      ['feishu-voice-mic', 'minutes'],
      ['lark-calendar', 'calendar'],
      ['dingtalk-schedule', 'calendar'],
      ['lark-drive', 'drive'],
      ['feishu-folder-sync', 'drive'],
      ['lark-docs', 'doc'],
      ['lark-wiki', 'doc'],
      ['lark-sheets', 'sheet'],
      ['lark-bitable', 'sheet'],
      ['lark-slides', 'design'],
      ['lark-mail', 'mail'],
      ['lark-event-webhook', 'event'],
      ['slack-db-sql', 'database'],
      ['feishu-code-review', 'code'],
      ['lark-cloud-worker', 'cloud'],
      ['feishu-search-index', 'knowledge'],
      ['lark-auth-security', 'security'],
    ];

    for (const [name, expectedDomain] of brandedCases) {
      expect(resolveSkillSemanticIcon({ name }), name).toMatchObject({
        domain: expectedDomain,
        iconKey: expectedDomain,
        isFallback: false,
      });
    }

    // Pure collaboration/messaging tools fall back to collab only when no specific functional keyword matches
    expect(resolveSkillSemanticIcon({ name: 'lark-im' })).toMatchObject({
      domain: 'collab',
      iconKey: 'collab',
      isFallback: false,
    });
    expect(
      resolveMcpSemanticIcon({ name: 'feishu-notify', description: '飞书协作消息推送' }),
    ).toMatchObject({
      domain: 'collab',
      iconKey: 'collab',
      isFallback: false,
    });
  });

  it('classifies core skill and MCP domains and weights primary name/tags higher than secondary text', () => {
    expect(resolveSkillSemanticIcon({ name: 'workers-best-practices' })).toMatchObject({
      domain: 'cloud',
      iconKey: 'cloud',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'turnstile-spin' })).toMatchObject({
      domain: 'security',
      iconKey: 'security',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'web-perf' })).toMatchObject({
      domain: 'observability',
      iconKey: 'observability',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'qu-ai-wei' })).toMatchObject({
      domain: 'writing',
      iconKey: 'writing',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'zevan-code-review' })).toMatchObject({
      domain: 'code',
      iconKey: 'code',
      isFallback: false,
    });
    expect(resolveMcpSemanticIcon({ name: 'postgres-prod', transport: 'stdio' })).toMatchObject({
      domain: 'database',
      iconKey: 'database',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'cua-driver' })).toMatchObject({
      domain: 'browser',
      iconKey: 'browser',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'openviking-memory' })).toMatchObject({
      domain: 'knowledge',
      iconKey: 'knowledge',
      isFallback: false,
    });
    expect(resolveSkillSemanticIcon({ name: 'canva-brand-check' })).toMatchObject({
      domain: 'design',
      iconKey: 'design',
      isFallback: false,
    });

    const resolved = resolveSkillSemanticIcon({
      name: 'qu-ai-wei',
      tags: ['润色'],
      description: 'Review code and cloud docs before writing output',
    });
    expect(resolved.domain).toBe('writing');
  });

  it('matches Chinese domain keywords consistently across functional and fallback domains', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['待办审批清单', 'todo'],
      ['日历会议预约', 'calendar'],
      ['企业通讯录联系人', 'contact'],
      ['会议听记语音转写', 'minutes'],
      ['邮箱邮件收发', 'mail'],
      ['自动化事件触发', 'event'],
      ['多维表格同步', 'sheet'],
      ['网盘文件夹备份', 'drive'],
      ['接口鉴权助手', 'security'],
      ['链路监控告警', 'observability'],
      ['桌面自动化抓取', 'browser'],
      ['中文去 AI 味润色', 'writing'],
      ['知识库文档手册', 'doc'],
      ['本地记忆检索', 'knowledge'],
      ['数据库缓存查询', 'database'],
      ['幻灯片动效设计', 'design'],
      ['飞书消息通知', 'collab'],
      ['云端容器部署', 'cloud'],
      ['单测代码审查', 'code'],
    ];
    for (const [label, domain] of cases) {
      expect(resolveSkillSemanticIcon({ name: label }), label).toMatchObject({
        domain,
        iconKey: domain,
        isFallback: false,
      });
    }
  });

  it('falls back by MCP transport/docker and skill sparkle when unmatched', () => {
    expect(
      resolveMcpSemanticIcon({
        name: 'custom-box',
        command: 'docker',
        args: ['run', '-i', 'acme/tool'],
        transport: 'stdio',
      }),
    ).toMatchObject({
      domain: 'cloud',
      iconKey: 'cloud',
      isFallback: false,
    });

    expect(
      resolveMcpSemanticIcon({
        name: 'custom-endpoint',
        url: 'https://example.invalid/mcp',
        transport: 'http',
      }),
    ).toEqual({
      domain: null,
      iconKey: 'mcp-http',
      isFallback: true,
    });

    expect(
      resolveMcpSemanticIcon({
        name: 'custom-bin',
        command: 'node',
        transport: 'stdio',
      }),
    ).toEqual({
      domain: null,
      iconKey: 'mcp-stdio',
      isFallback: true,
    });

    expect(resolveSkillSemanticIcon({ name: 'my-custom-helper' })).toEqual({
      domain: null,
      iconKey: 'skill-sparkle',
      isFallback: true,
    });
  });

  it('renders neutral cool-gray porcelain tiles for repo-grouped SkillIcon and McpSemanticIcon while keeping ungrouped GitHub avatars', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        <div>
          <div data-case="ungrouped">
            <SkillIcon
              variant="card"
              active
              sourceUrl="https://github.com/cloudflare/skills"
              name="workers-best-practices"
            />
          </div>
          <div data-case="grouped">
            <SkillIcon
              variant="card"
              active
              inRepoGroup
              sourceUrl="https://github.com/larksuite/skills"
              name="lark-calendar"
            />
          </div>
          <div data-case="mcp">
            <McpSemanticIcon name="lark-todo" transport="stdio" />
          </div>
          <div data-case="mcp-disabled">
            <McpSemanticIcon name="lark-todo" transport="stdio" disabled />
          </div>
        </div>,
      );
    });

    const ungrouped = byAttr(host, 'data-case', 'ungrouped');
    const grouped = byAttr(host, 'data-case', 'grouped');
    const mcp = byAttr(host, 'data-case', 'mcp');
    const mcpDisabled = byAttr(host, 'data-case', 'mcp-disabled');
    if (!ungrouped || !grouped || !mcp || !mcpDisabled)
      throw new Error('Expected test wrappers to render');
    const ungroupedIcon = byAttr(ungrouped, 'data-skill-icon');
    const groupedIcon = byAttr(grouped, 'data-skill-icon');
    const mcpIcon = byAttr(mcp, 'data-mcp-semantic-icon');
    const mcpDisabledIcon = byAttr(mcpDisabled, 'data-mcp-semantic-icon');
    expect(ungroupedIcon?.getAttribute('data-skill-icon')).toBe('github');
    expect(ungroupedIcon?.getAttribute('data-skill-icon-owner')).toBe('cloudflare');
    expect(groupedIcon?.getAttribute('data-skill-icon')).toBe('semantic');
    expect(groupedIcon?.getAttribute('data-semantic-domain')).toBe('calendar');
    expect(groupedIcon?.className).toContain('zv-icon-tile');
    expect(groupedIcon?.className).toContain('rounded-[6px]');
    expect(groupedIcon?.className).toContain('size-[26px]');
    expect(groupedIcon?.getAttribute('data-icon-disabled')).toBeNull();
    expect(mcpIcon?.getAttribute('data-mcp-semantic-icon')).toBe('todo');
    expect(mcpIcon?.className).toContain('zv-icon-tile');
    expect(mcpIcon?.className).toContain('rounded-[6px]');
    expect(mcpIcon?.className).toContain('size-[26px]');
    expect(mcpIcon?.getAttribute('data-icon-disabled')).toBeNull();
    expect(mcpDisabledIcon?.getAttribute('data-icon-disabled')).toBe('true');
  });
});
