import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillVersionDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  diffSkillVersion: vi.fn(),
  restoreSkillVersion: vi.fn(),
  deleteSkillVersion: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    diffSkillVersion: mocks.diffSkillVersion,
    restoreSkillVersion: mocks.restoreSkillVersion,
    deleteSkillVersion: mocks.deleteSkillVersion,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
}));

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    description?: string;
    destructive?: boolean;
    onOpenChange: (open: boolean) => void;
    onConfirm: () => Promise<void> | void;
  }) =>
    p.open ? (
      <div data-mock-confirm="true" data-confirm-destructive={p.destructive ? 'true' : 'false'}>
        <div data-confirm-title="true">{p.title}</div>
        <div data-confirm-desc="true">{p.description}</div>
        <button type="button" data-confirm-cancel="true" onClick={() => p.onOpenChange(false)}>
          Cancel
        </button>
        <button type="button" data-confirm-ok="true" onClick={() => void p.onConfirm()}>
          OK
        </button>
      </div>
    ) : null,
}));

import { SkillDetailVersionsTab } from './SkillDetailVersionsTab';

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function makeVersion(overrides: Partial<SkillVersionDto>): SkillVersionDto {
  return {
    id: 'ver-1',
    skillId: 'sk-1',
    versionNum: 1,
    trigger: 'import',
    note: 'Adopted from Shared Directory',
    contentHash: 'hash-1',
    fileCount: 1,
    totalBytes: 120,
    createdAt: 1700000000,
    ...overrides,
  };
}

const byAttr = (elRoot: MiniElement, attr: string, value?: string): MiniElement | null =>
  elRoot.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function VersionsTabHarness({
  initial,
  onRegisterRemove,
  onRestored,
}: {
  initial: SkillVersionDto[];
  onRegisterRemove: (fn: (id: string) => void) => void;
  onRestored: () => void;
}) {
  const [list, setList] = useState<SkillVersionDto[]>(initial);
  onRegisterRemove((id: string) => setList((prev) => prev.filter((item) => item.id !== id)));
  return (
    <LocaleProvider initialLocale="en">
      <SkillDetailVersionsTab skillId="sk-1" versions={list} onRestored={onRestored} />
    </LocaleProvider>
  );
}

