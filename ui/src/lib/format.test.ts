import { describe, expect, it } from 'vitest';
import type { UpstreamDef } from '@/lib/api';
import {
  formatManagedRuntimeLabel,
  formatMemoryBytes,
  formatOverrideSourceLabel,
  formatSleepPolicyLabel,
  formatTokensDeltaK,
  formatTokensK,
  formatTokensSavedK,
  formatTokensTooltip,
  getUpstreamStatusMeta,
  PROCESS_MEMORY_HIGH_BYTES,
  PROCESS_MEMORY_WARN_BYTES,
  resolveMemoryUsageLevel,
  TOTAL_MEMORY_HIGH_BYTES,
  TOTAL_MEMORY_WARN_BYTES,
  validateToolAliasSuffix,
} from '@/lib/format';
import { parseSingleUpstreamJson, serializeUpstreamToJson } from '@/lib/upstream-json';

describe('formatTokensK and token formatting helpers', () => {
  it('formats token counts strictly with k abbreviation across all ranges', () => {
    expect(formatTokensK(0)).toBe('~0k');
    expect(formatTokensK(-42)).toBe('~0k');
    expect(formatTokensK(Number.NaN)).toBe('~0k');

    // < 1000 uses 2 decimal places with ~0.01k floor for positive values
    expect(formatTokensK(1)).toBe('~0.01k');
    expect(formatTokensK(4)).toBe('~0.01k');
    expect(formatTokensK(120)).toBe('~0.12k');
    expect(formatTokensK(420)).toBe('~0.42k');
    expect(formatTokensK(999)).toBe('~1.0k');

    // 1000..99999 uses 1 decimal place
    expect(formatTokensK(1000)).toBe('~1.0k');
    expect(formatTokensK(3840)).toBe('~3.8k');
    expect(formatTokensK(12400)).toBe('~12.4k');
    expect(formatTokensK(99990)).toBe('~100k');

    // >= 100000 rounds to integer k
    expect(formatTokensK(100000)).toBe('~100k');
    expect(formatTokensK(383000)).toBe('~383k');

    for (const n of [0, 5, 120, 3840, 12400, 383000]) {
      const out = formatTokensK(n);
      expect(out.endsWith('k')).toBe(true);
      expect(out.toLowerCase()).not.toContain('tokens');
    }
  });

  it('formats delta, saved and tooltip strings cleanly', () => {
    expect(formatTokensDeltaK(0)).toBe('~0k');
    expect(formatTokensDeltaK(3200)).toBe('+~3.2k');
    expect(formatTokensDeltaK(-300)).toBe('-~0.30k');

    expect(formatTokensSavedK(0)).toBe('无变化');
    expect(formatTokensSavedK(300)).toBe('省 ~0.30k');
    expect(formatTokensSavedK(-1500)).toBe('增 ~1.5k');

    expect(formatTokensTooltip(3840)).toContain('~3.8k');
    expect(formatTokensTooltip(3840)).toContain('3,840');
    expect(formatTokensTooltip(3840).toLowerCase()).not.toContain('tokens');
    expect(formatTokensTooltip(0)).toContain('~0k');
    expect(formatTokensTooltip(0).toLowerCase()).not.toContain('tokens');
  });
});

