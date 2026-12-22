import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openWebUrl,
  resetMainWindowReadyForTests,
  sanitizeWebUrl,
  scheduleMainWindowReady,
  TAURI_MAIN_WINDOW_CUSTOM_COMMANDS,
} from './tauri';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Tauri IPC three-way contract', () => {
  it('matches main.rs invoke_handler, capabilities/default.json, and tauri.ts', () => {
    const mainRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'src', 'main.rs'),
      'utf8',
    );
    const permissionsRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'src', 'permissions.rs'),
      'utf8',
    );
    const defaultCap = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'capabilities', 'default.json'),
        'utf8',
      ),
    ) as { windows: string[]; permissions: string[]; remote?: unknown };
    const portConflictCap = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'capabilities', 'port-conflict.json'),
        'utf8',
      ),
    ) as { windows: string[]; permissions: string[]; remote?: unknown };

    const handlerMatch = mainRs.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
    expect(handlerMatch).not.toBeNull();
    const registeredCommands = (handlerMatch?.[1] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const runtimePermMatch = permissionsRs.match(
      /const MAIN_WINDOW_RUNTIME_PERMISSIONS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
    );
    expect(runtimePermMatch).not.toBeNull();
    const runtimeCustomPerms = Array.from(
      (runtimePermMatch?.[1] ?? '').matchAll(/"(allow-[a-z0-9-]+)"/g),
      (m) => m[1],
    );

    const defaultCapCustomPerms = defaultCap.permissions.filter((p) => p.startsWith('allow-'));
    const portConflictCustomPerms = portConflictCap.permissions.filter((p) =>
      p.startsWith('allow-'),
    );

    const expectedPerms = TAURI_MAIN_WINDOW_CUSTOM_COMMANDS.map(
      (cmd) => `allow-${cmd.replaceAll('_', '-')}`,
    );

    for (const cmd of TAURI_MAIN_WINDOW_CUSTOM_COMMANDS) {
      expect(registeredCommands).toContain(cmd);
    }
    expect(defaultCap.windows).toEqual(['main']);
    expect(defaultCap.remote).toBeUndefined();
    expect(portConflictCap.windows).toEqual(['port-conflict']);
    expect(portConflictCap.remote).toBeUndefined();
    expect(defaultCapCustomPerms).toEqual(expectedPerms);
    expect(runtimeCustomPerms).toEqual(expectedPerms);

    const expectedAllCustomPerms = registeredCommands
      .map((cmd) => `allow-${cmd.replaceAll('_', '-')}`)
      .sort();
    expect([...defaultCapCustomPerms, ...portConflictCustomPerms].sort()).toEqual(
      expectedAllCustomPerms,
    );
  });
});

describe('openWebUrl and sanitizeWebUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts clean http/https URLs and rejects unsafe schemes, credentials, and malformed chars', () => {
    expect(sanitizeWebUrl('https://github.com/vercel-labs/agent-skills')).toBe(
      'https://github.com/vercel-labs/agent-skills',
    );
    expect(sanitizeWebUrl('http://git.internal.local:3000/team/skills')).toBe(
      'http://git.internal.local:3000/team/skills',
    );
    expect(sanitizeWebUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeWebUrl('file:///C:/Windows/System32/calc.exe')).toBeNull();
    expect(sanitizeWebUrl('data:text/html,hi')).toBeNull();
    expect(sanitizeWebUrl('https://user:pass@github.com/a/b')).toBeNull();
    expect(sanitizeWebUrl('https://github.com/a/b" & calc')).toBeNull();
    expect(sanitizeWebUrl('https://github.com/a/b\\foo')).toBeNull();
    expect(sanitizeWebUrl('https://github.com/a/b space')).toBeNull();
  });

  it('invokes open_web_url in Tauri desktop and window.open in browser fallback', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const openSpy = vi.fn();
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      open: openSpy,
    });

    await openWebUrl('https://github.com/vercel-labs/agent-skills');
    expect(invoke).toHaveBeenCalledWith('open_web_url', {
      url: 'https://github.com/vercel-labs/agent-skills',
    });
    expect(openSpy).not.toHaveBeenCalled();

    vi.stubGlobal('window', { open: openSpy });
    await openWebUrl('https://github.com/vercel-labs/agent-skills');
    expect(openSpy).toHaveBeenCalledWith(
      'https://github.com/vercel-labs/agent-skills',
      '_blank',
      'noopener,noreferrer',
    );
    await expect(openWebUrl('javascript:alert(1)')).rejects.toThrow();
  });
});

describe('scheduleMainWindowReady first-frame reveal signal', () => {
  afterEach(() => {
    resetMainWindowReadyForTests();
    vi.unstubAllGlobals();
  });

  it('waits for two animation frames in Tauri desktop, fires once, and survives StrictMode remount', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    const cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      requestAnimationFrame,
      cancelAnimationFrame,
    });

    // StrictMode unmount before frame 2 cancels pending rAF without locking out remount
    const cancelFirst = scheduleMainWindowReady();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    cancelFirst();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
    expect(invoke).not.toHaveBeenCalled();

    // Remount schedules frame 1 -> frame 2 -> notify_main_window_ready exactly once
    scheduleMainWindowReady();
    const frame1 = rafQueue.get(2);
    expect(frame1).toBeDefined();
    rafQueue.delete(2);
    frame1?.(16);
    expect(invoke).not.toHaveBeenCalled();

    const frame2 = rafQueue.get(3);
    expect(frame2).toBeDefined();
    rafQueue.delete(3);
    frame2?.(32);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('notify_main_window_ready', undefined);

    // Subsequent calls are no-ops once notified
    scheduleMainWindowReady();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('skips safely in non-Tauri browser environments without scheduling rAF', () => {
    const requestAnimationFrame = vi.fn();
    vi.stubGlobal('window', { requestAnimationFrame });

    const cancel = scheduleMainWindowReady();
    cancel();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('falls back to a short timer when document is hidden and rAF is suspended', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn().mockResolvedValue(undefined);
    const requestAnimationFrame = vi.fn(() => 7);
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      requestAnimationFrame,
      cancelAnimationFrame,
    });
    vi.stubGlobal('document', { hidden: true, visibilityState: 'hidden' });

    try {
      // Unmounting before fallback cancels both rAF and timer
      const cancelFirst = scheduleMainWindowReady();
      cancelFirst();
      await vi.advanceTimersByTimeAsync(100);
      expect(invoke).not.toHaveBeenCalled();

      // Hidden remount fires promptly via timer even though rAF never ticks
      scheduleMainWindowReady();
      await vi.advanceTimersByTimeAsync(40);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith('notify_main_window_ready', undefined);
      expect(cancelAnimationFrame).toHaveBeenCalledWith(7);
    } finally {
      vi.useRealTimers();
    }
  });
});
