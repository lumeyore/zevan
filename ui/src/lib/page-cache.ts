const MAX_PAGE_CACHE_ENTRIES = 64;
const pageCache = new Map<string, unknown>();

/** 读取页面内存快照 */
export function readPageCache<T>(key: string): T | undefined {
  return pageCache.get(key) as T | undefined;
}

/** 写入页面内存快照 */
export function writePageCache<T>(key: string, value: T): void {
  if (pageCache.has(key)) {
    pageCache.delete(key);
  } else if (pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
  pageCache.set(key, value);
}

/** 清空全部或指定前缀的页面内存快照 */
export function clearPageCache(prefix?: string): void {
  if (!prefix) {
    pageCache.clear();
    return;
  }
  for (const key of Array.from(pageCache.keys())) {
    if (key.startsWith(prefix)) pageCache.delete(key);
  }
}
