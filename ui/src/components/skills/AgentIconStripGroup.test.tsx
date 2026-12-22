import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { AgentIconStrip, type SkillAgentStripTarget } from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function makeTargets(count: number): SkillAgentStripTarget[] {
  const base: SkillAgentStripTarget[] = [
    { id: 'claude-code', name: 'Claude Code', status: 'installed' },
    { id: 'cursor', name: 'Cursor', status: 'partial', partialCountText: '2/4' },
    { id: 'codex', name: 'Codex', status: 'not_installed' },
    { id: 'opencode', name: 'OpenCode', status: 'partial', partialCountText: '1/4' },
    { id: 'zed', name: 'Zed', status: 'partial', partialCountText: '3/4' },
    { id: 'goose', name: 'Goose', status: 'not_installed' },
  ];
  return base.slice(0, count);
}

describe('AgentIconStrip FolderStar Universal slot and group tri-state behavior', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  function mount(props: React.ComponentProps<typeof AgentIconStrip>) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };
    const render = async (nextProps = props) => {
      await act(async () => {
        root.render(
          <LocaleProvider locale="en">
            <TooltipProvider delay={0}>
              <AgentIconStrip {...nextProps} />
            </TooltipProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
      });
    };
    return { dom, host, render };
  }

  it('renders Palette A FolderStar states (on/partial/off), 1px hairline divider, and partial dashed clients', async () => {
    const onToggleShared = vi.fn();
    const onToggleClient = vi.fn();
    const targets = makeTargets(6);

    const { dom, host, render } = mount({
      targets,
      groupMode: true,
      sharedState: 'partial',
      sharedCountText: '2/4',
      availableWidthPx: 205,
      onToggleShared,
      onToggleClient,
      onToggleAll: vi.fn(),
    });
    await render();

    const sharedBtn = host.findFirst((el) => el.getAttribute('data-strip-shared') === 'true');
    expect(sharedBtn).not.toBeNull();
    expect(sharedBtn?.getAttribute('data-shared-state')).toBe('partial');
    expect(sharedBtn?.getAttribute('aria-pressed')).toBe('mixed');
    expect(sharedBtn?.className).toContain('border-dashed');
    expect(sharedBtn?.className).not.toContain('emerald');

    const divider = host.findFirst((el) => el.getAttribute('data-strip-shared-divider') === 'true');
    expect(divider).not.toBeNull();
    expect(divider?.className).toContain('h-[13px]');
    expect(divider?.className).toContain('w-px');

    const cursorBtn = host.findFirst((el) => el.getAttribute('data-strip-client-id') === 'cursor');
    expect(cursorBtn?.getAttribute('data-client-status')).toBe('partial');
    expect(cursorBtn?.getAttribute('aria-pressed')).toBe('mixed');
    expect(cursorBtn?.className).toContain('border-dashed');

    await act(async () => {
      sharedBtn?.click();
      cursorBtn?.click();
    });
    expect(onToggleShared).toHaveBeenCalledTimes(1);
    expect(onToggleClient).toHaveBeenCalledTimes(1);
    expect(onToggleClient.mock.calls[0]?.[0]?.id).toBe('cursor');

    // Open +N overflow popover and verify partial 3/4 ratio and 1-click toggle
    const moreBtn = host.findFirst((el) => el.hasAttribute('data-strip-more-count'));
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn?.click();
      await Promise.resolve();
    });
    const zedOverflow = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-overflow-client-id') === 'zed',
    ) as MiniElement | null;
    expect(zedOverflow).not.toBeNull();
    expect(zedOverflow?.textContent).toContain('3/4');
    await act(async () => {
      zedOverflow?.click();
    });
    expect(onToggleClient).toHaveBeenCalledTimes(2);
    expect(onToggleClient.mock.calls[1]?.[0]?.id).toBe('zed');

    // Switching FolderStar to 'on' and 'off' updates Palette A neutral styling and tooltip
    await render({
      targets,
      groupMode: true,
      sharedState: 'on',
      onToggleShared,
      onToggleClient,
      onToggleAll: vi.fn(),
    });
    const onBtn = host.findFirst((el) => el.getAttribute('data-strip-shared') === 'true');
    expect(onBtn?.getAttribute('data-shared-state')).toBe('on');
    expect(onBtn?.className).toContain('bg-card');
    expect(onBtn?.className).toContain('text-foreground');
    expect(onBtn?.className).not.toContain('emerald');

    await render({
      targets,
      groupMode: true,
      sharedState: 'off',
      onToggleShared,
      onToggleClient,
      onToggleAll: vi.fn(),
    });
    const offBtn = host.findFirst((el) => el.getAttribute('data-strip-shared') === 'true');
    expect(offBtn?.getAttribute('data-shared-state')).toBe('off');
    expect(offBtn?.getAttribute('aria-label')).toBe(
      enBundle.messages['skills.sharedDir.installTip'].replace('{path}', '~/.agents/skills'),
    );
  });
});
