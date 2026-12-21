import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type {
  InstallSkillResponse,
  SkillClientDto,
  SkillDetailResponse,
  SkillImportInspectionDto,
  SkillSecurityWarningDto,
  SkillSummaryDto,
  ToggleAllClientsResponse,
} from '@/lib/skills-api';
import { appToast, ToastHost } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  readSkillFile: vi.fn(),
  listSkillTags: vi.fn(),
  listSkillClients: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  inspectGitSkills: vi.fn(),
  openSkillPath: vi.fn(),
  revealDirectory: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    fetchSkillDetail: mocks.fetchSkillDetail,
    readSkillFile: mocks.readSkillFile,
    listSkillTags: mocks.listSkillTags,
    listSkillClients: mocks.listSkillClients,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
    inspectGitSkills: mocks.inspectGitSkills,
    openSkillPath: mocks.openSkillPath,
    revealDirectory: mocks.revealDirectory,
  };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});

import { SkillAddModal } from './SkillAddModal';
import { SkillDetailView } from './SkillDetailView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function invokeInputChange(input: MiniElement, value: string) {
  const propsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (input as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  const onChange = reactProps?.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

const ALL_SECURITY_CODES = [
  'secret_leak',
  'risky_command',
  'symlink_escape',
  'dynamic_shell_preprocess',
  'frontmatter_hooks',
  'broad_allowed_tools',
  'invisible_unicode',
  'hidden_prompt_injection',
] as const;

function makeAllSecurityWarnings(): SkillSecurityWarningDto[] {
  return ALL_SECURITY_CODES.map((code, idx) => ({
    severity: 'warning',
    category: code,
    code,
    filePath: idx === 2 ? 'bad-link' : 'SKILL.md',
    line: idx === 2 ? 0 : idx + 2,
    message: `raw-${code}`,
    excerpt: `excerpt-${idx}`,
  }));
}

function makeSkill(): SkillSummaryDto {
  return {
    id: 'skill-1',
    dirName: 'boundary-skill',
    displayName: 'Boundary Skill',
    variantNote: null,
    description: 'Verifies boundary behaviors',
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'h1',
    libraryDir: '/library/boundary-skill',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    indirectClients: ['codex'],
    hasStaleCopy: false,
    hasBrokenLink: false,
    installs: [
      {
        id: 'inst-shared',
        skillId: 'skill-1',
        targetKind: 'shared',
        targetId: 'shared',
        targetClientId: '',
        targetName: 'Shared Directory',
        iconId: 'shared',
        targetPath: '/mock/.agents/skills/boundary-skill',
        mode: 'link',
        fallbackReason: null,
        health: 'ok',
        readsShared: false,
        gitExcluded: false,
        scopeConflict: null,
        contentHash: 'h1',
        installedAt: 1700000000,
      },
    ],
  };
}

function makeClientTargets(): SkillClientDto[] {
  return [
    {
      id: 'shared',
      targetKind: 'shared',
      displayName: 'Shared Directory',
      iconId: 'shared',
      isCustom: false,
      readsShared: false,
      readsGlobalUniversal: false,
      readsProjectUniversal: true,
      junctionCompatible: true,
      scopePrecedence: 'project_over_user',
      detected: true,
      globalDir: '/mock/.agents/skills',
      defaultGlobalDir: '/mock/.agents/skills',
      projectRelDir: '.agents/skills',
      hasPathOverride: false,
    },
    {
      id: 'codex',
      targetKind: 'client',
      displayName: 'Codex',
      iconId: 'codex',
      isCustom: false,
      readsShared: true,
      readsGlobalUniversal: true,
      readsProjectUniversal: true,
      junctionCompatible: true,
      scopePrecedence: 'project_over_user',
      detected: true,
      globalDir: '/mock/.codex/skills',
      defaultGlobalDir: '/mock/.codex/skills',
      projectRelDir: '.codex/skills',
      hasPathOverride: false,
    },
    {
      id: 'antigravity',
      targetKind: 'client',
      displayName: 'Antigravity',
      iconId: 'antigravity',
      isCustom: false,
      readsShared: true,
      readsGlobalUniversal: false,
      readsProjectUniversal: true,
      junctionCompatible: false,
      scopePrecedence: 'project_over_user',
      detected: true,
      globalDir: '/mock/.gemini/config/skills',
      defaultGlobalDir: '/mock/.gemini/config/skills',
      projectRelDir: '.agents/skills',
      hasPathOverride: false,
    },
  ];
}

describe('Wave 2A Library, Client Capability & Security Warning UI', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
    });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
    vi.unstubAllGlobals();
  });

  it('follows readsGlobalUniversal over readsShared in SkillDetailView and surfaces fallbackReason/reloadHint toasts', async () => {
    const targets = makeClientTargets();
    mocks.fetchSkillDetail.mockResolvedValue({
      skill: makeSkill(),
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 12, contentHash: 'h1' }],
      versions: [],
    } satisfies SkillDetailResponse);
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      content: '# Audit',
      contentHash: 'h1',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: 7,
    });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.listSkillClients.mockResolvedValue({ targets });

    const infoSpy = vi.spyOn(appToast, 'info');
    const successSpy = vi.spyOn(appToast, 'success');

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView skillId="skill-1" onBack={vi.fn()} />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Antigravity has readsGlobalUniversal=false and must stay not_installed even if shared is installed
    const codexBtn = must(
      container.findFirst((el) => el.getAttribute('data-strip-client-id') === 'codex'),
      'codex button',
    );
    const agBtn = must(
      container.findFirst((el) => el.getAttribute('data-strip-client-id') === 'antigravity'),
      'antigravity button',
    );
    expect(codexBtn.getAttribute('data-client-status')).toBe('via_shared');
    expect(agBtn.getAttribute('data-client-status')).toBe('not_installed');

    // Fallback install triggers info toast without exposing raw enum code
    mocks.installSkill.mockResolvedValueOnce({
      ok: true,
      install: null,
      fallbackReason: 'windows_junction_incompatible',
      conflict: null,
    } satisfies InstallSkillResponse);
    await act(async () => {
      agBtn.click();
    });
    await flush();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('Antigravity'),
      enBundle.messages['skills.fallback.windowsJunctionIncompatible'],
    );

    // Normal install triggers success toast with reloadHint
    mocks.installSkill.mockResolvedValueOnce({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    } satisfies InstallSkillResponse);
    await act(async () => {
      codexBtn.click();
    });
    await flush();
    expect(successSpy).toHaveBeenCalledWith(
      expect.stringContaining('Codex'),
      enBundle.messages['skills.toast.reloadHint'],
    );

    // Toggle All returning fallbackReasons triggers summarized fallback info toast
    mocks.toggleAllSkillClients.mockResolvedValueOnce({
      enabled: true,
      installedTargets: ['shared', 'antigravity'],
      removedTargets: [],
      skippedSharedReaders: ['codex'],
      conflicts: [],
      fallbackReasons: ['antigravity: windows_junction_incompatible'],
    } satisfies ToggleAllClientsResponse);
    const allBtn = must(
      container.findFirst((el) => el.getAttribute('data-strip-all') === 'true'),
      'all btn',
    );
    await act(async () => {
      allBtn.click();
    });
    await flush();
    expect(infoSpy).toHaveBeenLastCalledWith(
      enBundle.messages['skills.library.allEnabledToast'],
      enBundle.messages['skills.fallback.windowsJunctionIncompatible'],
    );

    infoSpy.mockRestore();
    successSpy.mockRestore();
  });

  it('renders localized labels and hints for all 8 security warning codes in SkillAddModal', async () => {
    const warnings = makeAllSecurityWarnings();
    mocks.inspectGitSkills.mockResolvedValue({
      stagingId: 'stg-1',
      sourceType: 'git',
      sourceRef: 'acme/repo',
      sourceCommit: 'abc',
      fallbackReason: null,
      candidates: [
        {
          subpath: 'skills/audit',
          dirName: 'audit',
          displayName: 'Audit',
          description: 'Security test',
          tags: [],
          contentHash: 'h1',
          fileCount: 2,
          totalBytes: 512,
          warnings,
        },
      ],
    } satisfies SkillImportInspectionDto);

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillAddModal open onOpenChange={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    await act(async () => {
      invokeInputChange(
        must(
          container.findFirst((el) => el.getAttribute('data-add-git-input') === 'true'),
          'git input',
        ),
        'acme/repo',
      );
    });
    await act(async () => {
      must(
        container.findFirst((el) => el.getAttribute('data-add-git-inspect') === 'true'),
        'inspect btn',
      ).click();
    });
    await flush();

    const addWarnings = must(
      container.findFirst((el) => el.getAttribute('data-add-security-warnings') === 'true'),
      'add security warnings',
    );
    expect(addWarnings.textContent).toContain(enBundle.messages['skills.security.secretLeakLabel']);
    expect(addWarnings.textContent).toContain(
      enBundle.messages['skills.security.dynamicShellPreprocessLabel'],
    );
    expect(addWarnings.textContent).toContain(
      enBundle.messages['skills.security.frontmatterHooksLabel'],
    );
    expect(addWarnings.textContent).toContain(
      enBundle.messages['skills.security.invisibleUnicodeLabel'],
    );
    expect(addWarnings.textContent).toContain(
      enBundle.messages['skills.security.hiddenPromptInjectionLabel'],
    );
    for (const code of ALL_SECURITY_CODES) {
      expect(addWarnings.textContent).not.toContain(code);
    }
  });
});
