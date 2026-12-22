import { describe, expect, it } from 'vitest';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import type { AggregatedLocalSkillGroup } from './local-skill-aggregation';
import {
  buildLocalGroupMigratePlan,
  collectLocalGroupAdoptPlan,
  partitionLocalScopeSkills,
  partitionLocalSkills,
} from './local-skill-groups';
import type { LocalSkillSelectionItem } from './local-skills-helpers';

function makeClient(
  targetId: string,
  displayName: string,
  rootDir?: string,
): ClientInstalledViewDto {
  const isShared = targetId === 'shared';
  return {
    targetId,
    targetKind: isShared ? 'shared' : 'client',
    displayName,
    iconId: targetId,
    rootDir: rootDir ?? (isShared ? '/mock/.agents/skills' : `/mock/.${targetId}/skills`),
    entries: [],
  } as ClientInstalledViewDto;
}

function makeEntry(
  dirName: string,
  targetId: string,
  overrides: Partial<ScannedInstalledEntryDto> = {},
): ScannedInstalledEntryDto {
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: '',
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: targetId === 'shared' ? 'shared' : targetId,
    targetName: targetId === 'shared' ? 'Shared Directory' : targetId,
    iconId: targetId,
    path: overrides.path ?? `/mock/.${targetId}/skills/${dirName}`,
    isLink: overrides.isLink ?? false,
    isDanglingLink: overrides.isDanglingLink ?? false,
    linkTarget: overrides.linkTarget ?? null,
    canonicalPath: overrides.canonicalPath ?? null,
    contentHash: overrides.contentHash ?? `hash-${dirName}`,
    fileCount: 1,
    totalBytes: 120,
    mtimeSecs: 1000,
    isManaged: overrides.isManaged ?? false,
    librarySkillId: overrides.librarySkillId ?? null,
    status: overrides.status ?? (overrides.librarySkillId ? 'ok' : 'unmanaged'),
    hasLibraryConflict: overrides.hasLibraryConflict ?? false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeGroup(
  dirName: string,
  clientIds: readonly string[],
  overrides: Partial<AggregatedLocalSkillGroup> & {
    entryOverrides?: Partial<ScannedInstalledEntryDto>;
  } = {},
): AggregatedLocalSkillGroup {
  const shared = makeClient('shared', 'Shared Directory');
  const locations = clientIds.map((cid) => {
    const client = cid === 'shared' ? shared : makeClient(cid, cid);
    const entry = makeEntry(dirName, cid, {
      librarySkillId: overrides.librarySkillId ?? null,
      isManaged: Boolean(overrides.librarySkillId),
      ...overrides.entryOverrides,
    });
    return {
      client,
      entry,
      clientLabel: client.displayName,
      isShared: cid === 'shared',
      readsGlobalUniversal: true,
    };
  });

  return {
    key: `skill:${dirName}`,
    dirName,
    title: overrides.title ?? dirName,
    description: '',
    kind: overrides.kind ?? 'same_source',
    locations,
    primary: locations[0],
    inLibrary: overrides.inLibrary ?? Boolean(overrides.librarySkillId),
    distinctVersionCount: overrides.distinctVersionCount ?? 1,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: null,
    hasUniversalLocation: locations.some((l) => l.isShared),
    ...overrides,
  };
}

describe('local-skill-groups smart partitioning and batch planners', () => {
  it('groups repo -> plugin (with Windows paths & prefix merge) -> prefix -> standalone in deterministic order', () => {
    const sourceRefs = new Map<string, string>([
      ['lib-1', 'https://github.com/vercel-labs/agent-skills.git'],
      ['lib-2', 'git@github.com:vercel-labs/agent-skills.git'],
      ['lib-gitlab', 'https://gitlab.example.com/org/solo-repo.git'],
    ]);

    const items: AggregatedLocalSkillGroup[] = [
      // Repo group beats plugin path + prefix
      makeGroup('canva-repo-copy', ['shared'], {
        librarySkillId: 'lib-1',
        entryOverrides: { canonicalPath: 'D:\\MockWorkspace\\.gemini\\plugins\\canva\\skills\\x' },
      }),
      makeGroup('react-best-practices', ['claude-code'], {
        librarySkillId: 'lib-2',
      }),
      // Singleton repo falls back to standalone (cannot become named group)
      makeGroup('solo-repo-skill', ['cursor'], {
        librarySkillId: 'lib-gitlab',
      }),
      // 1 plugin entry + 2 prefix entries merge into plugin:canva (count 3)
      makeGroup('design-feedback', ['shared'], {
        entryOverrides: {
          canonicalPath: 'D:\\MockWorkspace\\.gemini\\config\\plugins\\canva\\skills\\feedback',
        },
      }),
      makeGroup('canva-brand-check', ['shared']),
      makeGroup('canva-cli', ['shared']),
      // Plugin with 2 items (count 2)
      makeGroup('workers-dev', ['shared'], {
        entryOverrides: { path: '/mock/dev/.claude/plugins/cloudflare/skills/workers-dev' },
      }),
      makeGroup('workers-kv', ['shared'], {
        entryOverrides: { linkTarget: '/mock/dev/.claude/plugins/cloudflare/skills/workers-kv' },
      }),
      // Prefix groups: lark (3) > dingtalk (2), ties alphabetically if same count
      makeGroup('dingtalk-doc', ['shared']),
      makeGroup('lark_doc', ['shared']),
      makeGroup('lark-im', ['shared']),
      makeGroup('dingtalk-chat', ['shared']),
      makeGroup('lark-wiki', ['shared']),
      // Standalone: 1-char prefix and singleton prefix and plain name
      makeGroup('a-single', ['shared']),
      makeGroup('a-pair', ['shared']),
      makeGroup('unique-solo', ['shared']),
      makeGroup('custom-only', ['shared']),
    ];

    const res = partitionLocalSkills(items, sourceRefs);
    expect(res.hasGroups).toBe(true);
    expect(res.sections.map((s) => [s.kind, s.key, s.title, s.items.length])).toEqual([
      ['repo', 'repo:vercel-labs/agent-skills', 'vercel-labs/agent-skills', 2],
      ['plugin', 'plugin:canva', 'canva', 3],
      ['plugin', 'plugin:cloudflare', 'cloudflare', 2],
      ['prefix', 'prefix:lark', 'lark', 3],
      ['prefix', 'prefix:dingtalk', 'dingtalk', 2],
      ['standalone', 'standalone', '', 5],
    ]);

    expect(res.sections[0].avatarUrl).toBe('https://github.com/vercel-labs.png?size=96');
    expect(res.sections[1].items.map((g) => g.dirName)).toEqual([
      'design-feedback',
      'canva-brand-check',
      'canva-cli',
    ]);
    // Standalone preserves original relative order
    expect(res.sections[5].items.map((g) => g.dirName)).toEqual([
      'solo-repo-skill',
      'a-single',
      'a-pair',
      'unique-solo',
      'custom-only',
    ]);
  });

  it('merges 1 plugin skill + 1 matching prefix skill into one >=2 plugin section', () => {
    const res = partitionLocalSkills([
      makeGroup('hypit-export', ['shared']),
      makeGroup('video-author', ['shared'], {
        entryOverrides: { canonicalPath: '/mock/.config/plugins/hypit/skills/video-author' },
      }),
    ]);

    expect(res.hasGroups).toBe(true);
    expect(res.sections).toHaveLength(1);
    expect(res.sections[0].kind).toBe('plugin');
    expect(res.sections[0].key).toBe('plugin:hypit');
    expect(res.sections[0].items.map((g) => g.dirName)).toEqual(['video-author', 'hypit-export']);
  });

  it('returns flat fallback when no multi-skill group reaches >= 2 items', () => {
    const res = partitionLocalSkills([
      makeGroup('alpha-only', ['cursor']),
      makeGroup('beta-only', ['claude-code']),
      makeGroup('gamma', ['shared']),
    ]);

    expect(res.hasGroups).toBe(false);
    expect(res.sections).toHaveLength(1);
    expect(res.sections[0].kind).toBe('standalone');
    expect(res.sections[0].items).toHaveLength(3);
  });

  it('supports single-client LocalSkillSelectionItem lists and non-GitHub hosts', () => {
    const client = makeClient('claude-code', 'Claude Code');
    const sourceRefs = new Map([
      ['s1', 'https://git.internal.corp/team/kit.git'],
      ['s2', 'https://git.internal.corp/team/kit.git'],
    ]);
    const singleItems: LocalSkillSelectionItem[] = [
      { client, entry: makeEntry('one', 'claude-code', { librarySkillId: 's1', isManaged: true }) },
      { client, entry: makeEntry('two', 'claude-code', { librarySkillId: 's2', isManaged: true }) },
      { client, entry: makeEntry('lark-doc', 'claude-code') },
      { client, entry: makeEntry('lark-base', 'claude-code') },
    ];

    const res = partitionLocalSkills(singleItems, sourceRefs);
    expect(res.hasGroups).toBe(true);
    expect(res.sections[0].kind).toBe('repo');
    expect(res.sections[0].title).toBe('git.internal.corp/team/kit');
    expect(res.sections[0].avatarUrl).toBeUndefined();
    expect(res.sections[1].kind).toBe('prefix');
    expect(res.sections[1].title).toBe('lark');
  });

  it('lowercases mixed-case GitHub repo keys to match Library canonical repo:<lowercase>', () => {
    const sourceRefs = new Map([
      ['lib-1', 'https://github.com/Anthropics/Skills.git'],
      ['lib-2', 'git@github.com:Anthropics/Skills.git'],
    ]);
    const res = partitionLocalSkills(
      [
        makeGroup('alpha', ['shared'], { librarySkillId: 'lib-1' }),
        makeGroup('beta', ['shared'], { librarySkillId: 'lib-2' }),
      ],
      sourceRefs,
    );
    expect(res.sections[0]?.kind).toBe('repo');
    expect(res.sections[0]?.key).toBe('repo:anthropics/skills');
    expect(res.sections[0]?.title).toBe('Anthropics/Skills');
  });

  it('computes group adopt candidates and batch migrate eligibility accurately', () => {
    const shared = makeClient('shared', 'Shared Directory');
    const cursor = makeClient('cursor', 'Cursor');
    const claude = makeClient('claude-code', 'Claude Code');

    const groupAdoptReady = makeGroup('lark-doc', ['cursor']);
    const groupAlreadyImported = makeGroup('lark-im', ['shared'], {
      librarySkillId: 'lib-lark-im',
      inLibrary: true,
    });
    const groupConflict = makeGroup('lark-conflict', ['cursor', 'claude-code'], {
      kind: 'diff_versions',
      distinctVersionCount: 2,
      inLibrary: false,
    });

    const adoptPlan = collectLocalGroupAdoptPlan(
      [groupAdoptReady, groupAlreadyImported, groupConflict],
      true,
    );
    expect(adoptPlan.candidates.map((c) => c.entry.dirName)).toEqual(['lark-doc']);
    expect(adoptPlan.skippedConflictNames).toEqual(['lark-conflict']);

    const alreadyInLibOnly = collectLocalGroupAdoptPlan([groupAlreadyImported], true);
    expect(alreadyInLibOnly.candidates).toHaveLength(0);

    const migrateYes = buildLocalGroupMigratePlan({
      items: [groupAdoptReady, groupAlreadyImported],
      isAllClients: true,
      allClients: [shared, cursor, claude],
      sharedClient: shared,
      getClientLabel: (c) => (c.targetId === 'shared' ? 'Universal Dir' : c.displayName),
    });
    expect(migrateYes.movable).toHaveLength(1);
    expect(migrateYes.movable[0].dirName).toBe('lark-doc');

    const migrateNo = buildLocalGroupMigratePlan({
      items: [groupAlreadyImported],
      isAllClients: true,
      allClients: [shared, cursor],
      sharedClient: shared,
      getClientLabel: (c) => (c.targetId === 'shared' ? 'Universal Dir' : c.displayName),
    });
    expect(migrateNo.movable).toHaveLength(0);
  });

  it('preserves repo/prefix and standalone section headers when Local Skills filters reduce groups', () => {
    const larkA = makeGroup('lark-doc', ['cursor']);
    const larkB = makeGroup('lark-im', ['cursor']);
    const solo = makeGroup('misc-helper', ['cursor']);
    const allGroups = [larkA, larkB, solo];

    // Filtering down to 1 prefix match + 1 standalone keeps both headers intact
    const filtered = partitionLocalScopeSkills({
      isAllClients: true,
      activeClient: null,
      allGroups,
      visibleGroups: [larkA, solo],
      visibleItems: [],
    });
    expect(filtered.hasGroups).toBe(true);
    expect(filtered.sections.map((s) => [s.key, s.items.length])).toEqual([
      ['prefix:lark', 1],
      ['standalone', 1],
    ]);

    // Filtering down to standalone only still retains grouped standalone section
    const soloOnly = partitionLocalScopeSkills({
      isAllClients: true,
      activeClient: null,
      allGroups,
      visibleGroups: [solo],
      visibleItems: [],
    });
    expect(soloOnly.hasGroups).toBe(true);
    expect(soloOnly.sections.map((s) => [s.key, s.items.length])).toEqual([['standalone', 1]]);
  });
});
