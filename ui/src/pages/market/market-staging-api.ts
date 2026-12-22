import { apiRequest } from '@/lib/api';
import type {
  SkillFileContentDto,
  SkillFileNodeDto,
  SkillImportInspectionDto,
} from '@/lib/skills-api';

export type MarketSkillPreviewMode =
  | 'memory_zip'
  | 'github_api'
  | 'manual_git_required'
  | 'fallback';

export interface MarketSkillPreviewPayload {
  url: string;
  subpath?: string;
  force_git_clone: boolean;
  format?: string;
}

export interface MarketSkillPreviewResponse {
  mode: MarketSkillPreviewMode;
  previewId: string | null;
  reason: string | null;
  files: SkillFileNodeDto[];
  totalSizeBytes?: number;
  defaultPath: string | null;
  defaultContent: SkillFileContentDto | null;
}

export interface StageMarketSkillImportPayload {
  url?: string;
  subpath?: string;
  preview_id?: string;
  name?: string;
  format?: string;
  digest?: string;
  logoPng?: string;
}

interface RawFileNode {
  relPath?: string;
  rel_path?: string;
  path?: string;
  isDir?: boolean;
  is_dir?: boolean;
  isBinary?: boolean;
  is_binary?: boolean;
  binary?: boolean;
  isTooLarge?: boolean;
  is_too_large?: boolean;
  truncated?: boolean;
  sizeBytes?: number;
  size_bytes?: number;
  size?: number;
  contentHash?: string;
  content_hash?: string;
}

interface RawFileContent extends RawFileNode {
  text?: string | null;
  content?: string | null;
}

interface RawMarketPreviewResponse {
  mode?: string;
  preview_id?: string | null;
  previewId?: string | null;
  reason?: string | null;
  files?: RawFileNode[] | null;
  total_size_bytes?: number | null;
  totalSizeBytes?: number | null;
  default_file?: string | null;
  defaultFile?: string | null;
  default_path?: string | null;
  defaultPath?: string | null;
  default_content?: string | RawFileContent | null;
  defaultContent?: string | RawFileContent | null;
}

const VALID_MODES = new Set<MarketSkillPreviewMode>([
  'memory_zip',
  'github_api',
  'manual_git_required',
  'fallback',
]);

function normalizeFileNode(raw: RawFileNode): SkillFileNodeDto | null {
  if (raw.isDir || raw.is_dir) return null;
  const relPath = (raw.path ?? raw.relPath ?? raw.rel_path ?? '').trim();
  if (!relPath) return null;
  return {
    relPath,
    isBinary: Boolean(raw.binary ?? raw.isBinary ?? raw.is_binary),
    isTooLarge: Boolean(raw.truncated ?? raw.isTooLarge ?? raw.is_too_large),
    sizeBytes: Number(raw.size ?? raw.sizeBytes ?? raw.size_bytes ?? 0),
    contentHash: raw.contentHash ?? raw.content_hash ?? '',
  };
}

function normalizeFileContent(raw: RawFileContent, fallbackPath: string): SkillFileContentDto {
  const text = raw.content ?? raw.text ?? '';
  const base = normalizeFileNode({ ...raw, path: raw.path ?? raw.relPath ?? fallbackPath });
  return {
    relPath: base?.relPath ?? fallbackPath,
    isBinary: base?.isBinary ?? false,
    isTooLarge: base?.isTooLarge ?? false,
    sizeBytes: base?.sizeBytes || text.length,
    contentHash: base?.contentHash ?? '',
    text,
  };
}

/** Fetches a zero-disk market skill preview without creating a staging directory */
export async function previewMarketSkill(
  payload: MarketSkillPreviewPayload,
  signal?: AbortSignal,
): Promise<MarketSkillPreviewResponse> {
  const raw = await apiRequest<RawMarketPreviewResponse>('/market/skills/preview', {
    method: 'POST',
    body: JSON.stringify({
      url: payload.url,
      ...(payload.subpath ? { subpath: payload.subpath } : {}),
      force_git_clone: payload.force_git_clone,
      ...(payload.format ? { format: payload.format } : {}),
    }),
    signal,
  });
  const mode: MarketSkillPreviewMode = VALID_MODES.has(raw?.mode as MarketSkillPreviewMode)
    ? (raw.mode as MarketSkillPreviewMode)
    : 'fallback';
  const files = (raw?.files ?? [])
    .map(normalizeFileNode)
    .filter((node): node is SkillFileNodeDto => node !== null);
  const totalSizeBytes =
    files.length > 0 ? files.reduce((sum, node) => sum + node.sizeBytes, 0) : undefined;
  const rawContent = raw?.default_content ?? raw?.defaultContent;
  const defaultPath =
    (
      raw?.default_file ??
      raw?.defaultFile ??
      raw?.default_path ??
      raw?.defaultPath ??
      (rawContent && typeof rawContent === 'object'
        ? (rawContent.path ?? rawContent.relPath ?? rawContent.rel_path)
        : undefined) ??
      files.find((f) => f.relPath.toLowerCase() === 'skill.md')?.relPath ??
      files[0]?.relPath ??
      ''
    ).trim() || null;
  const defaultContent =
    typeof rawContent === 'string'
      ? normalizeFileContent({ content: rawContent }, defaultPath ?? 'SKILL.md')
      : rawContent && typeof rawContent === 'object'
        ? normalizeFileContent(rawContent, defaultPath ?? 'SKILL.md')
        : null;

  return {
    mode,
    previewId: raw?.preview_id ?? raw?.previewId ?? null,
    reason: raw?.reason ?? null,
    files,
    totalSizeBytes,
    defaultPath,
    defaultContent,
  };
}

/** Reads a single file from an active zero-disk market preview session */
export async function readMarketSkillPreviewFile(
  previewId: string,
  path: string,
  signal?: AbortSignal,
): Promise<SkillFileContentDto> {
  const qs = new URLSearchParams({ path });
  const raw = await apiRequest<RawFileContent>(
    `/market/skills/preview/${encodeURIComponent(previewId)}/read?${qs.toString()}`,
    { signal },
  );
  return normalizeFileContent(raw ?? {}, path);
}

/** Stages a market skill for import, forwarding preview_id so backend reuses in-memory ZIP bytes */
export function stageMarketSkillImport(
  payload: StageMarketSkillImportPayload,
  signal?: AbortSignal,
): Promise<SkillImportInspectionDto> {
  return apiRequest<SkillImportInspectionDto>('/skills/import/stage', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}
