import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { UpstreamEndpointRuntimeBar } from '@/components/upstream-runtime-panel';
import {
  resolveIdleSleepSec,
  UpstreamSheet,
  validateIdleSleepMinutes,
} from '@/components/upstream-sheet';
import {
  resolveSleepSelectValue,
  SLEEP_SELECT_OPTIONS,
  TRANSPORT_OPTIONS,
  TransportSegmented,
} from '@/components/upstream-sheet-fields';
import type { UpstreamDetail } from '@/lib/api';
import * as api from '@/lib/api';
import { REDACTED_MASK } from '@/lib/redact';
import { ThemeProvider } from '@/lib/theme';
import { makeLifecycle } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    AppDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-app-drawer' }, children) : null,
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    cancelText = '取消',
    confirmText,
    onOpenChange,
    onConfirm,
  }: {
    open: boolean;
    title: ReactNode;
    cancelText?: string;
    confirmText: string;
    onOpenChange: (next: boolean) => void;
    onConfirm: () => void;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': 'mock-confirm-dialog' },
          createElement('span', null, title),
          createElement(
            'button',
            { type: 'button', onClick: () => onOpenChange(false) },
            cancelText,
          ),
          createElement('button', { type: 'button', onClick: () => onConfirm() }, confirmText),
        )
      : null,
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeEditDetail(
  transport: 'stdio' | 'http' | 'sse',
  options?: { managedEnabled?: boolean; withSecrets?: boolean; title?: string },
): UpstreamDetail {
  const managedEnabled = options?.managedEnabled ?? false;
  const withSecrets = options?.withSecrets ?? false;
  const envMap: Record<string, string> = withSecrets ? { API_KEY: 'sk-real-123' } : {};
  const headersMap: Record<string, string> = withSecrets
    ? { Authorization: 'Bearer tok-real' }
    : {};
  const redactedEnvMap: Record<string, string> = withSecrets ? { API_KEY: REDACTED_MASK } : {};
  const redactedHeadersMap: Record<string, string> = withSecrets
    ? { Authorization: `Bearer ${REDACTED_MASK}` }
    : {};
  const def =
    transport === 'stdio'
      ? {
          transport: 'stdio' as const,
          enabled: true,
          title: options?.title,
          command: 'npx',
          args: ['-y', '@example/mcp-demo'],
          env: envMap,
          sleepPolicy: 'on_demand' as const,
          idleSleepSec: 600,
        }
      : {
          transport,
          enabled: true,
          title: options?.title,
          url: 'http://127.0.0.1:18080/mcp',
          headers: headersMap,
          managed: managedEnabled
            ? {
                enabled: true,
                runtime: 'python' as const,
                command: 'uvx',
                args: ['mcp-demo'],
                env: {},
                startTimeoutSec: 30,
                stopGraceSec: 5,
                autoRestart: true,
                maxRestarts: 3,
              }
            : undefined,
        };
  const redactedDef =
    transport === 'stdio'
      ? { ...def, env: redactedEnvMap }
      : { ...def, headers: redactedHeadersMap };

  return {
    serviceId: 'global/demo-svc',
    scope: 'global',
    name: 'demo-svc',
    icon: null,
    revision: 'rev-1',
    status: 'running',
    health: 'ready',
    lifecycle: makeLifecycle({ managed: managedEnabled }),
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    failure: null,
    definition: def,
    redactedDefinition: redactedDef,
    catalogFetchedAt: null,
    instructions: null,
    instances: [],
    tools: [],
    whereUsed: { scope: 'global', configuredProjects: [], visibleAgents: [], actualCalls7d: [] },
    recentErrors: [],
  };
}

describe('upstream-sheet idle sleep validation & preset mapping', () => {
  it.each([
    ['', null, 600],
    ['   ', null, 600],
    ['1', null, 60],
    ['15', null, 900],
    ['1440', null, 86400],
  ])('accepts valid/empty idle sleep input %j', (raw, expectedErr, expectedSec) => {
    expect(validateIdleSleepMinutes(raw)).toBe(expectedErr);
    expect(resolveIdleSleepSec(raw)).toBe(expectedSec);
  });

  it.each([
    ['0', '1 到 1440'],
    ['-5', '1 到 1440'],
    ['1.5', '整数'],
    ['2000', '1 到 1440'],
    ['abc', '1 到 1440'],
  ])('rejects invalid idle sleep input %j with %s', (raw, fragment) => {
    expect(validateIdleSleepMinutes(raw)).toContain(fragment);
  });

  it.each<[Parameters<typeof resolveSleepSelectValue>, ReturnType<typeof resolveSleepSelectValue>]>(
    [
      [['on_demand', '5'], '5m'],
      [['on_demand', '10'], '10m'],
      [['on_demand', ''], '10m'],
      [['on_demand', '30'], '30m'],
      [['on_demand', '15'], 'custom'],
      [['on_demand', '10', true], 'custom'],
      [['always_on', '10'], 'always_on'],
      [['manual', '10'], 'manual'],
    ],
  )('maps sleep policy %j -> %s', (args, expected) => {
    expect(resolveSleepSelectValue(...args)).toBe(expected);
  });

  it('exposes exact concise sleep select labels', () => {
    expect(SLEEP_SELECT_OPTIONS.map((o) => o.label)).toEqual([
      '5 分钟',
      '10 分钟（默认）',
      '30 分钟',
      '常驻运行',
      '自定义…',
    ]);
  });
});

