import { describe, expect, it } from 'vitest';
import type { PreviewToolItem, ViewPreview } from '@/lib/api';
import { groupPreviewTools, summarizePreviewTokens } from '@/lib/project-helpers';

function makePreviewTool(
  upstream: string,
  originalName: string,
  estimatedTokens: number,
  enabled = true,
): PreviewToolItem {
  const exposedName = `${upstream}__${originalName}`;
  return {
    toolKey: `${upstream}::${originalName}`,
    exposedName,
    effectiveName: exposedName,
    originalName,
    upstream,
    definedIn: 'global',
    description: null,
    effectiveDescription: null,
    overrideSource: 'upstream',
    inputSchema: {},
    estimatedTokens,
    originalEstimatedTokens: estimatedTokens,
    annotations: null,
    enabled,
  };
}

function makePreview(overrides: Partial<ViewPreview> = {}): ViewPreview {
  return {
    project: 'proj-1',
    agent: 'all',
    totalTools: 0,
    estimatedTokens: 0,
    instructions: null,
    tools: [],
    ...overrides,
  };
}

describe('project preview ViewPreview.serviceTokens and optimistic fallback', () => {
  const foldedServiceTools = Array.from({ length: 10 }, (_, idx) =>
    makePreviewTool('svc-folded', `tool_${idx}`, 1500, true),
  );
  const nativeServiceTools = [
    makePreviewTool('svc-native', 'alpha', 300, true),
    makePreviewTool('svc-native', 'beta', 200, true),
  ];

  const cases: Array<{
    name: string;
    preview: ViewPreview | null;
    disabledTools: string[];
    expectedTotalTools: number;
    expectedTotalTokens: number;
    expectedByUpstream: Record<string, number>;
  }> = [
    {
      name: 'uses backend serviceTokens and estimatedTokens when disabledTools matches backend',
      preview: makePreview({
        totalTools: 12,
        estimatedTokens: 1100,
        serviceTokens: { 'svc-folded': 600, 'svc-native': 500 },
        tools: [...foldedServiceTools, ...nativeServiceTools],
      }),
      disabledTools: [],
      expectedTotalTools: 12,
      expectedTotalTokens: 1100,
      expectedByUpstream: { 'svc-folded': 600, 'svc-native': 500 },
    },
    {
      name: 'falls back only for toggled service while untouched folded service keeps serviceTokens without spiking total',
      preview: makePreview({
        totalTools: 12,
        estimatedTokens: 1100,
        serviceTokens: { 'svc-folded': 600, 'svc-native': 500 },
        tools: [...foldedServiceTools, ...nativeServiceTools],
      }),
      disabledTools: ['svc-native::beta'],
      expectedTotalTools: 11,
      expectedTotalTokens: 900,
      expectedByUpstream: { 'svc-folded': 600, 'svc-native': 300 },
    },
    {
      name: 'returns 0 for services whose tools are all disabled even if serviceTokens is stale or omitted',
      preview: makePreview({
        totalTools: 2,
        estimatedTokens: 500,
        serviceTokens: { 'svc-native': 500 },
        tools: nativeServiceTools,
      }),
      disabledTools: ['svc-native::alpha', 'svc-native::beta'],
      expectedTotalTools: 0,
      expectedTotalTokens: 0,
      expectedByUpstream: { 'svc-native': 0 },
    },
    {
      name: 'returns 0 when preview is empty and serviceTokens is missing',
      preview: makePreview({
        totalTools: 0,
        estimatedTokens: 0,
        serviceTokens: undefined,
        tools: [makePreviewTool('svc-off', 'only', 400, false)],
      }),
      disabledTools: ['svc-off::only'],
      expectedTotalTools: 0,
      expectedTotalTokens: 0,
      expectedByUpstream: { 'svc-off': 0 },
    },
    {
      name: 'returns 0 when preview is null',
      preview: null,
      disabledTools: [],
      expectedTotalTools: 0,
      expectedTotalTokens: 0,
      expectedByUpstream: {},
    },
  ];

  it.each(cases)(
    '$name',
    ({ preview, disabledTools, expectedTotalTools, expectedTotalTokens, expectedByUpstream }) => {
      const summary = summarizePreviewTokens(preview, disabledTools);
      expect(summary.totalEnabledTools).toBe(expectedTotalTools);
      expect(summary.totalEstimatedTokens).toBe(expectedTotalTokens);
      expect(Object.fromEntries(summary.tokensByUpstream.entries())).toEqual(expectedByUpstream);

      const groups = groupPreviewTools({
        preview,
        previewSearch: '',
        disabledTools,
        detail: null,
        allUpstreamIconMap: {},
        projectId: 'proj-1',
      });
      const groupTokenMap = Object.fromEntries(groups.map((g) => [g.upstream, g.enabledTokens]));
      expect(groupTokenMap).toEqual(expectedByUpstream);
    },
  );

  it('excludes alwaysLoad tools from foldableToolCount in groupPreviewTools', () => {
    const tools = [
      ...Array.from({ length: 8 }, (_, idx) => makePreviewTool('svc-boundary', `tool_${idx}`, 100)),
      { ...makePreviewTool('svc-boundary', 'always_on', 100), alwaysLoad: true },
    ];
    const groups = groupPreviewTools({
      preview: makePreview({ totalTools: 9, estimatedTokens: 900, tools }),
      previewSearch: '',
      disabledTools: [],
      detail: null,
      allUpstreamIconMap: {},
      projectId: 'proj-1',
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.enabledCount).toBe(9);
    expect(groups[0]?.foldableToolCount).toBe(8);
  });
});