describe('SkillDetailVersionsTab localization and trigger labels', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.diffSkillVersion.mockResolvedValue({ version: makeVersion({}), diffs: [] });
    mocks.restoreSkillVersion.mockResolvedValue({});
    mocks.deleteSkillVersion.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
  });

  it('renders localized zh-CN trigger labels and notes for new and legacy restored versions', async () => {
    const versions: SkillVersionDto[] = [
      makeVersion({
        id: 'ver-4',
        versionNum: 4,
        trigger: 'restore',
        note: 'Restored v1',
        createdAt: 1700000300,
      }),
      makeVersion({
        id: 'ver-3',
        versionNum: 3,
        trigger: 'edit',
        note: 'Restored v1',
        createdAt: 1700000200,
      }),
      makeVersion({
        id: 'ver-2',
        versionNum: 2,
        trigger: 'edit',
        note: 'Edited SKILL.md',
        createdAt: 1700000100,
      }),
      makeVersion({
        id: 'ver-1',
        versionNum: 1,
        trigger: 'import',
        note: 'Adopted from Shared Directory',
        createdAt: 1700000000,
      }),
    ];

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN">
          <SkillDetailVersionsTab skillId="sk-1" versions={versions} onRestored={vi.fn()} />
        </LocaleProvider>,
      );
    });
    await flush();

    const text = container.textContent;
    expect(text).toContain('v4 · 恢复版本');
    expect(text).toContain('v3 · 恢复版本');
    expect(text).toContain('v2 · 保存编辑');
    expect(text).toContain('v1 · 导入技能库');
    expect(text).toContain('恢复自 v1');
    expect(text).toContain('编辑了 SKILL.md');
    expect(text).toContain('导入自 通用目录');

    expect(text).not.toContain('Adopted from Shared Directory');
    expect(text).not.toContain('Edited SKILL.md');
    expect(text).not.toContain('Restored v1');
  });

  it('opens destructive ConfirmDialog, respects cancel, deletes selected version, and falls back selection', async () => {
    const initial: SkillVersionDto[] = [
      makeVersion({ id: 'ver-3', versionNum: 3, trigger: 'edit', createdAt: 1700000200 }),
      makeVersion({ id: 'ver-2', versionNum: 2, trigger: 'edit', createdAt: 1700000100 }),
      makeVersion({ id: 'ver-1', versionNum: 1, trigger: 'import', createdAt: 1700000000 }),
    ];
    const onRefresh = vi.fn();
    let removeVersionById: ((id: string) => void) | null = null;

    mocks.deleteSkillVersion.mockImplementation(async (_skillId: string, versionId: string) => {
      removeVersionById?.(versionId);
      return { ok: true };
    });

    await act(async () => {
      root.render(
        <VersionsTabHarness
          initial={initial}
          onRegisterRemove={(fn) => {
            removeVersionById = fn;
          }}
          onRestored={onRefresh}
        />,
      );
    });
    await flush();

    // Select middle version v2
    const v2Btn = byAttr(container, 'data-version-item', 'ver-2');
    expect(v2Btn).not.toBeNull();
    await act(async () => {
      v2Btn?.click();
    });
    await flush();

    // Click Delete button -> destructive ConfirmDialog opens
    const deleteBtn = byAttr(container, 'data-delete-version-btn', 'true');
    expect(deleteBtn).not.toBeNull();
    await act(async () => {
      deleteBtn?.click();
    });
    await flush();

    const dialog = byAttr(container, 'data-mock-confirm', 'true');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('data-confirm-destructive')).toBe('true');
    expect(container.textContent).toContain('Delete historical version v2?');
    expect(container.textContent).toContain('without affecting current skill files');

    // Cancel closes dialog without calling API
    const cancelBtn = byAttr(container, 'data-confirm-cancel', 'true');
    await act(async () => {
      cancelBtn?.click();
    });
    await flush();
    expect(byAttr(container, 'data-mock-confirm', 'true')).toBeNull();
    expect(mocks.deleteSkillVersion).not.toHaveBeenCalled();

    // Re-open and confirm delete -> invokes API, refreshes, toasts, and selects v1
    await act(async () => {
      deleteBtn?.click();
    });
    await flush();
    const okBtn = byAttr(container, 'data-confirm-ok', 'true');
    await act(async () => {
      okBtn?.click();
    });
    await flush();

    expect(mocks.deleteSkillVersion).toHaveBeenCalledWith('sk-1', 'ver-2');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.appToast.success).toHaveBeenCalledWith('Deleted version v2');
    expect(byAttr(container, 'data-version-item', 'ver-2')).toBeNull();
    const v1Btn = byAttr(container, 'data-version-item', 'ver-1');
    expect(v1Btn?.getAttribute('aria-current')).toBe('true');
  });

  it('transitions cleanly to empty state when deleting the last remaining version', async () => {
    const initial: SkillVersionDto[] = [
      makeVersion({ id: 'ver-1', versionNum: 1, trigger: 'import', createdAt: 1700000000 }),
    ];
    let removeVersionById: ((id: string) => void) | null = null;

    await act(async () => {
      root.render(
        <VersionsTabHarness
          initial={initial}
          onRegisterRemove={(fn) => {
            removeVersionById = fn;
          }}
          onRestored={() => {
            removeVersionById?.('ver-1');
          }}
        />,
      );
    });
    await flush();
    mocks.diffSkillVersion.mockClear();

    const deleteBtn = byAttr(container, 'data-delete-version-btn', 'true');
    await act(async () => {
      deleteBtn?.click();
    });
    await flush();

    const okBtn = byAttr(container, 'data-confirm-ok', 'true');
    await act(async () => {
      okBtn?.click();
    });
    await flush();

    expect(mocks.deleteSkillVersion).toHaveBeenCalledWith('sk-1', 'ver-1');
    expect(mocks.diffSkillVersion).not.toHaveBeenCalled();
    expect(mocks.appToast.success).toHaveBeenCalledWith('Deleted version v1');
    expect(container.textContent).toContain('No historical versions recorded yet.');
    expect(byAttr(container, 'data-detail-versions-tab', 'true')).toBeNull();
  });

  it('surfaces error toast when deleting a version fails', async () => {
    mocks.deleteSkillVersion.mockRejectedValueOnce(new Error('storage locked'));
    const versions = [makeVersion({ id: 'ver-1', versionNum: 1 })];

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en">
          <SkillDetailVersionsTab skillId="sk-1" versions={versions} onRestored={vi.fn()} />
        </LocaleProvider>,
      );
    });
    await flush();

    const deleteBtn = byAttr(container, 'data-delete-version-btn', 'true');
    await act(async () => {
      deleteBtn?.click();
    });
    await flush();

    const okBtn = byAttr(container, 'data-confirm-ok', 'true');
    await act(async () => {
      okBtn?.click();
    });
    await flush();

    expect(mocks.appToast.error).toHaveBeenCalledWith(
      'Failed to delete historical version',
      'storage locked',
    );
  });
});
