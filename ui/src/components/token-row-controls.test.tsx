import type { ComponentType, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { InlineColorBadgePicker } from '@/components/token-row-controls';
import { LocaleProvider } from '@/lib/i18n';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('InlineColorBadgePicker', () => {
  it('renders a compact color dot button without tag label text or caret chevron', () => {
    const html = renderToStaticMarkup(
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
        <Provider delay={0}>
          <InlineColorBadgePicker
            entry={{
              id: 'tok-1',
              name: 'Claude Code',
              token: 'zv_tok_test_123456789',
              suffix: '6789',
              agent: 'claude-code',
              clientKind: 'claude-code',
              color: '#3226B5',
            }}
            dotHex="#3226B5"
            disabled={false}
            open={false}
            onOpenChange={() => {}}
            onSelectColor={() => {}}
          />
        </Provider>
      </LocaleProvider>,
    );

    expect(html).toContain('aria-label="切换 Claude Code 路由色标"');
    expect(html).toContain('background-color:#3226B5');
    expect(html).toContain('rounded-full');
    expect(html).not.toContain('标识');
    expect(html).not.toContain('默认');
    expect(html).not.toContain('<svg');
  });
});
