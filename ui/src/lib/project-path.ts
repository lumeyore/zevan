import { validateProjectId } from '@/lib/format';

export interface ProjectPathDefaults {
  // Derived valid project ID
  suggestedId: string | null;
  // Derived project display name
  suggestedName: string | null;
}

/** Extract the trailing folder name from a directory path */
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

  // Ignore Windows drive root paths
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

/** Sanitize a folder name into a valid candidate project ID */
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

/** Derive default project ID and display name from a selected directory path */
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
