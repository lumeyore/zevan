import type { BackupDiffBucket } from '@/lib/api';

/** 格式化字节大小为 MB 文本 */
export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 提取发行日期的年月日片段 */
export function formatReleaseDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : trimmed;
}

/** 校验本机回环监听地址与端口范围 */
export function validateListenAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '请填写监听地址（如 127.0.0.1:18765）';
  const match = /^127\.0\.0\.1:(\d+)$/.exec(trimmed);
  if (!match) return '须为 127.0.0.1 回环地址加端口（如 127.0.0.1:18765）';
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return '监听端口须为 1 到 65535 之间的整数';
  }
  return null;
}

/** 校验基础运行整数参数范围 */
export function validateIntSetting(
  raw: string,
  min: number,
  max: number | null,
  label: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return `请填写${label}`;
  if (!/^\d+$/.test(trimmed)) return `${label}须为整数`;
  const num = Number(trimmed);
  if (max !== null && (num < min || num > max)) return `${label}须在 ${min} 到 ${max} 之间`;
  if (num < min) return `${label}须不小于 ${min}`;
  return null;
}

/** 生成备份导出文件名 */
export function buildBackupFileName(): string {
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `zevan-backup-${yyyy}${mm}${dd}.json`;
}

/** 渲染单组备份导入差异明细 */
export function renderDiffGroup(title: string, bucket: BackupDiffBucket) {
  const total = bucket.added.length + bucket.overwritten.length + bucket.skipped.length;
  return (
    <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[0.75rem] font-semibold text-foreground">{title}</span>
        <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] tabular-nums">
          <span className="rounded-[6px] bg-emerald-500/12 px-1.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
            新增 {bucket.added.length}
          </span>
          <span className="rounded-[6px] bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
            覆盖 {bucket.overwritten.length}
          </span>
          <span className="rounded-[6px] bg-secondary px-1.5 py-0.5 font-medium text-ink-2">
            跳过 {bucket.skipped.length}
          </span>
        </div>
      </div>

      {total === 0 ? (
        <div className="text-[0.71875rem] text-ink-3">备份包未包含此类项</div>
      ) : (
        <div className="space-y-1.5 text-[0.71875rem]">
          {bucket.added.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">新增：</span>
              {bucket.added.map((item) => (
                <span
                  key={`add-${item}`}
                  className="rounded-[6px] border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-emerald-700 dark:text-emerald-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.overwritten.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">覆盖：</span>
              {bucket.overwritten.map((item) => (
                <span
                  key={`over-${item}`}
                  className="rounded-[6px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] text-amber-700 dark:text-amber-300"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          {bucket.skipped.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="shrink-0 text-ink-3">跳过：</span>
              {bucket.skipped.map((item) => (
                <span
                  key={`skip-${item}`}
                  className="rounded-[6px] border border-border bg-card px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-2"
                >
                  {item}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
