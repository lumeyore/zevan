import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillClientDto, SkillSummaryDto } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { SkillDetailTargetsTab } from './SkillDetailTargetsTab';
import { SkillInstallTargetPicker } from './SkillInstallTargetPicker';

function must<T>(value: T | null | undefined, label: string): T {
  if (!value) throw new Error(`Missing element: ${label}`);
  return value;
}

function makeSkill(): SkillSummaryDto {
  return {
    id: 'sk-1',
    dirName: 'demo-skill',
    displayName: 'Demo Skill',
    description: 'Demo description',
    sourceType: 'adopted',
    sourceRef: 'shared',
    contentHash: 'hash-1',
    fileCount: 2,
    totalBytes: 120,
    updatedAt: '2026-04-01T00:00:00Z',
    installedAt: 1700000000,
    tags: [],
    installs: [
      {
        id: 'inst-shared',
        targetKind: 'shared',
        targetId: 'shared',
        targetClientId: 'shared',
        targetName: 'Shared Directory',
        iconId: 'shared',
        targetPath: '/mock/.agents/skills/demo-skill',
        mode: 'symlink',
        status: 'ok',
        health: 'healthy',
        isProjectScoped: false,
      },
    ],
  } as unknown as SkillSummaryDto;
}

const CLIENTS: SkillClientDto[] = [
  {
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Shared Directory',
    globalDir: '/mock/.agents/skills',
    detected: true,
    iconId: 'shared',
  } as SkillClientDto,
  {
    id: 'claude-code',
    targetKind: 'client',
    displayName: 'Claude Code',
    globalDir: '/mock/.claude/skills',
    detected: true,
    iconId: 'claude-code',
  } as SkillClientDto,
];

describe('Universal Dir localization & bare prism glyph in targets tab and install picker', () => {
  let dom: ReturnType<typeof installMiniDom> | null = null;

  beforeEach(() => {
    dom = installMiniDom();
  });

  afterEach(() => {
    dom?.cleanup();
    dom = null;
  });

  it('replaces raw Shared Directory with localized Universal Dir label and bare prism SVG in SkillDetailTargetsTab', async () => {
    const activeDom = must(dom, 'mini dom');
    const skill = makeSkill();
    const unmanaged = [
      {
        targetId: 'shared',
        targetLabel: 'Shared Directory',
        path: '/mock/.agents/skills/demo-skill',
        sameContent: true,
        isSymlink: false,
        targetKind: 'shared' as const,
        targetClientId: 'shared',
        iconId: 'shared',
      },
    ];

    for (const [locale, expectedLabel] of [
      ['zh-CN', zhCnBundle.messages['skills.common.sharedDir']],
      ['en', enBundle.messages['skills.common.sharedDir']],
    ] as const) {
      const host = activeDom.doc.createElement('div');
      activeDom.doc.body.appendChild(host);
      const root = createRoot(host as unknown as Element);

      try {
        await act(async () => {
          root.render(
            <LocaleProvider initialLocale={locale}>
              <TooltipProvider>
                <SkillDetailTargetsTab
                  skill={skill}
                  unmanagedLocations={unmanaged}
                  onOpenDirectory={vi.fn()}
                  onSyncAllStale={vi.fn()}
                  onRefresh={vi.fn()}
                />
              </TooltipProvider>
            </LocaleProvider>,
          );
        });

        const hostEl = host as unknown as MiniElement;
        expect(hostEl.textContent).not.toContain('Shared Directory');
        expect(hostEl.textContent).toContain(expectedLabel);

        const prismSvgs = hostEl
          .findAll((el) => el.tagName.toLowerCase() === 'svg')
          .filter(
            (svg) => svg.findAll((child) => child.tagName.toLowerCase() === 'path').length === 4,
          );
        expect(prismSvgs.length).toBeGreaterThanOrEqual(2);
        const firstParentClass = (prismSvgs[0].parentNode as MiniElement | null)?.className ?? '';
        expect(firstParentClass).not.toContain('border-border');
      } finally {
        await act(async () => root.unmount());
        activeDom.doc.body.removeChild(host);
      }
    }
  });

  it('renders localized Universal Dir label and bare prism SVG in SkillInstallTargetPicker', async () => {
    const activeDom = must(dom, 'mini dom');
    for (const [locale, expectedLabel] of [
      ['zh-CN', zhCnBundle.messages['skills.common.sharedDir']],
      ['en', enBundle.messages['skills.common.sharedDir']],
    ] as const) {
      const host = activeDom.doc.createElement('div');
      activeDom.doc.body.appendChild(host);
      const root = createRoot(host as unknown as Element);

      try {
        await act(async () => {
          root.render(
            <LocaleProvider initialLocale={locale}>
              <TooltipProvider>
                <SkillInstallTargetPicker
                  clients={CLIENTS}
                  projects={[]}
                  existingInstalls={[]}
                  selectedKeys={new Set()}
                  onToggleKey={vi.fn()}
                />
              </TooltipProvider>
            </LocaleProvider>,
          );
        });

        const hostEl = host as unknown as MiniElement;
        const sharedBtn = must(
          hostEl.findFirst(
            (el) => el.getAttribute('data-install-target-option') === 'shared:shared',
          ),
          'shared picker option',
        );
        expect(sharedBtn.textContent).not.toContain('Shared Directory');
        expect(sharedBtn.textContent).toContain(expectedLabel);
        const prismSvg = must(
          sharedBtn
            .findAll((el) => el.tagName.toLowerCase() === 'svg')
            .find(
              (svg) => svg.findAll((child) => child.tagName.toLowerCase() === 'path').length === 4,
            ),
          'bare UniversalDirIcon SVG',
        );
        expect((prismSvg.parentNode as MiniElement | null)?.className ?? '').not.toContain(
          'border-border',
        );
      } finally {
        await act(async () => root.unmount());
        activeDom.doc.body.removeChild(host);
      }
    }
  });
});
