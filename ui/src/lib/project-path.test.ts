import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveProjectDefaultsFromPath, extractDirectoryLeafName } from './project-path';
import { pickProjectDirectory } from './tauri';

describe('project-path defaults', () => {
  it('extracts leaf folder name across Windows, POSIX, UNC, and trailing slashes', () => {
    expect(extractDirectoryLeafName('D:\\Projects\\my-app')).toBe('my-app');
    expect(extractDirectoryLeafName('D:/Projects/my-app/')).toBe('my-app');
    expect(extractDirectoryLeafName('D:\\Projects\\demo_api\\\\')).toBe('demo_api');
    expect(extractDirectoryLeafName('\\\\?\\D:\\Projects\\Order-Core\\')).toBe('Order-Core');
    expect(extractDirectoryLeafName('\\\\?\\UNC\\fileserver\\share\\web-app\\')).toBe('web-app');
    expect(extractDirectoryLeafName('/srv/workspaces/demo-api/')).toBe('demo-api');
    expect(extractDirectoryLeafName('D:\\Projects\\订单中心')).toBe('订单中心');
  });

  it('returns null for drive roots, POSIX root, bare UNC host, and blank inputs', () => {
    expect(extractDirectoryLeafName('D:\\')).toBeNull();
    expect(extractDirectoryLeafName('D:/')).toBeNull();
    expect(extractDirectoryLeafName('D:')).toBeNull();
    expect(extractDirectoryLeafName('/')).toBeNull();
    expect(extractDirectoryLeafName('///')).toBeNull();
    expect(extractDirectoryLeafName('\\\\fileserver')).toBeNull();
    expect(extractDirectoryLeafName('')).toBeNull();
    expect(extractDirectoryLeafName('   ')).toBeNull();
  });

  it('prefills valid directory names directly into suggestedId', () => {
    expect(deriveProjectDefaultsFromPath('D:\\Projects\\my-app')).toEqual({
      suggestedId: 'my-app',
      suggestedName: null,
    });
    expect(deriveProjectDefaultsFromPath('D:/Projects/My_App-01/')).toEqual({
      suggestedId: 'My_App-01',
      suggestedName: null,
    });
  });

  it('sanitizes spaces, punctuation, and mixed CJK names while keeping original display name', () => {
    expect(deriveProjectDefaultsFromPath('D:\\Projects\\My Cool App')).toEqual({
      suggestedId: 'My-Cool-App',
      suggestedName: 'My Cool App',
    });
    expect(deriveProjectDefaultsFromPath('D:/Projects/my.service.v2/')).toEqual({
      suggestedId: 'my-service-v2',
      suggestedName: 'my.service.v2',
    });
    expect(deriveProjectDefaultsFromPath('D:\\Projects\\订单系统 (API v2)')).toEqual({
      suggestedId: 'API-v2',
      suggestedName: '订单系统 (API v2)',
    });
  });

  it('keeps pure Chinese or reserved names as suggestedName without invalid IDs', () => {
    expect(deriveProjectDefaultsFromPath('D:\\工作区\\订单中心')).toEqual({
      suggestedId: null,
      suggestedName: '订单中心',
    });
    expect(deriveProjectDefaultsFromPath('D:/Projects/global/')).toEqual({
      suggestedId: null,
      suggestedName: 'global',
    });
    expect(deriveProjectDefaultsFromPath('D:/Projects/__global__')).toEqual({
      suggestedId: null,
      suggestedName: '__global__',
    });
    expect(deriveProjectDefaultsFromPath('D:\\Projects\\--- ---')).toEqual({
      suggestedId: null,
      suggestedName: '--- ---',
    });
  });

  it('truncates overlong directory names safely to valid 64-char project IDs', () => {
    const longName = `${'a'.repeat(60)}-extra-suffix`;
    const result = deriveProjectDefaultsFromPath(`D:/Projects/${longName}`);
    expect(result.suggestedName).toBe(longName);
    expect(result.suggestedId).toBe(`${'a'.repeat(60)}-ext`);
    expect(result.suggestedId?.length).toBeLessThanOrEqual(64);
  });

  it('returns empty suggestions for root directories', () => {
    expect(deriveProjectDefaultsFromPath('D:\\')).toEqual({
      suggestedId: null,
      suggestedName: null,
    });
    expect(deriveProjectDefaultsFromPath('/')).toEqual({
      suggestedId: null,
      suggestedName: null,
    });
  });
});

describe('pickProjectDirectory bridge', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null safely outside Tauri desktop runtime', async () => {
    vi.stubGlobal('window', {});
    expect(await pickProjectDirectory('D:/Projects/my-app')).toBeNull();
  });

  it('invokes pick_directory with trimmed initialDir and handles cancel or errors', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce('D:/Projects/my-app')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('dialog unavailable'));
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
    });

    expect(await pickProjectDirectory('  D:/Projects/demo  ')).toBe('D:/Projects/my-app');
    expect(invoke).toHaveBeenNthCalledWith(1, 'pick_directory', {
      initialDir: 'D:/Projects/demo',
    });

    expect(await pickProjectDirectory('   ')).toBeNull();
    expect(invoke).toHaveBeenNthCalledWith(2, 'pick_directory', {
      initialDir: undefined,
    });

    expect(await pickProjectDirectory()).toBeNull();
  });
});
