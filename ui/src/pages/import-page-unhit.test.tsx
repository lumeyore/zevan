import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { ThemeProvider } from '@/lib/theme';
import { ImportPage } from '@/pages/import-page';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    scanLocalConfigs: vi.fn(async () => ({
      files: [
        {
          sourceKind: 'Claude Code (~/.claude.json)',
          clientName: 'Claude Code',
          scopeKind: 'user' as const,
          scopeHint: 'global',
          path: '~/.claude.json',
          exists: true,
          entryCount: 0,
        },
        {
          sourceKind: 'Codex (~/.codex/config.toml)',
          clientName: 'Codex',
          scopeKind: 'user' as const,
          scopeHint: 'global',
          path: '~/.codex/config.toml',
          exists: true,
          entryCount: 0,
        },
      ],
      candidates: [],
    })),
    listUpstreams: vi.fn(async () => ({ items: [] })),
    listProjects: vi.fn(async () => ({ items: [] })),
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

async function renderAndScan(locale: ResolvedLanguage) {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = dom.doc.createElement('div');
  dom.doc.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  let mounted = true;
  const cleanup = () => {
    if (mounted) {
      mounted = false;
      act(() => root.unmount());
    }
    dom.cleanup();
  };

  await act(async () => {
    root.render(
      <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
        <ThemeProvider>
          <Provider delay={0}>
            <ImportPage onImported={() => {}} />
          </Provider>
        </ThemeProvider>
      </LocaleProvider>,
    );
    await Promise.resolve();
  });

  // Before scanning, Read-only badge and 19-chip card are omitted in favor of a single summary line
  if (locale === 'zh-CN') {
    expect(host.textContent).not.toContain('只读');
    expect(host.textContent).toContain('支持自动识别 Claude Code、Cursor、Codex 等');
    expect(host.textContent).not.toContain('支持自动识别的客户端配置');
  } else if (locale === 'en') {
    expect(host.textContent).not.toContain('Read-only');
    expect(host.textContent).toContain('including Claude Code, Cursor, and Codex');
    expect(host.textContent).not.toContain('Auto-detected client configs');
  }

  const scanBtn = host.findFirst(
    (el) =>
      el.tagName === 'BUTTON' &&
      (el.textContent.includes('开始扫描') || el.textContent.includes('Start Scan')),
  );
  expect(scanBtn).not.toBeNull();

  await act(async () => {
    scanBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  return { dom, host, cleanup };
}

describe('ImportPage unhit clients summary label and tooltip clarity', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
  });

  it('shows clarified zh-CN label and reason-prefixed tooltip when scanned clients have nothing to import', async () => {
    const { dom, host, cleanup } = await renderAndScan('zh-CN');
    teardown = cleanup;

    expect(host.textContent).toContain('另有 2 端无可导入项');
    expect(host.textContent).not.toContain('未检出');

    const tipTrigger = host.findFirst(
      (el) => el.getAttribute('aria-label') === '无可导入项的客户端列表',
    );
    expect(tipTrigger).not.toBeNull();

    await act(async () => {
      tipTrigger?.click();
      await Promise.resolve();
    });

    const tooltip = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'tooltip');
    expect(tooltip?.textContent).toBe('未配置外部 MCP，或仅接入了 Zevan：Claude Code、Codex');
  });

  it('shows clarified English label and reason-prefixed tooltip when scanned clients have nothing to import', async () => {
    const { dom, host, cleanup } = await renderAndScan('en');
    teardown = cleanup;

    expect(host.textContent).toContain('2 other clients with nothing to import');
    expect(host.textContent).not.toContain('not detected');

    const tipTrigger = host.findFirst(
      (el) => el.getAttribute('aria-label') === 'Clients with nothing to import',
    );
    expect(tipTrigger).not.toBeNull();

    await act(async () => {
      tipTrigger?.click();
      await Promise.resolve();
    });

    const tooltip = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'tooltip');
    expect(tooltip?.textContent).toBe(
      'No external MCP configured, or only connected to Zevan: Claude Code, Codex',
    );
  });
});
