import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ImportCandidate, UpstreamSummary } from '@/lib/api';
import { validateProjectId } from '@/lib/format';
import { buildImportUpstreamDef } from '@/lib/import-helpers';
import { zhCNImport } from '@/locales/zh-CN/import';
import {
  buildImportCardGroups,
  buildImportNormalizeTooltip,
  buildSideBySideConfigComparison,
  canSelectImportRow,
  detectDuplicateSelectedKeys,
  type EditableImportCardState,
  extractImportClientName,
  findManagedUpstream,
  formatRedactedImportEndpoint,
  formatVariantClientsLabel,
  formatVariantPathSummary,
  isImportRowEffectivelySelected,
  patchImportRowTarget,
  resolveImportCardPrimaryBadge,
  shortenImportPath,
  toRedactedComparableConfig,
} from '@/pages/import-page';

import { makeUpstreamSummary } from '@/test-utils/fixtures';

function makeCandidate(overrides: Partial<ImportCandidate>): ImportCandidate {
  const base: ImportCandidate = {
    rawName: 'postgres-dev',
    suggestedName: 'postgres-dev',
    suggestedScope: 'acme-api',
    sourceLabel: 'Claude Code (.mcp.json)',
    clientName: 'Claude Code',
    scopeKind: 'project',
    sourcePath: '/workspace/acme-api/.mcp.json',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/postgres-mcp', 'postgresql://app:test_secret_123@127.0.0.1:5432/acme'],
    env: {},
    headers: {},
    suggestedShare: 'session',
    enabled: true,
    fingerprint: 'fp_pg_1',
    warnings: [],
    redacted: {
      command: 'npx',
      args: ['-y', '@example/postgres-mcp', 'postgresql://app:••••••••@127.0.0.1:5432/acme'],
      env: {},
      headers: {},
      endpointSummary: 'npx -y @example/postgres-mcp postgresql://app:••••••••@127.0.0.1:5432/acme',
    },
    ...overrides,
  };
  return base;
}

function makeExistingUpstream(overrides: Partial<UpstreamSummary>): UpstreamSummary {
  return makeUpstreamSummary({
    serviceId: 'global/svc-search',
    scope: 'global',
    name: 'svc-search',
    title: null,
    transport: 'http',
    status: 'ready',
    health: 'ready',
    exposedTools: 6,
    totalTools: 6,
    definition: {
      transport: 'http',
      url: 'https://ov.example.com/mcp',
      headers: {
        Authorization: '••••••••',
        'X-Profile': 'prod',
      },
    },
    ...overrides,
  });
}

