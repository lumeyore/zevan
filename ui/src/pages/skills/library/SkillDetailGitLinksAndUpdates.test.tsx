import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillDetailResponse, SkillSummaryDto } from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  readSkillFile: vi.fn(),
  checkSkillUpdates: vi.fn(),
  pullSkillUpdate: vi.fn(),
  openWebUrl: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    fetchSkillDetail: mocks.fetchSkillDetail,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    readSkillFile: mocks.readSkillFile,
    checkSkillUpdates: mocks.checkSkillUpdates,
    pullSkillUpdate: mocks.pullSkillUpdate,
  };
});

vi.mock('@/lib/git-url', async () => {
  const actual = await vi.importActual<typeof import('@/lib/git-url')>('@/lib/git-url');
  return {
    ...actual,
    openWebUrl: mocks.openWebUrl,
  };
});

import { SkillDetailView } from './SkillDetailView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function makeSkill(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'sk-git-detail',
    dirName: 'alpha',
    displayName: 'Alpha',
    description: 'Clean helper skill.',
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://gitlab.com/team/sub/my-skills.git',
    sourceSubpath: 'skills/alpha',
    sourceCommit: 'c1',
    hasUpstreamUpdate: false,
    libraryDir: '/library/alpha',
    contentHash: 'h1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
    ...overrides,
  };
}

function makeDetail(skill: SkillSummaryDto): SkillDetailResponse {
  return {
    skill,
    files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 12, contentHash: 'f1' }],
    versions: [],
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('SkillDetailHeader Git source link chip and Check/Pull Update button', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Alpha',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: 7,
      contentHash: 'f1',
    });
    mocks.openWebUrl.mockResolvedValue(undefined);
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  it('opens clean GitLab subpath URL from source chip and transitions Check Updates to cobalt Pull Update', async () => {
    const initialSkill = makeSkill();
    const updatedFlagSkill = makeSkill({ hasUpstreamUpdate: true });
    mocks.fetchSkillDetail
      .mockResolvedValueOnce(makeDetail(initialSkill))
      .mockResolvedValueOnce(makeDetail(updatedFlagSkill));
    mocks.checkSkillUpdates.mockResolvedValueOnce({
      updates: [
        {
          skillId: 'sk-git-detail',
          sourceCommit: 'c1',
          upstreamCommit: 'c2',
          hasUpstreamUpdate: true,
          hasLocalEdits: false,
          contentHash: 'h1',
        },
      ],
    });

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
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView skillId="sk-git-detail" onBack={vi.fn()} />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    const sourceLink = must(byAttr(host, 'data-detail-source-link', 'true'), 'detail source link');
    expect(sourceLink.getAttribute('data-detail-source-badge')).toBe('true');
    expect(sourceLink.textContent).toContain('gitlab.com/team/sub/my-skills');
    await act(async () => sourceLink.click());
    await flush();
    expect(mocks.openWebUrl).toHaveBeenCalledWith(
      'https://gitlab.com/team/sub/my-skills/-/tree/HEAD/skills/alpha',
    );

    const checkBtn = must(byAttr(host, 'data-detail-git-update', 'true'), 'check update btn');
    expect(checkBtn.textContent).toContain('Check Updates');
    expect(checkBtn.className).not.toContain('text-blue-600');

    await act(async () => checkBtn.click());
    await flush();
    expect(mocks.checkSkillUpdates).toHaveBeenCalledTimes(1);

    const pullBtn = must(byAttr(host, 'data-detail-git-update', 'true'), 'pull update btn');
    expect(pullBtn.textContent).toContain('Pull Update');
    expect(pullBtn.className).toContain('text-blue-600');
  });

  it('keeps local non-Git skills unchanged without source link chip or git update button', async () => {
    const localSkill = makeSkill({
      id: 'sk-local',
      sourceType: 'manual',
      sourceRef: null,
      sourceSubpath: null,
      sourceCommit: null,
    });
    mocks.fetchSkillDetail.mockResolvedValueOnce(makeDetail(localSkill));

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
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView skillId="sk-local" onBack={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    expect(byAttr(host, 'data-detail-source-link', 'true')).toBeNull();
    expect(byAttr(host, 'data-detail-source-badge', 'true')).not.toBeNull();
    expect(byAttr(host, 'data-detail-git-update', 'true')).toBeNull();
  });
});
