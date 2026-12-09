import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TAURI_MAIN_WINDOW_CUSTOM_COMMANDS } from './tauri';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Tauri IPC three-way contract', () => {
  it('matches main.rs invoke_handler, capabilities/default.json, and tauri.ts', () => {
    const mainRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'src', 'main.rs'),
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

    const runtimePermMatch = mainRs.match(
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
