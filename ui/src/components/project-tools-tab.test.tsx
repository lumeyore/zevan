import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectDetailSection } from '@/components/project-detail-section';
import { ProjectIsolatedAccessDialog } from '@/components/project-isolated-access-dialog';
import { ProjectToolsTab } from '@/components/project-tools-tab';
import { useProjectDetailController } from '@/components/use-project-detail-controller';
import type { PreviewToolItem, ProjectDetail, ViewPreview } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    AppDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-app-drawer' }, children) : null,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'mock-dialog-content' }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/motion/copy-button', () => ({
  CopyButton: () => null,
}));

vi.mock('@/components/desktop-switch', () => ({
  DesktopSwitch: ({
    checked,
    disabled,
    onCheckedChange,
    ariaLabel,
  }: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (next: boolean) => void;
    ariaLabel: string;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange(!checked),
    }),
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function ProjectLocaleReactivityProbe({
  onSnapshot,
}: {
  onSnapshot: (i18n: ReturnType<typeof useI18n>, readyCount: number) => void;
}) {
  const i18n = useI18n();
  const ctrl = useProjectDetailController({
    projectId: 'alpha',
    refreshTrigger: 0,
    onSubscribeGatewayEvent: () => () => {},
  });
  onSnapshot(i18n, ctrl.exclusiveSummary.readyCount);
  return (
    <ProjectIsolatedAccessDialog
      open
      onOpenChange={() => {}}
      projectId="alpha"
      projectName="Alpha"
      entryUrl="http://127.0.0.1:18765/gateway?project=alpha"
      entryTokens={[]}
    />
  );
}

const SAMPLE_PREVIEW_TOOLS: PreviewToolItem[] = [
  {
    exposedName: 'docs__write_page',
    effectiveName: 'docs__save_page',
    toolKey: 'docs::write_page',
    upstream: 'docs',
    originalName: 'write_page',
    definedIn: 'alpha',
    description: 'Write a documentation page',
    effectiveDescription: 'Custom description for writing documentation pages',
    overrideSource: 'default',
    estimatedTokens: 620,
    originalEstimatedTokens: 780,
    enabled: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path' },
        mode: { type: 'string', enum: ['create', 'overwrite'], default: 'overwrite' },
      },
      required: ['path'],
    },
    annotations: { destructiveHint: true },
  },
  {
    exposedName: 'legacy__ping',
    effectiveName: 'legacy__ping',
    toolKey: 'legacy::ping',
    upstream: 'legacy',
    originalName: 'ping',
    definedIn: 'alpha',
    description: 'Ping legacy service',
    effectiveDescription: 'Ping legacy service',
    overrideSource: 'upstream',
    estimatedTokens: 120,
    originalEstimatedTokens: 120,
    enabled: true,
    inputSchema: { type: 'object', properties: {} },
    annotations: null,
  },
];

