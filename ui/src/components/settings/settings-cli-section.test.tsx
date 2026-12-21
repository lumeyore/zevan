import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsCliSection } from '@/components/settings/settings-cli-section';
import * as api from '@/lib/api';
import type { CliSkillStatus } from '@/lib/settings-v3-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function getReactProps<T extends Record<string, unknown>>(el: MiniElement | null): T {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  return (el as unknown as Record<string, T>)[propsKey as string];
}

function clickElement(el: MiniElement | null) {
  expect(el).not.toBeNull();
  const props = getReactProps<{ onClick?: () => void }>(el);
  props.onClick?.();
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('SettingsCliSection multi-target built-in skill UI', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('omits the removed AI Safety Boundary / zevan guide row and renders installed multi-target chips when up to date', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const status: CliSkillStatus = {
      skillId: 'zevan-cli',
      installedInLibrary: true,
      installedInUniversal: true,
      libraryPath: '/mock/library/zevan-cli/SKILL.md',
      universalPath: '/mock/.agents/skills/zevan-cli/SKILL.md',
      installedVersion: '0.3.0',
      builtinVersion: '0.3.0',
      upToDate: true,
      installedTargets: [
        {
          targetId: 'shared',
          displayName: 'Universal',
          path: '/mock/.agents/skills/zevan-cli/SKILL.md',
        },
        {
          targetId: 'claude-code',
          displayName: 'Claude Code',
          path: '/mock/.claude/skills/zevan-cli/SKILL.md',
        },
        {
          targetId: 'antigravity',
          displayName: 'Antigravity',
          path: '/mock/.gemini/antigravity/skills/zevan-cli/SKILL.md',
        },
      ],
      missingDedicatedTargets: [],
    };

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path === '/cli/status') return status;
      return {};
    });

    try {
      await act(async () => {
        root.render(createElement(SettingsCliSection, { refreshTrigger: 0, onSaved: () => {} }));
        await flushMicrotasks();
      });

      const card = host.findFirst((el) => el.getAttribute('data-settings-group-card') === 'true');
      expect(card?.children).toHaveLength(2);
      expect(host.textContent).not.toContain('AI 安全边界');
      expect(host.textContent).not.toContain('zevan guide');

      expect(host.textContent).toContain('已安装');
      expect(host.textContent).toContain('v0.3.0');
      expect(host.textContent).toContain('重新同步');
      expect(host.textContent).not.toContain('更新技能');
      expect(host.textContent).not.toContain('待同步');

      const targetsWrap = host.findFirst(
        (el) => el.getAttribute('data-testid') === 'cli-skill-targets',
      );
      expect(targetsWrap).not.toBeNull();
      const installedChips =
        targetsWrap?.findAll(
          (el) => el.getAttribute('data-cli-skill-target-state') === 'installed',
        ) ?? [];
      expect(installedChips.map((el) => el.textContent.trim())).toEqual([
        '通用目录',
        'Claude Code',
        'Antigravity',
      ]);
      expect(installedChips[0]?.getAttribute('title')).toBe(
        '/mock/.agents/skills/zevan-cli/SKILL.md',
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('shows missing dedicated target warning and sync action when universal dir is installed but Claude Code is missing', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const beforeSync: CliSkillStatus = {
      skillId: 'zevan-cli',
      installedInLibrary: true,
      installedInUniversal: true,
      libraryPath: '/mock/library/zevan-cli/SKILL.md',
      universalPath: '/mock/.agents/skills/zevan-cli/SKILL.md',
      installedVersion: '0.3.0',
      builtinVersion: '0.3.0',
      upToDate: false,
      installedTargets: [
        {
          targetId: 'shared',
          displayName: 'Universal',
          path: '/mock/.agents/skills/zevan-cli/SKILL.md',
        },
      ],
      missingDedicatedTargets: [
        {
          targetId: 'claude-code',
          displayName: 'Claude Code',
          path: '/mock/.claude/skills/zevan-cli/SKILL.md',
        },
      ],
    };

    const afterSync: CliSkillStatus = {
      ...beforeSync,
      upToDate: true,
      installedTargets: [
        ...(beforeSync.installedTargets ?? []),
        {
          targetId: 'claude-code',
          displayName: 'Claude Code',
          path: '/mock/.claude/skills/zevan-cli/SKILL.md',
        },
      ],
      missingDedicatedTargets: [],
    };

    const apiSpy = vi
      .spyOn(api, 'apiRequest')
      .mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/cli/status') return beforeSync;
        if (path === '/cli/install-skill' && init?.method === 'POST') return afterSync;
        return {};
      });
    const onSaved = vi.fn();

    try {
      await act(async () => {
        root.render(createElement(SettingsCliSection, { refreshTrigger: 0, onSaved }));
        await flushMicrotasks();
      });

      expect(host.textContent).toContain('待同步');
      expect(host.textContent).toContain('待同步：Claude Code');
      const missingChip = host.findFirst(
        (el) =>
          el.getAttribute('data-cli-skill-target') === 'claude-code' &&
          el.getAttribute('data-cli-skill-target-state') === 'missing',
      );
      expect(missingChip).not.toBeNull();
      expect(missingChip?.getAttribute('title')).toBe('/mock/.claude/skills/zevan-cli/SKILL.md');

      const syncBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('同步技能'),
      );
      expect(syncBtn).not.toBeNull();

      await act(async () => {
        clickElement(syncBtn);
        await flushMicrotasks();
      });

      expect(apiSpy).toHaveBeenCalledWith('/cli/install-skill', { method: 'POST' });
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('已安装');
      expect(host.textContent).not.toContain('待同步');
      expect(host.textContent).toContain('重新同步');
      expect(host.textContent).not.toContain('更新技能');
      expect(
        host.findFirst((el) => el.getAttribute('data-cli-skill-target-state') === 'missing'),
      ).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('handles legacy responses omitting installedTargets and missingDedicatedTargets gracefully', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path === '/cli/status') {
        return {
          skillId: 'zevan-cli',
          installedInLibrary: true,
          installedInUniversal: true,
          libraryPath: '/mock/library/zevan-cli/SKILL.md',
          universalPath: '/mock/.agents/skills/zevan-cli/SKILL.md',
          installedVersion: '0.3.0',
          builtinVersion: '0.3.0',
          upToDate: true,
        } satisfies CliSkillStatus;
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(createElement(SettingsCliSection, { refreshTrigger: 0, onSaved: () => {} }));
        await flushMicrotasks();
      });

      expect(host.textContent).toContain('已安装');
      expect(host.textContent).toContain('v0.3.0');
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'cli-skill-targets'),
      ).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
