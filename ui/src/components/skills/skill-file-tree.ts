import type { SkillFileEntry } from '@/components/skills/types';
import { formatBytesShort } from '@/lib/utils';

export { formatBytesShort as formatSkillBytes };

export interface SkillTreeNode {
  path: string;
  name: string;
  isDir: boolean;
  children: SkillTreeNode[];
}

export const MARKDOWN_EXT_RE = /\.(md|mdx|markdown)$/i;
export const TREE_WIDTH = {
  key: 'zevan:skill-file-tree-width',
  def: 240,
  min: 180,
  max: 380,
} as const;

export function normalizeSkillPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function clampTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return TREE_WIDTH.def;
  return Math.min(TREE_WIDTH.max, Math.max(TREE_WIDTH.min, Math.round(width)));
}

export function syncTreeWidthStorage(next?: number): number {
  try {
    if (typeof localStorage === 'undefined') return TREE_WIDTH.def;
    if (next !== undefined) {
      const clamped = clampTreeWidth(next);
      localStorage.setItem(TREE_WIDTH.key, String(clamped));
      return clamped;
    }
    const parsed = Number.parseFloat(localStorage.getItem(TREE_WIDTH.key) ?? '');
    return Number.isFinite(parsed) ? clampTreeWidth(parsed) : TREE_WIDTH.def;
  } catch {
    return TREE_WIDTH.def;
  }
}

export function isMarkdownPath(path: string | null): boolean {
  return Boolean(path && MARKDOWN_EXT_RE.test(path));
}

export function isBinaryContent(content: string): boolean {
  return content.includes('\0');
}

function sortTreeNodes(nodes: SkillTreeNode[]): SkillTreeNode[] {
  return nodes
    .map((n) => ({ ...n, children: n.children.length > 0 ? sortTreeNodes(n.children) : [] }))
    .sort((a, b) => {
      const aIsRootSkillMd = !a.isDir && a.path.toLowerCase() === 'skill.md';
      const bIsRootSkillMd = !b.isDir && b.path.toLowerCase() === 'skill.md';
      if (aIsRootSkillMd !== bIsRootSkillMd) return aIsRootSkillMd ? -1 : 1;
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

export function collectFlatEntries(entries: readonly SkillFileEntry[]): SkillFileEntry[] {
  const result: SkillFileEntry[] = [];
  for (const entry of entries) {
    result.push(entry);
    if (entry.children?.length) result.push(...collectFlatEntries(entry.children));
  }
  return result;
}

/** Builds a normalized recursive tree from either flat file paths or nested entries. */
export function buildSkillFileTree(entries: readonly SkillFileEntry[]): SkillTreeNode[] {
  const flat = collectFlatEntries(entries);
  const rootChildren: SkillTreeNode[] = [];
  const nodeMap = new Map<string, SkillTreeNode>();

  const attachNode = (parts: readonly string[], node: SkillTreeNode) => {
    if (parts.length <= 1) rootChildren.push(node);
    else ensureDir(parts.slice(0, -1).join('/')).children.push(node);
  };

  const ensureDir = (dirPath: string): SkillTreeNode => {
    const existing = nodeMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1] ?? dirPath;
    const node: SkillTreeNode = { path: dirPath, name, isDir: true, children: [] };
    nodeMap.set(dirPath, node);
    attachNode(parts, node);
    return node;
  };

  for (const entry of flat) {
    const cleanPath = normalizeSkillPath(entry.path);
    if (!cleanPath) continue;
    if (entry.isDir) {
      ensureDir(cleanPath);
      continue;
    }
    if (nodeMap.has(cleanPath)) continue;
    const parts = cleanPath.split('/');
    const name = entry.name || parts[parts.length - 1] || cleanPath;
    const fileNode: SkillTreeNode = { path: cleanPath, name, isDir: false, children: [] };
    nodeMap.set(cleanPath, fileNode);
    attachNode(parts, fileNode);
  }

  return sortTreeNodes(rootChildren);
}

export function getAncestorDirs(filePath: string | null): string[] {
  if (!filePath) return [];
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i += 1) dirs.push(parts.slice(0, i).join('/'));
  return dirs;
}

export function normalizeNewFilePath(raw: string): string | null {
  const clean = normalizeSkillPath(raw.trim());
  if (!clean || clean.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
}

/** Resolves total directory byte size from an explicit backend total or file entry byte sizes. */
export function resolveSkillTreeTotalBytes(
  files: readonly SkillFileEntry[],
  explicitTotalBytes?: number,
): number | null {
  if (
    typeof explicitTotalBytes === 'number' &&
    Number.isFinite(explicitTotalBytes) &&
    explicitTotalBytes >= 0
  ) {
    return explicitTotalBytes;
  }
  let sum = 0;
  let hasAny = false;
  for (const e of collectFlatEntries(files)) {
    if (
      !e.isDir &&
      typeof e.sizeBytes === 'number' &&
      Number.isFinite(e.sizeBytes) &&
      e.sizeBytes >= 0
    ) {
      sum += e.sizeBytes;
      hasAny = true;
    }
  }
  return hasAny ? sum : null;
}
