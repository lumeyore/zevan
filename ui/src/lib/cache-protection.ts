import { useSyncExternalStore } from 'react';

export const CACHE_PROTECTION_TOAST_HINT = '前缀缓存保护已开启，将在新会话生效';
export const CACHE_PROTECTION_FOOTER_HINT = '前缀缓存保护已开启，变更将在新会话生效';

export interface CacheProtectionState {
  // 是否已保存开启前缀缓存保护
  freezeSessionTools: boolean;
  // 存在待同步工具变更的在线会话数
  frozenPendingSessions: number;
}

const DEFAULT_STATE: CacheProtectionState = {
  freezeSessionTools: false,
  frozenPendingSessions: 0,
};

let currentState: CacheProtectionState = { ...DEFAULT_STATE };
const listeners = new Set<() => void>();

/** 读取当前前缀缓存保护与待同步会话计数快照 */
export function getCacheProtectionState(): CacheProtectionState {
  return currentState;
}

/** 查询当前是否已开启前缀缓存保护 */
export function isFreezeSessionToolsEnabled(): boolean {
  return currentState.freezeSessionTools;
}

/** 局部更新前缀缓存保护共享状态并通知订阅组件 */
export function updateCacheProtectionState(patch: Partial<CacheProtectionState>): void {
  const nextFreeze = patch.freezeSessionTools ?? currentState.freezeSessionTools;
  const nextPending = patch.frozenPendingSessions ?? currentState.frozenPendingSessions;
  if (
    nextFreeze === currentState.freezeSessionTools &&
    nextPending === currentState.frozenPendingSessions
  ) {
    return;
  }
  currentState = {
    freezeSessionTools: nextFreeze,
    frozenPendingSessions: Math.max(0, nextPending),
  };
  for (const listener of listeners) {
    listener();
  }
}

/** 重置共享状态，供单测隔离与令牌登出清理 */
export function resetCacheProtectionState(): void {
  updateCacheProtectionState(DEFAULT_STATE);
}

/** 订阅前缀缓存保护状态变更 */
export function subscribeCacheProtection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 在组件中响应前缀缓存保护开关与待同步会话数 */
export function useCacheProtectionState(): CacheProtectionState {
  return useSyncExternalStore(
    subscribeCacheProtection,
    getCacheProtectionState,
    getCacheProtectionState,
  );
}