describe('upstream-sheet v2 drawer interactions & regression guards', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  function mockTokensAndMount() {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [
        {
          id: 'tok_cc',
          name: 'Claude Code',
          token: 'zv_ent_test',
          suffix: 'test',
          agent: null,
          clientKind: 'claude-code',
          color: 'indigo',
        },
      ],
    });
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    const onOpenChange = vi.fn();

    const renderSheet = (detail: UpstreamDetail | null, projects: string[] = []) =>
      act(async () => {
        root.render(
          createElement(
            ThemeProvider,
            null,
            createElement(
              Provider,
              { delay: 0 },
              createElement(UpstreamSheet, {
                open: true,
                onOpenChange,
                detail,
                projects,
                onSaved: () => {},
              }),
            ),
          ),
        );
        await Promise.resolve();
      });

    const unmount = () =>
      act(async () => {
        root.unmount();
        await Promise.resolve();
      });

    return { container, env, onOpenChange, renderSheet, unmount };
  }

  it('renders single-line compact 3-cell transport segmented control without subtitle clutter', () => {
    expect(TRANSPORT_OPTIONS).toEqual([
      { value: 'stdio', label: 'STDIO' },
      { value: 'http', label: 'Streamable HTTP' },
      { value: 'sse', label: 'SSE' },
    ]);
    const html = renderToStaticMarkup(
      createElement(TransportSegmented, { value: 'http', onChange: () => {} }),
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="通信协议"');
    expect(html).toContain('Streamable HTTP');
    expect(html).not.toContain('本机命令行');
    expect(html).not.toContain('本地 / 远端');
  });

  it('supports add mode controls, clean empty JSON without red error, managed 2-col layout, and icon-only visibility', async () => {
    const { container, env, onOpenChange, renderSheet, unmount } = mockTokensAndMount();
    await renderSheet(null, ['alpha']);

    // 顶栏：未选虚线图标占位、贴底线 Tab、智能粘贴按钮；主体含作用域/服务名行与按需显示别名按钮
    expect(
      container.findFirst((el) => el.getAttribute('data-upstream-icon-empty') === 'true'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'smart-paste-btn'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'add-scope-name-row'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'alias-field-row'),
    ).toBeNull();
    expect(container.findFirst((el) => el.getAttribute('placeholder') === 'my-mcp')).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('placeholder') === 'npx -y @scope/mcp-server'),
    ).not.toBeNull();
    expect(container.textContent).toContain('添加环境变量');

    // 未改动直接关闭秒关不弹确认弹窗
    const closeBtn = container.findFirst((el) => el.getAttribute('aria-label') === '关闭');
    act(() => {
      closeBtn?.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'mock-confirm-dialog'),
    ).toBeNull();

    // 空态切入 JSON Tab：保持干净空编辑器，不生成 example-server 或 url:"" 报错
    const jsonTab = container.findFirst(
      (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('JSON 配置'),
    );
    act(() => {
      jsonTab?.click();
    });
    const emptyJsonArea = container.findFirst((el) => el.tagName === 'TEXTAREA');
    expect(emptyJsonArea?.value).toBe('');
    expect(container.findFirst((el) => el.getAttribute('role') === 'alert')).toBeNull();
    const addToolbar = container.findFirst(
      (el) => el.getAttribute('data-testid') === 'json-add-toolbar',
    );
    for (const action of ['粘贴', '格式化', '示例', '清空']) {
      expect(addToolbar?.textContent).toContain(action);
    }

    // 切回表单 -> 切至 HTTP -> 开启托管，校验运行环境保留现网标签且仅存在唯一「高级设置」
    const formTab = container.findFirst(
      (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('表单配置'),
    );
    act(() => {
      formTab?.click();
    });
    const httpRadio = container.findFirst((el) => el.getAttribute('data-transport') === 'http');
    act(() => {
      httpRadio?.click();
    });
    const managedSwitch = container
      .findFirst((el) => el.getAttribute('data-testid') === 'remote-managed-toggle')
      ?.findFirst((el) => el.getAttribute('role') === 'switch');
    act(() => {
      managedSwitch?.click();
    });
    const managedPanel = container.findFirst(
      (el) => el.getAttribute('data-testid') === 'remote-managed-panel',
    );
    const scrollSpy = vi.fn();
    if (managedPanel) {
      (managedPanel as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;
    }
    act(() => {
      env.flushRaf(16);
    });
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'nearest' });
    for (const label of ['运行环境', '空闲休眠', '本地程序', 'Python', 'Node', 'Docker']) {
      expect(managedPanel?.textContent).toContain(label);
    }
    expect(managedPanel?.textContent).not.toContain('二进制');
    expect(container.textContent).toContain('高级设置');
    expect(container.textContent).not.toContain('高级参数');
    expect(container.textContent).not.toContain('高级选项');

    // 客户端可见范围切至「指定可见」后仅展示客户端图标按钮（无文字标签）
    const onlyRadio = container.findFirst(
      (el) => el.getAttribute('role') === 'radio' && el.textContent.includes('指定可见'),
    );
    act(() => {
      onlyRadio?.click();
    });
    const iconGrid = container.findFirst(
      (el) => el.getAttribute('data-testid') === 'visibility-client-icon-grid',
    );
    expect(iconGrid).not.toBeNull();
    const ccBtn = iconGrid?.findFirst((el) => el.getAttribute('data-client-id') === 'claude-code');
    expect(ccBtn?.getAttribute('aria-label')).toBe('Claude Code');
    expect(ccBtn?.textContent.trim()).toBe('');

    // 有未保存修改时（已切换至 HTTP + 托管），点击关闭弹出 ConfirmDialog，点继续编辑保留，点放弃修改关闭
    onOpenChange.mockClear();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'sheet-dirty-dot'),
    ).not.toBeNull();
    act(() => {
      closeBtn?.click();
    });
    const confirmDialog = container.findFirst(
      (el) => el.getAttribute('data-testid') === 'mock-confirm-dialog',
    );
    expect(confirmDialog?.textContent).toContain('放弃未保存的配置修改？');
    expect(onOpenChange).not.toHaveBeenCalled();

    const keepBtn = confirmDialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('继续编辑'),
    );
    act(() => {
      keepBtn?.click();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'mock-confirm-dialog'),
    ).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    act(() => {
      closeBtn?.click();
    });
    const discardBtn = container
      .findFirst((el) => el.getAttribute('data-testid') === 'mock-confirm-dialog')
      ?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('放弃修改'));
    act(() => {
      discardBtn?.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    await unmount();
  });

  it('streamlines edit mode header/form, unlocks empty KV, keeps transport visible, and removes misleading JSON notice', async () => {
    const { container, renderSheet, unmount } = mockTokensAndMount();
    await renderSheet(makeEditDetail('stdio', { withSecrets: false }));

    // 编辑态顶栏展示生效默认图标 + 右下角极小编辑角标；无智能粘贴、无重复作用域/服务名行
    expect(
      container.findFirst((el) => el.getAttribute('data-upstream-icon') === 'bridge'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-upstream-icon-edit-badge') === 'true'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-upstream-icon-empty') === 'true'),
    ).toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'smart-paste-btn'),
    ).toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'add-scope-name-row'),
    ).toBeNull();

    // 通信协议分段在编辑态保持直接展示，命令已自动拆出参数胶囊
    expect(
      container.findFirst(
        (el) =>
          el.getAttribute('role') === 'radiogroup' && el.getAttribute('aria-label') === '通信协议',
      ),
    ).not.toBeNull();
    const cmdChip = container.findFirst((el) => el.getAttribute('data-command-chip') === 'cmd');
    expect(cmdChip?.tagName).toBe('BUTTON');
    expect(cmdChip?.className).toContain('min-h-[22px]');
    expect(cmdChip?.className).toContain('max-w-full');
    expect(cmdChip?.className).not.toContain('max-w-[14rem]');
    const argChips = container.findAll((el) => el.getAttribute('data-command-chip') === 'arg');
    expect(argChips.map((el: MiniElement) => el.textContent)).toEqual(['-y', '@example/mcp-demo']);

    // 空环境变量在编辑态直接提供 + 添加环境变量，不再锁定为 (未配置)
    expect(container.textContent).toContain('添加环境变量');
    expect(container.textContent).not.toContain('(未配置)');
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'sheet-dirty-dot'),
    ).toBeNull();

    // 含凭据与已有别名的服务：别名自动展开，JSON 模式无误报“已修改草稿”
    await renderSheet(makeEditDetail('http', { withSecrets: true, title: '演示服务' }));
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'alias-field-row'),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'sheet-dirty-dot'),
    ).toBeNull();

    const jsonTab = container.findFirst(
      (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('JSON 配置'),
    );
    act(() => {
      jsonTab?.click();
    });
    const editToolbar = container.findFirst(
      (el) => el.getAttribute('data-testid') === 'json-edit-toolbar',
    );
    expect(editToolbar?.textContent).toContain('显示明文编辑');
    expect(editToolbar?.textContent).toContain('复制');
    expect(container.textContent).not.toContain('当前展示已修改草稿的脱敏预览');
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'json-masked-status')
        ?.textContent,
    ).toContain('凭据已脱敏（只读）');

    await unmount();
  });

  it('prevents 实例策略 label from wrapping and renders Compose summary in runtime bar', () => {
    const composeDetail = makeEditDetail('http', { managedEnabled: true });
    composeDetail.definition.managed = {
      enabled: true,
      runtime: 'docker',
      docker: {
        mode: 'compose',
        composeFiles: ['D:/Services/demo/compose.yml'],
        composeProject: 'demo-stack',
      },
    };
    composeDetail.lifecycle = makeLifecycle({
      managed: true,
      composeProject: 'demo-stack',
      composeContainerCount: 3,
      memoryBytes: 128 * 1024 * 1024,
    });
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(UpstreamEndpointRuntimeBar, {
          detail: composeDetail,
          maskedEndpoint: 'http://127.0.0.1:18080/mcp',
          plainEndpoint: 'http://127.0.0.1:18080/mcp',
          endpointRevealed: false,
          endpointCopied: false,
          currentLifecycleBusy: null,
          onToggleReveal: () => {},
          onCopyEndpoint: () => {},
          onLifecycleAction: () => {},
        }),
      ),
    );
    expect(html).toContain('shrink-0 whitespace-nowrap');
    expect(html).toContain('实例策略');
    expect(html).toContain('Docker Compose');
    expect(html).toContain('Compose · demo-stack (3 容器)');
  });

  it('supports 3-way Docker mode switch to Compose and default 60s timeout suggestion', async () => {
    const { container, renderSheet, unmount } = mockTokensAndMount();
    await renderSheet(null, []);

    // 切至 HTTP + 开启托管 + 选 Docker 后校验 3 项单选点与 Compose 表单
    act(() => {
      container.findFirst((el) => el.getAttribute('data-transport') === 'http')?.click();
    });
    act(() => {
      container
        .findFirst((el) => el.getAttribute('data-testid') === 'remote-managed-toggle')
        ?.findFirst((el) => el.getAttribute('role') === 'switch')
        ?.click();
    });
    act(() => {
      const panel = container.findFirst(
        (el) => el.getAttribute('data-testid') === 'remote-managed-panel',
      );
      panel?.findFirst((el) => el.getAttribute('role') === 'combobox')?.click();
    });
    act(() => {
      container
        .findAll((el) => el.getAttribute('role') === 'option')
        .find((el) => el.textContent.trim() === 'Docker')
        ?.click();
    });
    const modeGroup = container.findFirst(
      (el) => el.getAttribute('aria-label') === 'Docker 容器接入模式',
    );
    const modeRadios = modeGroup?.findAll((el) => el.getAttribute('role') === 'radio') ?? [];
    expect(modeRadios.map((el) => el.textContent.trim())).toEqual([
      '镜像托管',
      '已有容器',
      'Compose 编排',
    ]);

    act(() => {
      modeRadios[2]?.click();
    });
    expect(container.textContent).toContain('Compose 文件');
    expect(container.textContent).toContain('项目名称');
    expect(container.textContent).toContain('环境文件 (.env)');
    expect(container.textContent).toContain(
      '休眠仅执行 compose stop，不删除容器与数据卷；环境变量由编排文件与 .env 管理',
    );
    expect(container.textContent).not.toContain('添加环境变量');
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'pick-compose-files-btn'),
    ).toBeNull();

    // 展开高级设置，校验 Compose 子服务与新建首次切换默认启动超时 60s
    act(() => {
      container
        .findFirst((el) => el.getAttribute('data-testid') === 'unified-advanced-section')
        ?.findFirst((el) => el.tagName === 'BUTTON')
        ?.click();
    });
    expect(container.textContent).toContain('Compose 子服务');
    const timeoutInput = container.findFirst(
      (el) => el.tagName === 'INPUT' && el.getAttribute('max') === '600',
    );
    expect(timeoutInput?.value).toBe('60');
    await unmount();
  });
});