describe('lifecycle formatting and validators', () => {
  it('formats memory bytes, sleep policies and managed runtime labels', () => {
    expect(formatMemoryBytes(null)).toBe('—');
    expect(formatMemoryBytes(undefined)).toBe('—');
    expect(formatMemoryBytes(Number.NaN)).toBe('—');
    expect(formatMemoryBytes(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatMemoryBytes(-1)).toBe('—');
    expect(formatMemoryBytes(0)).toBe('0 MB');
    expect(formatMemoryBytes(512 * 1024)).toBe('< 1 MB');
    expect(formatMemoryBytes(64 * 1024 * 1024)).toBe('64 MB');
    expect(formatMemoryBytes(1.5 * 1024 * 1024 * 1024)).toBe('1536 MB');
    expect(formatMemoryBytes(2 * 1024 * 1024 * 1024)).toBe('2048 MB');
    expect(formatMemoryBytes(2087 * 1024 * 1024)).toBe('2087 MB');

    // Total memory thresholds: amber at 256 MB, red at 512 MB
    expect(resolveMemoryUsageLevel(null, 'total')).toBe('unknown');
    expect(resolveMemoryUsageLevel(undefined, 'total')).toBe('unknown');
    expect(resolveMemoryUsageLevel(-1, 'total')).toBe('unknown');
    expect(resolveMemoryUsageLevel(Number.NaN, 'total')).toBe('unknown');
    expect(resolveMemoryUsageLevel(0, 'total')).toBe('normal');
    expect(resolveMemoryUsageLevel(TOTAL_MEMORY_WARN_BYTES - 1, 'total')).toBe('normal');
    expect(resolveMemoryUsageLevel(TOTAL_MEMORY_WARN_BYTES, 'total')).toBe('warn');
    expect(resolveMemoryUsageLevel(TOTAL_MEMORY_HIGH_BYTES - 1, 'total')).toBe('warn');
    expect(resolveMemoryUsageLevel(TOTAL_MEMORY_HIGH_BYTES, 'total')).toBe('high');

    // Per-process thresholds: amber at 128 MB, red at 256 MB
    expect(resolveMemoryUsageLevel(null, 'process')).toBe('unknown');
    expect(resolveMemoryUsageLevel(0, 'process')).toBe('normal');
    expect(resolveMemoryUsageLevel(PROCESS_MEMORY_WARN_BYTES - 1, 'process')).toBe('normal');
    expect(resolveMemoryUsageLevel(PROCESS_MEMORY_WARN_BYTES, 'process')).toBe('warn');
    expect(resolveMemoryUsageLevel(PROCESS_MEMORY_HIGH_BYTES - 1, 'process')).toBe('warn');
    expect(resolveMemoryUsageLevel(PROCESS_MEMORY_HIGH_BYTES, 'process')).toBe('high');

    expect(formatSleepPolicyLabel('always_on')).toBe('常驻运行');
    expect(formatSleepPolicyLabel('manual')).toBe('手动启停');
    expect(formatSleepPolicyLabel('on_demand', 600)).toBe('按需 · 10m');
    expect(formatSleepPolicyLabel('on_demand', 45)).toBe('按需 · 45s');

    expect(formatManagedRuntimeLabel('binary')).toBe('本地程序');
    expect(formatManagedRuntimeLabel('python')).toBe('Python 托管');
    expect(formatManagedRuntimeLabel('node')).toBe('Node 托管');
    expect(formatManagedRuntimeLabel('docker')).toBe('Docker 托管');
  });

  it('validates tool alias suffixes', () => {
    expect(validateToolAliasSuffix('')).toBeNull();
    expect(validateToolAliasSuffix('search_docs.v2')).toBeNull();
    expect(validateToolAliasSuffix('__bad')).not.toBeNull();
    expect(validateToolAliasSuffix('bad tool')).not.toBeNull();
  });

  it('maps new managed lifecycle statuses to display metadata', () => {
    expect(getUpstreamStatusMeta('ready', 'http').label).toBe('已就绪');
    expect(getUpstreamStatusMeta('ready', 'stdio').label).toBe('已休眠');
    expect(getUpstreamStatusMeta('ready', 'http', true).label).toBe('已休眠');
    expect(getUpstreamStatusMeta('unprobed', 'stdio').label).toBe('待连接');
    expect(getUpstreamStatusMeta('unprobed', 'stdio').tip).toContain('测试连接');
    expect(getUpstreamStatusMeta('disabled', 'stdio').label).toBe('已停用');
    expect(getUpstreamStatusMeta('running', 'stdio').label).toBe('运行中');
    expect(getUpstreamStatusMeta('starting', 'http').label).toBe('启动中…');
    expect(getUpstreamStatusMeta('sleeping', 'http', true).label).toBe('已休眠');
    expect(getUpstreamStatusMeta('stopping', 'http', true).label).toBe('停止中…');
    expect(getUpstreamStatusMeta('stopped', 'http', true).label).toBe('已休眠');

    expect(formatOverrideSourceLabel('client')).toBe('客户端自定义');
    expect(formatOverrideSourceLabel('default')).toBe('默认自定义');
    expect(formatOverrideSourceLabel('upstream')).toBe('已自定义');
  });
});

describe('managed upstream JSON roundtrip', () => {
  it('preserves sleepPolicy, idleSleepSec and managed config across JSON serialize and parse', () => {
    const def: UpstreamDef = {
      transport: 'http',
      url: 'http://127.0.0.1:9100/mcp',
      sleepPolicy: 'manual',
      idleSleepSec: 900,
      managed: {
        enabled: true,
        runtime: 'python',
        command: 'uvx',
        args: ['mcp-http-demo', '--port', '9100'],
        env: { MODE: 'local' },
        startTimeoutSec: 45,
        stopGraceSec: 10,
        autoRestart: true,
        maxRestarts: 4,
      },
    };

    const raw = serializeUpstreamToJson('demo-http', def);
    const parsed = parseSingleUpstreamJson(raw);
    expect(parsed.kind).toBe('single');
    if (parsed.kind === 'single') {
      expect(parsed.item.fieldError).toBeNull();
      expect(parsed.item.draft.sleepPolicy).toBe('manual');
      expect(parsed.item.draft.idleSleepSec).toBe(900);
      expect(parsed.item.draft.managed?.enabled).toBe(true);
      expect(parsed.item.draft.managed?.runtime).toBe('python');
      expect(parsed.item.draft.managed?.command).toBe('uvx');
      expect(parsed.item.draft.managed?.startTimeoutSec).toBe(45);
    }
  });
});
