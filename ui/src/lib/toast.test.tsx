import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { appToast, ToastHost } from '@/lib/toast';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function must<T>(val: T | null | undefined, label: string): T {
  if (val === null || val === undefined) throw new Error(`Missing ${label}`);
  return val;
}

describe('ToastHost minimalist bottom-center card and Chinese target spacing', () => {
  let cleanupDom: (() => void) | null = null;
  let root: ReturnType<typeof createRoot>;
  let host: MiniElement;
  let docBody: MiniElement;

  beforeEach(() => {
    vi.useFakeTimers();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    host = dom.doc.createElement('div');
    docBody.appendChild(host);
    root = createRoot(host as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom?.();
    cleanupDom = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mountHost(locale: 'en' | 'zh-CN' = 'en') {
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
          <TooltipProvider>
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });
  }

  it('positions ToastHost at bottom-center with 9px light minimalist card surface and unboxed 16px semantic icons', async () => {
    await mountHost('en');

    await act(async () => {
      appToast.success('Saved setting');
    });

    const portalLayer = must(
      docBody.findFirst(
        (el) => el.className.includes('bottom-5') && el.className.includes('left-1/2'),
      ),
      'bottom-center toast viewport',
    );
    expect(portalLayer.className).toContain('fixed');
    expect(portalLayer.className).toContain('mb-[var(--zv-batch-card-offset,0px)]');
    expect(portalLayer.className).toContain('-translate-x-1/2');
    expect(portalLayer.className).toContain('flex-col-reverse');
    expect(portalLayer.className).toContain('items-center');
    expect(portalLayer.className).toContain('pointer-events-none');

    const island = must(
      portalLayer.findFirst((el) => el.tagName === 'SECTION'),
      'toast island surface',
    );
    expect(island.className).toContain('rounded-[9px]');
    expect(island.className).toContain('bg-card');
    expect(island.className).toContain('ring-border');

    const iconWrap = must(
      island.findFirst((el) => el.getAttribute('data-toast-icon') === 'success'),
      'success icon',
    );
    expect(iconWrap.className).toContain('size-4');
    expect(iconWrap.className).toContain('text-emerald-600');
    expect(iconWrap.className).not.toContain('bg-foreground/[0.05]');

    const bodyRow = must(
      island.findFirst((el) => el.getAttribute('data-toast-body') === 'true'),
      'toast body row',
    );
    expect(bodyRow.className).toContain('flex');
    expect(bodyRow.className).toContain('items-center');
    expect(
      must(
        bodyRow.findFirst((el) => el.getAttribute('data-toast-close') === 'true'),
        'close btn',
      ),
    ).not.toBeNull();
  });

  it('renders warning, error, info, and neutral semantic icons and keeps action and close buttons on the same row', async () => {
    await mountHost('zh-CN');
    const onUndo = vi.fn();

    await act(async () => {
      appToast.warning('Disk almost full');
    });
    expect(
      must(
        docBody.findFirst((el) => el.getAttribute('data-toast-icon') === 'warning'),
        'warning icon',
      ).className,
    ).toContain('text-amber-600');

    await act(async () => {
      appToast.error('Failed to sync');
    });
    expect(
      must(
        docBody.findFirst((el) => el.getAttribute('data-toast-icon') === 'error'),
        'error icon',
      ).className,
    ).toContain('text-rose-600');

    await act(async () => {
      appToast.show({
        title: zhCnBundle.messages['skills.library.removedToast'].replace('{target}', '通用目录'),
        description: zhCnBundle.messages['skills.library.removedToastDesc'],
        status: 'neutral',
        action: {
          label: zhCnBundle.messages['skills.library.undoAction'],
          onClick: onUndo,
        },
      });
    });

    const bodyRow = must(
      docBody.findFirst(
        (el) =>
          el.getAttribute('data-toast-body') === 'true' &&
          el.textContent.includes('已从通用目录移除'),
      ),
      'undo toast row',
    );
    const neutralIcon = must(
      bodyRow.findFirst((el) => el.getAttribute('data-toast-icon') === 'neutral'),
      'neutral icon',
    );
    expect(neutralIcon.className).toContain('text-ink-3');

    const actionBtn = must(
      bodyRow.findFirst((el) => el.getAttribute('data-toast-action') === 'true'),
      'action button',
    );
    const closeBtn = must(
      bodyRow.findFirst((el) => el.getAttribute('data-toast-close') === 'true'),
      'close button',
    );
    // Action and close buttons sit side-by-side inside the same right-side flex group
    expect(actionBtn.parentNode).toBe(closeBtn.parentNode);
    expect(actionBtn.className).toContain('h-[25px]');
    expect(closeBtn.className).toContain('h-[22px]');

    await act(async () => {
      actionBtn.click();
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it('removes floating spaces around {target} in Chinese skill install and removal toasts', () => {
    expect(zhCnBundle.messages['skills.library.removedToast']).toBe('已从{target}移除');
    expect(zhCnBundle.messages['skills.library.installedToast']).toBe('已安装「{name}」到{target}');
    expect(zhCnBundle.messages['skills.library.undoneToast']).toBe(
      '已撤销移除，将「{name}」恢复到{target}',
    );
    expect(zhCnBundle.messages['skills.library.syncedToast']).toBe(
      '已将{target}的独立复制同步到最新',
    );
    expect(zhCnBundle.messages['skills.library.repairedToast']).toBe('已修复{target}的软链接');

    expect(zhTwBundle.messages['skills.library.removedToast']).toBe('已從{target}移除');
    expect(zhTwBundle.messages['skills.library.installedToast']).toBe('已安裝「{name}」至{target}');
    expect(zhTwBundle.messages['skills.library.undoneToast']).toBe(
      '已復原移除，將「{name}」還原至{target}',
    );
    expect(zhTwBundle.messages['skills.library.syncedToast']).toBe(
      '已將{target}的獨立複製同步至最新',
    );
    expect(zhTwBundle.messages['skills.library.repairedToast']).toBe('已修復{target}的軟連結');
  });
});
