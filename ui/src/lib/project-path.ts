import { validateProjectId } from '@/lib/format';

export interface ProjectPathDefaults {
  // 推导的合法项目 ID
  suggestedId: string | null;
  // 推导的项目显示名称
  suggestedName: string | null;
}

/** 提取目录路径的末段文件夹名称 */
export function extractDirectoryLeafName(dirPath: string): string | null {
  const trimmed = dirPath.trim();
  if (!trimmed) return null;

  let unified = trimmed;
  if (unified.startsWith('\\\\?\\UNC\\')) {
    unified = `//${unified.slice(8).replace(/\\/g, '/')}`;
  } else if (unified.startsWith('\\\\?\\')) {
    unified = unified.slice(4).replace(/\\/g, '/');
  } else {
    unified = unified.replace(/\\/g, '/');
  }

  const withoutTrailing = unified.replace(/\/+$/, '');
  if (!withoutTrailing) return null;

  // 忽略 Windows 盘符根目录
  if (/^[A-Za-z]:$/.test(withoutTrailing)) {
    return null;
  }

  if (unified.startsWith('//')) {
    const uncParts = withoutTrailing.slice(2).split('/').filter(Boolean);
    if (uncParts.length < 2) return null;
    const leaf = uncParts[uncParts.length - 1].trim();
    return leaf && leaf !== '.' && leaf !== '..' ? leaf : null;
  }

  const parts = withoutTrailing.split('/').filter(Boolean);
  if (parts.length === 0) return null;

  const leaf = parts[parts.length - 1].trim();
  if (!leaf || leaf === '.' || leaf === '..' || /^[A-Za-z]:$/.test(leaf)) {
    return null;
  }
  return leaf;
}

/** 清洗目录名为合法项目 ID 候选值 */
function sanitizeDirectoryNameToProjectId(leaf: string): string | null {
  const candidate = leaf
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');

  if (!candidate || !/[A-Za-z0-9]/.test(candidate)) {
    return null;
  }
  return validateProjectId(candidate) === null ? candidate : null;
}

/** 从所选目录路径推导默认项目 ID 与显示名称 */
export function deriveProjectDefaultsFromPath(dirPath: string): ProjectPathDefaults {
  const leaf = extractDirectoryLeafName(dirPath);
  if (!leaf) {
    return { suggestedId: null, suggestedName: null };
  }

  if (validateProjectId(leaf) === null) {
    return { suggestedId: leaf, suggestedName: null };
  }

  return {
    suggestedId: sanitizeDirectoryNameToProjectId(leaf),
    suggestedName: leaf,
  };
}