describe('ProjectToolsTab override, playground and schema parity', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('renders annotation badges, action trio, disabled-service test button and structured input schema', () => {
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectToolsTab, {
          projectId: 'alpha',
          preview: {
            project: 'alpha',
            agent: 'all',
            totalTools: 2,
            estimatedTokens: 740,
            instructions: 'Server instructions that should not render as a banner.',
            tools: SAMPLE_PREVIEW_TOOLS,
          },
          previewAgent: 'all',
          previewAgentOptions: [],
          previewSearch: '',
          groupedPreviewTools: [
            {
              upstream: 'docs',
              definedIn: 'alpha',
              icon: null,
              tools: [SAMPLE_PREVIEW_TOOLS[0]],
              enabledCount: 1,
              totalCount: 1,
              enabledTokens: 620,
            },
            {
              upstream: 'legacy',
              definedIn: 'alpha',
              icon: null,
              tools: [SAMPLE_PREVIEW_TOOLS[1]],
              enabledCount: 1,
              totalCount: 1,
              enabledTokens: 120,
            },
          ],
          collapsedGroups: {},
          expandedPreviewTools: { docs__write_page: true, legacy__ping: true },
          togglingToolKeys: {},
          totalEnabledTools: 2,
          totalEnabledPreviewTokens: 740,
          exclusiveSummary: {
            unprobedNames: [],
            enabledCount: 1,
            disabledCount: 1,
            readyCount: 1,
            offlineCount: 0,
            totalTools: 2,
            totalTokens: 740,
          },
          projectUpstreamCount: 2,
          hasEnabledUpstreams: true,
          batchTestingUnprobed: false,
          reduceMotion: true,
          testingToolKey: 'alpha/docs::write_page',
          disabledUpstreams: new Set(['alpha/legacy']),
          onPreviewAgentChange: () => {},
          onPreviewSearchChange: () => {},
          onToggleGroup: () => {},
          onToggleExpandTool: () => {},
          onToggleProjectTool: () => {},
          onOpenOverride: () => {},
          onOpenPlayground: () => {},
          onBatchTestUnprobed: () => {},
          onOpenAddUpstream: () => {},
        }),
      ),
    );

    expect(html).toContain('data-l2-strip-list="true"');
    expect(html).toContain('data-tool-strip="write_page"');
    expect(html).toContain('data-tool-name-wrap="write_page"');
    expect(html).toContain('max-w-[200px] shrink-0');
    expect(html).toContain('data-tool-row-description="write_page"');
    expect(html).toContain('Custom description for writing documentation pages');
    expect(html).toContain('修改');
    expect(html).toContain('自定义');
    expect(html).toContain('测试');
    expect(html).toContain('bg-indigo-500/[0.06]');
    expect(html).toContain('入参 Schema');
    expect(html).toContain('2 项参数');
    expect(html).toContain('Target file path');
    expect(html).toContain('必填');
    expect(html).toContain('默认: &quot;overwrite&quot;');
    expect(html).toContain('无入参');
    expect(html).toContain('~0.62k');
    expect(html).not.toContain('注入给 AI 的服务说明');
    expect(html).not.toContain('Server instructions that should not render as a banner.');
    expect(html).not.toContain('>·</span><span class="truncate">docs</span>');
    expect(html).toMatch(/disabled=""[^>]*>.*测试/);
  });

  it('opens ToolOverrideDialog and ToolPlaygroundCard in ProjectDetailSection and resets on tab switch', async () => {
    const projectDetail: ProjectDetail = {
      id: 'alpha',
      revision: 'rev-p1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
      rootExists: true,
      manifest: {
        name: 'Alpha Studio',
        root: '/srv/alpha',
        description: null,
        note: null,
        color: '#2CAF42',
        upstreams: {
          docs: {
            transport: 'stdio',
            title: 'Docs MCP',
            command: 'npx',
            args: ['-y', 'demo-docs'],
            enabled: true,
          },
          legacy: {
            transport: 'http',
            url: 'http://127.0.0.1:19999/mcp',
            enabled: false,
          },
        },
        disabledTools: [],
      },
      services: [
        {
          name: 'docs',
          title: 'Docs MCP',
          description: null,
          icon: null,
          transport: 'stdio',
          enabled: true,
          projectScope: { mode: 'selected', projects: ['alpha'] },
          exposedTools: 1,
          totalTools: 1,
          status: 'ready',
          health: 'ready',
        },
        {
          name: 'legacy',
          title: 'Legacy',
          description: null,
          icon: null,
          transport: 'http',
          enabled: false,
          projectScope: { mode: 'selected', projects: ['alpha'] },
          exposedTools: 0,
          totalTools: 1,
          status: 'disabled',
          health: 'disabled',
        },
      ],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    };
    const preview: ViewPreview = {
      project: 'alpha',
      agent: 'all',
      totalTools: 2,
      estimatedTokens: 740,
      instructions: null,
      tools: SAMPLE_PREVIEW_TOOLS,
    };

    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue(projectDetail);
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue(preview);
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-g1',
      items: [
        makeUpstreamSummary({ scope: 'alpha', name: 'docs', title: 'Docs MCP', enabled: true }),
        makeUpstreamSummary({
          scope: 'alpha',
          name: 'legacy',
          title: 'Legacy',
          enabled: false,
          status: 'disabled',
          health: 'disabled',
        }),
      ],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'rev-t1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    const fetchOverridesSpy = vi.spyOn(api, 'fetchToolOverrides').mockResolvedValue({
      revision: 'rev-ov1',
      serviceId: 'alpha/docs',
      scope: 'alpha',
      name: 'docs',
      originalToolName: 'write_page',
      orphaned: false,
      context: { clientId: null },
      upstream: {
        exposedName: 'docs__write_page',
        description: 'Write a documentation page',
        estimatedTokens: 780,
      },
      effective: {
        originalName: 'write_page',
        aliasSuffix: 'save_page',
        effectiveSuffix: 'save_page',
        effectiveName: 'docs__save_page',
        effectiveDescription: 'Custom description for writing documentation pages',
        overrideSource: 'default',
        aliasSource: 'default',
        descriptionSource: 'default',
        estimatedTokens: 620,
        originalEstimatedTokens: 780,
      },
      scopes: {
        default: {
          serviceId: 'alpha/docs',
          originalToolName: 'write_page',
          scopeType: 'default',
          scopeId: null,
          aliasSuffix: 'save_page',
          description: 'Custom description for writing documentation pages',
          updatedAt: 1700000000,
        },
        clients: [],
      },
    });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectDetailSection, {
              projectId: 'alpha',
              onBack: () => {},
              onRenamed: () => {},
              refreshTrigger: 0,
              onSubscribeGatewayEvent: () => () => {},
            }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const toolsTab = host.findFirst(
        (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('可用工具'),
      );
      await act(async () => {
        toolsTab?.click();
        await Promise.resolve();
      });

      // Test button stays disabled for disabled services
      const testButtons = host.findAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '测试',
      );
      expect(testButtons).toHaveLength(2);
      expect(testButtons[0].disabled).toBe(false);
      expect(testButtons[1].disabled).toBe(true);

      // Clicking customize opens ToolOverrideDialog and fetches matching scope/upstream overrides
      const overrideBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '自定义',
      );
      await act(async () => {
        overrideBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchOverridesSpy).toHaveBeenCalledWith('alpha', 'docs', 'write_page');
      expect(host.textContent).toContain('自定义工具');
      expect(host.textContent).toContain('docs__write_page');

      // Clicking test opens non-blocking ToolPlaygroundCard bottom-right with required args prefilled
      await act(async () => {
        testButtons[0].click();
        await Promise.resolve();
      });
      expect(host.textContent).toContain('工具测试');
      const playgroundInput = host.findFirst(
        (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === '测试入参 JSON',
      );
      expect(playgroundInput?.value).toContain('"path"');

      // Leaving exposed tools tab clears playground and override dialog state automatically
      const servicesTab = host.findFirst(
        (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('MCP'),
      );
      expect(servicesTab).not.toBeNull();
      await act(async () => {
        servicesTab?.click();
        await Promise.resolve();
      });
      expect(host.textContent).not.toContain('工具测试');
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('re-translates isolated access snippet immediately on locale switch', async () => {
    const detail: ProjectDetail = {
      id: 'alpha',
      revision: 'rev-1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
      rootExists: true,
      manifest: {
        name: 'Alpha',
        root: '/tmp/zevan-alpha',
        description: null,
        note: null,
        color: null,
        upstreams: {
          docs: { transport: 'http', url: 'http://127.0.0.1:8080/mcp', enabled: true },
        },
        disabledTools: [],
      },
      services: [
        {
          name: 'docs',
          title: null,
          description: null,
          icon: null,
          transport: 'http',
          enabled: true,
          projectScope: { mode: 'selected', projects: ['alpha'] },
          exposedTools: 2,
          totalTools: 2,
          status: 'ready',
          health: 'ready',
        },
      ],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    };
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue(detail);
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue({
      project: 'alpha',
      agent: 'all',
      tools: [],
      totalTools: 0,
      estimatedTokens: 0,
      instructions: null,
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'g1',
      items: [
        makeUpstreamSummary({
          scope: 'alpha',
          name: 'docs',
          status: 'ready',
          health: 'ready',
          exposedTools: 2,
        }),
      ],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    let i18nApi!: ReturnType<typeof useI18n>;
    let readyCount = 0;

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ProjectLocaleReactivityProbe
              onSnapshot={(nextI18n, nextReadyCount) => {
                i18nApi = nextI18n;
                readyCount = nextReadyCount;
              }}
            />
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(readyCount).toBe(1);
      expect(host.textContent).toContain(
        enBundle.messages['tokens.snippets.clientTitle'].replace('{client}', 'Claude Code'),
      );

      await act(async () => {
        await i18nApi.setLanguage('zh-CN');
      });

      expect(readyCount).toBe(1);
      expect(host.textContent).toContain(
        zhCnBundle.messages['tokens.snippets.clientTitle'].replace('{client}', 'Claude Code'),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