describe('import-page deduplication, mtime preselection, diff redaction and collision guard', () => {
  it('merges identical fingerprints into a single merged card and preserves single cards', () => {
    const candidates: ImportCandidate[] = [
      makeCandidate({
        suggestedScope: 'global',
        suggestedName: 'github-mcp',
        transport: 'http',
        command: undefined,
        args: [],
        url: 'https://mcp.example.com/github',
        sourceLabel: 'Claude Code (用户级)',
        sourcePath: '/Users/<user>/.claude.json',
        fingerprint: 'fp_gh_same',
      }),
      makeCandidate({
        suggestedScope: 'global',
        suggestedName: 'github-mcp',
        transport: 'http',
        command: undefined,
        args: [],
        url: 'https://mcp.example.com/github',
        sourceLabel: 'Codex (用户级)',
        sourcePath: '/Users/<user>/.codex/config.toml',
        fingerprint: 'fp_gh_same',
      }),
      makeCandidate({
        suggestedScope: 'acme-api',
        suggestedName: 'figma-mcp',
        transport: 'http',
        command: undefined,
        args: [],
        url: 'https://mcp.example.com/figma',
        sourceLabel: 'Cursor (.cursor/mcp.json)',
        sourcePath: '/workspace/acme-api/.cursor/mcp.json',
        fingerprint: 'fp_figma_only',
      }),
    ];

    const groups = buildImportCardGroups(candidates, []);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.kind).toBe('merged');
    expect(groups[0]?.rawCount).toBe(2);
    expect(groups[0]?.variants).toHaveLength(1);
    expect(groups[0]?.variants[0]?.sources).toHaveLength(2);

    expect(groups[1]?.kind).toBe('single');
    expect(groups[1]?.rawCount).toBe(1);
  });

  it('orders conflict variants by latest sourceModifiedAt and preselects the newest source', () => {
    const olderCursor = makeCandidate({
      sourceLabel: 'Cursor (.cursor/mcp.json)',
      sourcePath: '/workspace/acme-api/.cursor/mcp.json',
      args: ['-y', '@example/postgres-mcp', 'postgresql://dev:old_pw@127.0.0.1:5432/dev'],
      fingerprint: 'fp_old',
      sourceModifiedAt: 1_700_000_000_000,
    });
    const newerClaude = makeCandidate({
      sourceLabel: 'Claude Code (.mcp.json)',
      sourcePath: '/workspace/acme-api/.mcp.json',
      args: ['-y', '@example/postgres-mcp', 'postgresql://app:new_pw@127.0.0.1:5432/acme'],
      fingerprint: 'fp_new',
      sourceModifiedAt: 1_700_086_400_000,
    });

    const groups = buildImportCardGroups([olderCursor, newerClaude], []);
    expect(groups).toHaveLength(1);
    const [conflict] = groups;
    if (!conflict) throw new Error('expected conflict group');
    expect(conflict.kind).toBe('conflict');
    expect(conflict.defaultVariantIndex).toBe(0);
    expect(conflict.variants).toHaveLength(2);
    expect(conflict.variants[0]?.fingerprint).toBe('fp_new');
    expect(conflict.variants[0]?.representative.sourceLabel).toBe('Claude Code (.mcp.json)');
    expect(conflict.variants[1]?.fingerprint).toBe('fp_old');
  });

  it('detects existing managed upstreams and computes redacted diffs without leaking secrets', () => {
    const existingItem = makeExistingUpstream({});
    const existing = [existingItem];
    const scannedManaged = makeCandidate({
      suggestedScope: 'Global',
      suggestedName: 'svc-search',
      transport: 'http',
      command: undefined,
      args: [],
      url: 'https://ov.example.com/mcp',
      headers: {
        Authorization: 'Bearer zv_secret_live_token_999999',
        'X-Profile': 'staging',
      },
      redacted: {
        args: [],
        url: 'https://ov.example.com/mcp',
        env: {},
        headers: {
          Authorization: '••••••••',
          'X-Profile': 'staging',
        },
        endpointSummary: 'https://ov.example.com/mcp',
      },
      fingerprint: 'fp_ov_scan',
    });

    const groups = buildImportCardGroups([scannedManaged], existing);
    expect(groups[0]?.initialManagedUpstream?.name).toBe('svc-search');
    expect(findManagedUpstream('global', 'Svc-Search', existing)?.name).toBe('svc-search');

    const comparison = buildSideBySideConfigComparison([
      existingItem.definition,
      toRedactedComparableConfig(scannedManaged),
    ]);
    const serialized = JSON.stringify(comparison);
    expect(serialized).not.toContain('zv_secret_live_token_999999');
    const diffFields = comparison.filter((r) => r.differs);
    expect(diffFields).toHaveLength(1);
    expect(diffFields[0]).toEqual({
      key: 'headers.X-Profile',
      values: ['prod', 'staging'],
      differs: true,
    });
  });

  it('reads backend-redacted endpoint summary and fields without exposing raw candidate secrets', () => {
    const candidate = makeCandidate({
      transport: 'stdio',
      command: 'npx',
      args: [
        '-y',
        'mcp-remote',
        'https://mcp.example.com/sse?token=test_q_tok',
        '--token',
        'test_space_tok',
      ],
      env: {
        DATABASE_URL: 'postgres://app:test_env_pw@127.0.0.1:5432/core',
      },
      headers: {
        Cookie: 'sid=test_cookie_val',
      },
      redacted: {
        command: 'npx',
        args: [
          '-y',
          'mcp-remote',
          'https://mcp.example.com/sse?token=••••••••',
          '--token',
          '••••••••',
        ],
        env: {
          DATABASE_URL: 'postgres://app:••••••••@127.0.0.1:5432/core',
        },
        headers: {
          Cookie: '••••••••',
        },
        endpointSummary:
          'npx -y mcp-remote https://mcp.example.com/sse?token=•••••••• --token ••••••••',
      },
    });

    const endpoint = formatRedactedImportEndpoint(candidate);
    expect(endpoint).toBe(
      'npx -y mcp-remote https://mcp.example.com/sse?token=•••••••• --token ••••••••',
    );
    expect(endpoint).not.toContain('test_q_tok');
    expect(endpoint).not.toContain('test_space_tok');

    const rows = buildSideBySideConfigComparison([toRedactedComparableConfig(candidate)]);
    const byKey = new Map(rows.map((r) => [r.key, r]));
    expect(byKey.get('args')?.values[0]).toBe(
      '-y mcp-remote https://mcp.example.com/sse?token=•••••••• --token ••••••••',
    );
    expect(byKey.get('env.DATABASE_URL')?.values[0]).toBe(
      'postgres://app:••••••••@127.0.0.1:5432/core',
    );
    expect(byKey.get('headers.Cookie')?.values[0]).toBe('••••••••');
    expect(JSON.stringify(rows)).not.toContain('test_env_pw');
    expect(JSON.stringify(rows)).not.toContain('test_cookie_val');
  });

  it('flags duplicate (scope, name) across selected rows and ignores unselected rows', () => {
    const groups = buildImportCardGroups([
      makeCandidate({ suggestedScope: 'acme-api', suggestedName: 'db-main', fingerprint: 'fp1' }),
      makeCandidate({ suggestedScope: 'acme-api', suggestedName: 'db-ro', fingerprint: 'fp2' }),
      makeCandidate({ suggestedScope: 'global', suggestedName: 'db-main', fingerprint: 'fp3' }),
    ]);
    const [g0, g1, g2] = groups;
    if (!g0 || !g1 || !g2) throw new Error('expected three groups');

    const rows: Record<string, EditableImportCardState> = {
      [g0.id]: {
        selected: true,
        scope: 'acme-api',
        name: 'postgres-shared',
        share: 'session',
        chosenVariantIndex: 0,
        editOpen: false,
        diffOpen: false,
        diffTab: 'conflict',
        testState: 'idle',
      },
      [g1.id]: {
        selected: true,
        scope: 'ACME-API',
        name: 'postgres-shared',
        share: 'session',
        chosenVariantIndex: 0,
        editOpen: false,
        diffOpen: false,
        diffTab: 'conflict',
        testState: 'idle',
      },
      [g2.id]: {
        selected: false,
        scope: 'acme-api',
        name: 'postgres-shared',
        share: 'session',
        chosenVariantIndex: 0,
        editOpen: false,
        diffOpen: false,
        diffTab: 'conflict',
        testState: 'idle',
      },
    };

    const dupes = detectDuplicateSelectedKeys(groups, rows, [{ id: 'acme-api' }]);
    expect(dupes.has(g0.id)).toBe(true);
    expect(dupes.has(g1.id)).toBe(true);
    expect(dupes.has(g2.id)).toBe(false);

    // Cross-scope duplicate names also collide under single-track global.json
    const crossScopeDupes = detectDuplicateSelectedKeys(
      groups,
      { ...rows, [g1.id]: { ...rows[g1.id], scope: 'global' } },
      [{ id: 'acme-api' }],
    );
    expect(crossScopeDupes.has(g0.id)).toBe(true);
    expect(crossScopeDupes.has(g1.id)).toBe(true);

    // buildImportUpstreamDef emits unified projectScope for global and project targets
    const cand = makeCandidate({});
    expect(buildImportUpstreamDef(cand, 'session', 'global').projectScope).toEqual({
      mode: 'all',
      projects: [],
    });
    expect(buildImportUpstreamDef(cand, 'session', 'acme-api').projectScope).toEqual({
      mode: 'selected',
      projects: ['acme-api'],
    });
  });

  it('extracts client display names and shortens home directory paths cleanly', () => {
    expect(extractImportClientName('Claude Code (.mcp.json)')).toBe('Claude Code');
    expect(extractImportClientName('Codex (用户级)')).toBe('Codex');
    expect(shortenImportPath('C:\\Users\\<user>\\.claude.json')).toBe('~/.claude.json');
    expect(shortenImportPath('/home/<user>/.codex/config.toml')).toBe('~/.codex/config.toml');
  });

  it('builds aligned side-by-side comparison fields with highlights and redaction', () => {
    const existingItem = makeExistingUpstream({});
    const incoming = makeCandidate({
      transport: 'http',
      command: undefined,
      args: [],
      url: 'https://ov.example.com/mcp',
      headers: {
        Authorization: 'Bearer zv_secret_live_token_999999',
        'X-Profile': 'staging',
        'X-Region': 'cn',
      },
      redacted: {
        args: [],
        url: 'https://ov.example.com/mcp',
        env: {},
        headers: {
          Authorization: '••••••••',
          'X-Profile': 'staging',
          'X-Region': 'cn',
        },
        endpointSummary: 'https://ov.example.com/mcp',
      },
    });

    const rows = buildSideBySideConfigComparison([
      existingItem.definition,
      toRedactedComparableConfig(incoming),
    ]);
    const byKey = new Map(rows.map((r) => [r.key, r]));

    expect(byKey.get('transport')).toEqual({
      key: 'transport',
      values: ['http', 'http'],
      differs: false,
    });
    expect(byKey.get('url')).toEqual({
      key: 'url',
      values: ['https://ov.example.com/mcp', 'https://ov.example.com/mcp'],
      differs: false,
    });
    expect(byKey.get('headers.Authorization')).toEqual({
      key: 'headers.Authorization',
      values: ['••••••••', '••••••••'],
      differs: false,
    });
    expect(byKey.get('headers.X-Profile')).toEqual({
      key: 'headers.X-Profile',
      values: ['prod', 'staging'],
      differs: true,
    });
    expect(byKey.get('headers.X-Region')).toEqual({
      key: 'headers.X-Region',
      values: [null, 'cn'],
      differs: true,
    });
    expect(JSON.stringify(rows)).not.toContain('zv_secret_live_token_999999');
  });

  it('expands full client names and path summaries instead of hiding counts behind +1', () => {
    const twoSources = [
      { sourceLabel: 'Codex (用户级)', sourcePath: 'C:\\Users\\<user>\\.codex\\config.toml' },
      { sourceLabel: 'Cursor (.cursor/mcp.json)', sourcePath: '/workspace/app/.cursor/mcp.json' },
    ];
    expect(formatVariantClientsLabel(twoSources).label).toBe('Codex / Cursor');
    expect(formatVariantPathSummary(twoSources).label).toBe('~/.codex/config.toml 等 2 处相同');

    const fourSources = [
      ...twoSources,
      { sourceLabel: 'Claude Code (.mcp.json)', sourcePath: '/workspace/app/.mcp.json' },
      { sourceLabel: 'Windsurf (用户级)', sourcePath: '/Users/<user>/.codeium/mcp.json' },
    ];
    const fourLabel = formatVariantClientsLabel(fourSources);
    expect(fourLabel.label).toBe('Codex / Cursor / Claude Code 等 4 端');
    expect(fourLabel.title).toContain('Windsurf');
  });

  it('picks at most one meaningful card badge and builds compact normalization tooltips', () => {
    const managed = makeExistingUpstream({});
    expect(
      resolveImportCardPrimaryBadge({
        isConflict: true,
        variantCount: 2,
        managedUpstream: managed,
        kind: 'conflict',
        rawCount: 2,
      }),
    ).toEqual({ label: '2 端差异', variant: 'warning' });

    expect(
      resolveImportCardPrimaryBadge({
        isConflict: false,
        variantCount: 1,
        managedUpstream: managed,
        kind: 'merged',
        rawCount: 3,
      }),
    ).toEqual({ label: '已托管', variant: 'secondary' });

    expect(
      resolveImportCardPrimaryBadge({
        isConflict: false,
        variantCount: 1,
        managedUpstream: null,
        kind: 'merged',
        rawCount: 3,
      }),
    ).toEqual({ label: '合并 3 端定义', variant: 'secondary' });

    expect(
      resolveImportCardPrimaryBadge({
        isConflict: false,
        variantCount: 1,
        managedUpstream: null,
        kind: 'single',
        rawCount: 1,
      }),
    ).toBeNull();

    expect(
      buildImportNormalizeTooltip({
        rawName: 'My_DB.Server',
        suggestedName: 'my-db-server',
        warnings: ['包含特殊字符已规整'],
      }),
    ).toBe('名称已规整：My_DB.Server → my-db-server\n包含特殊字符已规整');
    expect(
      buildImportNormalizeTooltip({
        rawName: 'github-mcp',
        suggestedName: 'github-mcp',
        warnings: [],
      }),
    ).toBeNull();
  });

  it('rejects reserved global and __global__ project IDs case-insensitively', () => {
    expect(validateProjectId('global')).toContain('保留名称');
    expect(validateProjectId('Global')).toContain('保留名称');
    expect(validateProjectId('__global__')).toContain('__global__');
    expect(validateProjectId('__GLOBAL__')).toContain('__global__');
    expect(validateProjectId('my_project-01')).toBeNull();
  });

  it('prevents ghost selection when editing scope/name into an existing managed upstream', () => {
    const existing = [
      makeExistingUpstream({ scope: 'global', name: 'svc-search' }),
      makeExistingUpstream({
        scope: 'global',
        name: 'postgres-dev',
        projectScope: { mode: 'selected', projects: ['acme-api'] },
      }),
    ];
    const projects = [{ id: 'acme-api' }];
    const baseRow: EditableImportCardState = {
      selected: true,
      scope: 'global',
      name: 'fresh-svc',
      share: 'global',
      chosenVariantIndex: 0,
      editOpen: true,
      diffOpen: false,
      diffTab: 'managed',
      testState: 'idle',
    };

    expect(canSelectImportRow(baseRow, existing, projects)).toBe(true);
    expect(isImportRowEffectivelySelected(baseRow, existing, projects)).toBe(true);

    // Renaming to collide with a managed service (case-insensitively) clears selected immediately
    const collidedByName = patchImportRowTarget(
      baseRow,
      { name: 'Svc-Search' },
      existing,
      projects,
    );
    expect(collidedByName.selected).toBe(false);
    expect(canSelectImportRow(collidedByName, existing, projects)).toBe(false);
    expect(isImportRowEffectivelySelected(collidedByName, existing, projects)).toBe(false);

    // Changing scope to collide with a managed project service also clears selected immediately
    const collidedByScope = patchImportRowTarget(
      { ...baseRow, name: 'postgres-dev', selected: true },
      { scope: 'ACME-API' },
      existing,
      projects,
    );
    expect(collidedByScope.selected).toBe(false);

    // Renaming back to a non-conflicting name re-enables selection without restoring a ghost check
    const renamedBack = patchImportRowTarget(
      collidedByName,
      { name: 'svc-search-v2' },
      existing,
      projects,
    );
    expect(renamedBack.selected).toBe(false);
    expect(canSelectImportRow(renamedBack, existing, projects)).toBe(true);

    // Even with stale dirty selected: true, unified checks and duplicate detection exclude it
    const ghostRow: EditableImportCardState = { ...collidedByName, selected: true };
    expect(isImportRowEffectivelySelected(ghostRow, existing, projects)).toBe(false);
    const groups = buildImportCardGroups([
      makeCandidate({ suggestedScope: 'global', suggestedName: 'svc-search', fingerprint: 'fp1' }),
      makeCandidate({ suggestedScope: 'global', suggestedName: 'other', fingerprint: 'fp2' }),
    ]);
    const dupes = detectDuplicateSelectedKeys(
      groups,
      { [groups[0].id]: ghostRow, [groups[1].id]: { ...ghostRow } },
      projects,
      existing,
    );
    expect(dupes.size).toBe(0);

    // Keep managed diff badge aligned with disabled selection semantics
    const diffSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/import-diff-panel.tsx'),
      'utf8',
    );
    expect(diffSrc).toContain("t('import.diff.renameToImport')");
    expect(zhCNImport['import.diff.renameToImport']).not.toContain('勾选导入后将覆盖');
    expect(zhCNImport['import.diff.renameToImport']).toContain('改名或改生效范围后可导入');
  });
});
