import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolOverrideDialog, type ToolOverrideTarget } from '@/components/tool-override-dialog';
import type { ToolOverridesDetailResponse } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: () => null,
}));

function ToolOverrideLocaleHarness({
  tool,
  onI18n,
}: {
  tool: ToolOverrideTarget;
  onI18n: (api: ReturnType<typeof useI18n>) => void;
}) {
  onI18n(useI18n());
  return (
    <ToolOverrideDialog
      open
      onOpenChange={() => {}}
      scope="global"
      upstreamName="demo"
      tool={tool}
      onSaved={() => {}}
    />
  );
}

function makeOverrideDetail(
  toolName: string,
  aliasSuffix: string | null,
  description: string | null,
): ToolOverridesDetailResponse {
  const effectiveSuffix = aliasSuffix || toolName;
  const effectiveName = `demo__${effectiveSuffix}`;
  const effectiveDescription = description || `Upstream ${toolName}`;
  return {
    revision: `rev-${toolName}`,
    serviceId: 'global/demo',
    scope: 'global',
    name: 'demo',
    originalToolName: toolName,
    orphaned: false,
    context: { clientId: null },
    upstream: {
      exposedName: `demo__${toolName}`,
      description: `Upstream ${toolName}`,
      estimatedTokens: 120,
    },
    effective: {
      originalName: toolName,
      aliasSuffix,
      effectiveSuffix,
      effectiveName,
      effectiveDescription,
      overrideSource: aliasSuffix || description ? 'default' : 'upstream',
      aliasSource: aliasSuffix ? 'default' : 'upstream',
      descriptionSource: description ? 'default' : 'upstream',
      estimatedTokens: 80,
      originalEstimatedTokens: 120,
    },
    scopes: {
      default:
        aliasSuffix || description
          ? {
              serviceId: 'global/demo',
              originalToolName: toolName,
              scopeType: 'default',
              aliasSuffix,
              description,
              updatedAt: 1700000000,
            }
          : null,
      clients: [],
    },
  };
}

describe('ToolOverrideDialog cross-tool stale state guard', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('clears previous tool state on switch failure, shows retry view, and recovers on retry', async () => {
    const toolA: ToolOverrideTarget = {
      originalName: 'read_file',
      description: 'Read a file',
      estimatedTokens: 80,
      originalEstimatedTokens: 120,
    };
    const toolB: ToolOverrideTarget = {
      originalName: 'write_file',
      description: 'Write a file',
      estimatedTokens: 100,
      originalEstimatedTokens: 140,
    };

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    const fetchSpy = vi
      .spyOn(api, 'fetchToolOverrides')
      .mockResolvedValueOnce(makeOverrideDetail('read_file', 'rf_alias', 'Old custom desc'))
      .mockRejectedValueOnce(new Error('network boom'))
      .mockResolvedValueOnce(makeOverrideDetail('write_file', 'wf_alias', 'New tool desc'));
    const upsertSpy = vi.spyOn(api, 'upsertToolOverride').mockResolvedValue({
      ok: true,
      revision: 'rev-next',
      serviceId: 'global/demo',
      record: null,
      effective: makeOverrideDetail('write_file', 'wf_alias', 'New tool desc').effective,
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

    const renderDialog = (tool: ToolOverrideTarget | null, open = true) =>
      act(async () => {
        root.render(
          createElement(ToolOverrideDialog, {
            open,
            onOpenChange: () => {},
            scope: 'global',
            upstreamName: 'demo',
            tool,
            onSaved: () => {},
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

    // Open tool A first and load custom alias and description
    await renderDialog(toolA);
    expect(container.findFirst((el) => el.tagName === 'INPUT')?.value).toBe('rf_alias');
    expect(container.findFirst((el) => el.tagName === 'TEXTAREA')?.value).toBe('Old custom desc');

    // Switch to tool B when loading fails: do not retain tool A form; show retry view and disable save
    await renderDialog(toolB);
    expect(container.textContent).toContain('加载自定义工具配置失败');
    expect(container.textContent).toContain('network boom');
    expect(container.findFirst((el) => el.tagName === 'INPUT')).toBeNull();
    expect(container.textContent).not.toContain('Old custom desc');

    const saveBtnWhenFailed = container.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('保存'),
    );
    expect(saveBtnWhenFailed).not.toBeNull();
    expect(saveBtnWhenFailed?.disabled).toBe(true);
    act(() => {
      saveBtnWhenFailed?.click();
    });
    expect(upsertSpy).not.toHaveBeenCalled();

    // Clicking retry loads tool B config normally
    const retryBtn = container.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '重试',
    );
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(container.findFirst((el) => el.tagName === 'INPUT')?.value).toBe('wf_alias');
    expect(container.findFirst((el) => el.tagName === 'TEXTAREA')?.value).toBe('New tool desc');

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it('re-translates localAliasError immediately when UI locale changes', async () => {
    const tool: ToolOverrideTarget = {
      originalName: 'read_file',
      description: 'Read a file',
      estimatedTokens: 80,
      originalEstimatedTokens: 120,
    };
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchToolOverrides').mockResolvedValueOnce(
      makeOverrideDetail('read_file', '__bad', null),
    );

    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    let i18nApi!: ReturnType<typeof useI18n>;
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ToolOverrideLocaleHarness
            tool={tool}
            onI18n={(next) => {
              i18nApi = next;
            }}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(enBundle.messages['format.validate.aliasStart']);

    await act(async () => {
      await i18nApi.setLanguage('zh-CN');
    });
    expect(container.textContent).toContain(zhCnBundle.messages['format.validate.aliasStart']);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
