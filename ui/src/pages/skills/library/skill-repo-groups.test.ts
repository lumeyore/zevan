import { describe, expect, it } from 'vitest';
import { normalizeSkillGroupKey, normalizeStoredSkillGroupKey } from '@/lib/skill-repo-groups';
import type { SkillClientDto, SkillSummaryDto } from '@/lib/skills-api';
import {
  buildGitRepoWebUrl,
  buildSkillSourceWebUrl,
  computeRepoGroupStripState,
  extractSkillFamilyPrefix,
  extractSkillRepoIdentity,
  filterLibraryPartitions,
  formatGitRepoLabel,
  partitionSkillsByRepo,
  resolveSkillWebUrl,
} from './skill-repo-groups';

function makeSkill(id: string, overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id,
    dirName: id,
    displayName: id,
    description: 'Skill description',
    variantNote: null,
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: `/library/${id}`,
    contentHash: `hash-${id}`,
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

function makeClient(
  id: string,
  displayName: string,
  rel: string,
  targetKind: SkillClientDto['targetKind'] = 'client',
  readsShared = true,
): SkillClientDto {
  return {
    id,
    targetKind,
    displayName,
    iconId: id,
    isCustom: false,
    readsShared,
    readsGlobalUniversal: readsShared,
    detected: true,
    globalDir: `/mock/${rel}`,
    defaultGlobalDir: `/mock/${rel}`,
    projectRelDir: rel,
    hasPathOverride: false,
  };
}

describe('skill-repo-groups pure helpers', () => {
  it('extracts normalized repo keys across GitHub URLs, SSH, shorthand, and generic Git hosts', () => {
    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'https://github.com/Anthropics/Skills.git',
      }),
    ).toEqual({
      key: 'anthropics/skills',
      label: 'Anthropics/Skills',
      sourceUrl: 'https://github.com/Anthropics/Skills',
    });

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'https://github.com/anthropics/skills/tree/main/skills/alpha',
      })?.key,
    ).toBe('anthropics/skills');

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'git@github.com:anthropics/skills.git',
      })?.key,
    ).toBe('anthropics/skills');

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'ssh://git@github.com/anthropics/skills.git',
      })?.key,
    ).toBe('anthropics/skills');

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'git+https://www.github.com/anthropics/skills.git',
      })?.key,
    ).toBe('anthropics/skills');

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'vercel-labs/agent-skills',
      }),
    ).toEqual({
      key: 'vercel-labs/agent-skills',
      label: 'vercel-labs/agent-skills',
      sourceUrl: 'https://github.com/vercel-labs/agent-skills',
    });

    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'https://gitlab.com/team-core/sub/my-skills.git',
      }),
    ).toEqual({
      key: 'gitlab.com/team-core/sub/my-skills',
      label: 'gitlab.com/team-core/sub/my-skills',
      sourceUrl: 'https://gitlab.com/team-core/sub/my-skills.git',
    });

    expect(
      extractSkillRepoIdentity({
        sourceType: 'local',
        sourceRef: 'https://github.com/anthropics/skills',
      }),
    ).toBeNull();
    expect(
      extractSkillRepoIdentity({
        sourceType: 'git',
        sourceRef: 'https://github.com/anthropics',
      }),
    ).toBeNull();
  });

  it('only creates repo sections for >= 2 skills, sorts alphabetically, and folds single-skill repos into standalone', () => {
    const skills = [
      makeSkill('z-1', {
        sourceType: 'git',
        sourceRef: 'https://github.com/zeta/tools.git',
        hasUpstreamUpdate: true,
      }),
      makeSkill('single-git', {
        sourceType: 'git',
        sourceRef: 'https://github.com/solo/one-skill',
      }),
      makeSkill('a-1', {
        sourceType: 'git',
        sourceRef: 'git@github.com:acme/skills.git',
      }),
      makeSkill('local-1', { sourceType: 'manual' }),
      makeSkill('z-2', {
        sourceType: 'git',
        sourceRef: 'https://github.com/zeta/tools/tree/main/skills/z2',
      }),
      makeSkill('a-2', {
        sourceType: 'git',
        sourceRef: 'https://github.com/acme/skills/tree/main/skills/a2',
        hasUpstreamUpdate: true,
      }),
    ];

    const res = partitionSkillsByRepo(skills);
    expect(res.hasRepoGroups).toBe(true);
    expect(res.repoGroups.map((g) => g.key)).toEqual(['repo:acme/skills', 'repo:zeta/tools']);
    expect(res.repoGroups[0]?.skills.map((s) => s.id)).toEqual(['a-1', 'a-2']);
    expect(res.repoGroups[0]?.updatableSkillIds).toEqual(['a-2']);
    expect(res.repoGroups[1]?.skills.map((s) => s.id)).toEqual(['z-1', 'z-2']);
    expect(res.repoGroups[1]?.updatableSkillIds).toEqual(['z-1']);
    expect(res.standaloneSkills.map((s) => s.id)).toEqual(['single-git', 'local-1']);

    const flatRes = partitionSkillsByRepo([skills[1], skills[3]]);
    expect(flatRes.hasRepoGroups).toBe(false);
    expect(flatRes.repoGroups).toEqual([]);
    expect(flatRes.standaloneSkills.map((s) => s.id)).toEqual(['single-git', 'local-1']);
  });

  it('groups non-Git skills by namespace prefix (>= 2) after Git repo sections and keeps singletons standalone', () => {
    expect(extractSkillFamilyPrefix('dingtalk-calendar')).toBe('dingtalk');
    expect(extractSkillFamilyPrefix('a-short')).toBeNull();
    expect(extractSkillFamilyPrefix('standalone')).toBeNull();

    const skills = [
      makeSkill('dingtalk-approval'),
      makeSkill('dingtalk-calendar'),
      makeSkill('dingtalk-docs'),
      makeSkill('solo-single'),
      makeSkill('git-one', {
        sourceType: 'git',
        sourceRef: 'https://github.com/acme/tools.git',
      }),
      makeSkill('git-two', {
        sourceType: 'git',
        sourceRef: 'https://github.com/acme/tools/tree/main/two',
      }),
      makeSkill('lark-a'),
      makeSkill('lark-b'),
    ];

    const res = partitionSkillsByRepo(skills);
    expect(res.hasRepoGroups).toBe(true);
    expect(res.repoGroups.map((g) => ({ kind: g.kind, key: g.key, len: g.skills.length }))).toEqual(
      [
        { kind: 'repo', key: 'repo:acme/tools', len: 2 },
        { kind: 'prefix', key: 'prefix:dingtalk', len: 3 },
        { kind: 'prefix', key: 'prefix:lark', len: 2 },
      ],
    );
    expect(res.repoGroups[1]?.sourceUrl).toBeNull();
    expect(res.standaloneSkills.map((s) => s.id)).toEqual(['solo-single']);
  });

  it('computes tri-state shared and client targets for a repo group', () => {
    const targets: SkillClientDto[] = [
      makeClient('shared', 'Shared Dir', '.agents/skills', 'shared', true),
      makeClient('codex', 'Codex', '.codex/skills', 'client', true),
      makeClient('cursor', 'Cursor', '.cursor/skills', 'client', false),
      makeClient('zed', 'Zed', '.zed/skills', 'client', false),
    ];
    const mkInst = (skillId: string, targetKind: 'shared' | 'client', targetId: string) => ({
      id: `${skillId}-${targetId}`,
      skillId,
      targetKind,
      targetId,
      targetClientId: targetId,
      targetName: targetId,
      iconId: targetId,
      targetPath: `/mock/${targetId}/${skillId}`,
      mode: 'link' as const,
      health: 'ok' as const,
      readsShared: true,
      gitExcluded: false,
      contentHash: 'h1',
      installedAt: 1700000000,
    });

    const groupSkills = [
      makeSkill('s1', {
        installs: [mkInst('s1', 'shared', 'shared'), mkInst('s1', 'client', 'cursor')],
      }),
      makeSkill('s2', {
        installs: [mkInst('s2', 'client', 'cursor')],
      }),
      makeSkill('s3', {
        installs: [mkInst('s3', 'shared', 'shared'), mkInst('s3', 'client', 'cursor')],
      }),
    ];

    const state = computeRepoGroupStripState(groupSkills, targets);
    expect(state.sharedState).toBe('partial');
    expect(state.sharedCountText).toBe('2/3');
    expect(state.clientTargets.find((t) => t.id === 'cursor')?.status).toBe('installed');
    expect(state.clientTargets.find((t) => t.id === 'codex')?.status).toBe('partial');
    expect(state.clientTargets.find((t) => t.id === 'codex')?.partialCountText).toBe('2/3');
    expect(state.clientTargets.find((t) => t.id === 'zed')?.status).toBe('not_installed');
  });

  it('parses safe Git repo web URLs, rejects unsafe schemes, and builds subpath URLs and labels', () => {
    expect(
      buildGitRepoWebUrl('https://user:secret@github.com/Acme/Skills.git?tab=readme#top'),
    ).toBe('https://github.com/Acme/Skills');
    expect(buildGitRepoWebUrl('http://git.internal.local:3000/team/skills.git')).toBe(
      'http://git.internal.local:3000/team/skills',
    );
    expect(buildGitRepoWebUrl('git@github.com:anthropics/skills.git')).toBe(
      'https://github.com/anthropics/skills',
    );
    expect(buildGitRepoWebUrl('ssh://git@gitlab.com/team-core/sub/my-skills.git')).toBe(
      'https://gitlab.com/team-core/sub/my-skills',
    );
    expect(
      buildGitRepoWebUrl('https://github.com/vercel-labs/agent-skills/tree/main/skills/a'),
    ).toBe('https://github.com/vercel-labs/agent-skills');

    expect(buildGitRepoWebUrl('javascript:alert(1)')).toBeNull();
    expect(buildGitRepoWebUrl('file:///tmp/local-repo')).toBeNull();
    expect(buildGitRepoWebUrl('data:text/html,hi')).toBeNull();
    expect(buildGitRepoWebUrl('https://github.com/anthropics')).toBeNull();
    expect(buildGitRepoWebUrl('https://github.com/acme/skills" & calc')).toBeNull();

    expect(
      buildSkillSourceWebUrl(
        'git@github.com:vercel-labs/agent-skills.git',
        'main',
        '/skills/my skill/',
      ),
    ).toBe('https://github.com/vercel-labs/agent-skills/tree/main/skills/my%20skill');
    expect(
      buildSkillSourceWebUrl('https://github.com/vercel-labs/agent-skills', null, 'skills/alpha'),
    ).toBe('https://github.com/vercel-labs/agent-skills/tree/HEAD/skills/alpha');
    expect(
      buildSkillSourceWebUrl('https://github.com/vercel-labs/agent-skills', null, '../secret'),
    ).toBe('https://github.com/vercel-labs/agent-skills');
    expect(buildSkillSourceWebUrl('https://github.com/vercel-labs/agent-skills', null, '.')).toBe(
      'https://github.com/vercel-labs/agent-skills',
    );
    expect(
      buildSkillSourceWebUrl('https://gitlab.com/team-core/sub/repo.git', 'v2.0', 'skills/lint'),
    ).toBe('https://gitlab.com/team-core/sub/repo/-/tree/v2.0/skills/lint');
    expect(buildSkillSourceWebUrl('https://codeberg.org/org/repo.git', 'main', 'skills/lint')).toBe(
      'https://codeberg.org/org/repo',
    );
    expect(buildSkillSourceWebUrl('javascript:alert(1)', 'main', 'skills/a')).toBeNull();

    expect(formatGitRepoLabel('https://github.com/vercel-labs/agent-skills.git')).toBe(
      'vercel-labs/agent-skills',
    );
    expect(formatGitRepoLabel('https://gitlab.com/team-core/sub/my-skills.git')).toBe(
      'gitlab.com/team-core/sub/my-skills',
    );
    expect(formatGitRepoLabel('javascript:alert(1)')).toBeNull();

    expect(
      resolveSkillWebUrl({
        sourceType: 'git',
        sourceRef: 'vercel-labs/agent-skills',
        sourceSubpath: 'skills/find-skills',
      }),
    ).toBe('https://github.com/vercel-labs/agent-skills/tree/HEAD/skills/find-skills');
    expect(
      resolveSkillWebUrl({
        sourceType: 'manual',
        sourceRef: 'https://github.com/vercel-labs/agent-skills',
        sourceSubpath: null,
      }),
    ).toBeNull();
  });

  it('normalizes canonical group keys identically for Library and Local Skills', () => {
    expect(normalizeSkillGroupKey('repo', 'Anthropics/Skills')).toBe('repo:anthropics/skills');
    expect(normalizeSkillGroupKey('repo', 'repo:Anthropics/Skills')).toBe('repo:anthropics/skills');
    expect(normalizeSkillGroupKey('plugin', 'Canva')).toBe('plugin:canva');
    expect(normalizeSkillGroupKey('prefix', 'Lark')).toBe('prefix:lark');
    expect(normalizeSkillGroupKey('standalone')).toBe('standalone');
    expect(normalizeStoredSkillGroupKey('Acme/Tools')).toBe('repo:acme/tools');
    expect(normalizeStoredSkillGroupKey('repo:Acme/Tools')).toBe('repo:acme/tools');
    expect(normalizeStoredSkillGroupKey('standalone')).toBe('standalone');

    const libRes = partitionSkillsByRepo([
      makeSkill('s1', { sourceType: 'git', sourceRef: 'https://github.com/Anthropics/Skills.git' }),
      makeSkill('s2', { sourceType: 'git', sourceRef: 'git@github.com:Anthropics/Skills.git' }),
    ]);
    expect(libRes.repoGroups[0]?.key).toBe('repo:anthropics/skills');
    expect(libRes.repoGroups[0]?.label).toBe('Anthropics/Skills');
  });

  it('preserves repo, prefix, and standalone group headers when tag/search filters reduce groups to 1 item', () => {
    const repoA = makeSkill('r-a', {
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/toolkit',
      hasUpstreamUpdate: true,
    });
    const repoB = makeSkill('r-b', {
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/toolkit',
    });
    const prefixA = makeSkill('pstack-build');
    const prefixB = makeSkill('pstack-lint');
    const soloA = makeSkill('alpha-helper');
    const soloB = makeSkill('zebra-helper');

    const full = partitionSkillsByRepo([repoA, repoB, prefixA, prefixB, soloA, soloB]);
    expect(full.hasRepoGroups).toBe(true);

    // Filtering down to 1 skill per group keeps real repo/prefix headers + standalone header
    const mixedFiltered = filterLibraryPartitions(full, [repoA, prefixA, soloA]);
    expect(mixedFiltered.hasRepoGroups).toBe(true);
    expect(mixedFiltered.repoGroups.map((g) => [g.key, g.skills.map((s) => s.id)])).toEqual([
      ['repo:acme/toolkit', ['r-a']],
      ['prefix:pstack', ['pstack-build']],
    ]);
    expect(mixedFiltered.repoGroups[0]?.updatableSkillIds).toEqual(['r-a']);
    expect(mixedFiltered.standaloneSkills.map((s) => s.id)).toEqual(['alpha-helper']);

    // Filtering down to standalone skills only still keeps grouped mode active (Uncategorized header)
    const standaloneOnly = filterLibraryPartitions(full, [soloA, soloB]);
    expect(standaloneOnly.hasRepoGroups).toBe(true);
    expect(standaloneOnly.repoGroups).toEqual([]);
    expect(standaloneOnly.standaloneSkills.map((s) => s.id)).toEqual([
      'alpha-helper',
      'zebra-helper',
    ]);
  });
});
