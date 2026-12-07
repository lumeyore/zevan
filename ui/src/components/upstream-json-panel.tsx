import {
  CaretDown,
  Code,
  Copy,
  Eye,
  EyeSlash,
  FileText,
  Trash,
  WarningCircle,
} from '@phosphor-icons/react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { FieldError, Textarea } from '@/components/ui/input';
import { FieldLabel } from '@/components/upstream-sheet-fields';
import type { UpstreamSheetController } from '@/components/use-upstream-sheet-controller';
import type { UpstreamDetail } from '@/lib/api';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { copyWithToast, readClipboardText } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const JSON_ADD_PLACEHOLDER =
  '粘贴 mcpServers JSON 或裸服务配置，或点击右上角「示例 ▾」插入模板';

export const JSON_EXAMPLE_TEMPLATES = {
  stdio: JSON.stringify(
    {
      mcpServers: {
        'my-mcp': {
          command: 'npx',
          args: ['-y', '@scope/mcp-server'],
          env: {
            API_KEY: ['$', '{env:MY_API_KEY}'].join(''),
          },
        },
      },
    },
    null,
    2,
  ),
  http: JSON.stringify(
    {
      mcpServers: {
        'remote-docs': {
          type: 'http',
          url: 'https://example.com/mcp',
          headers: {
            Authorization: `Bearer ${['$', '{env:API_TOKEN}'].join('')}`,
          },
        },
      },
    },
    null,
    2,
  ),
} as const;

const JSON_TOOLBAR_BTN = 'h-6 rounded-[6px] px-1.5 text-[0.6875rem]';

/** 渲染上游抽屉的 JSON 编辑与脱敏预览面板 */
export function UpstreamJsonPanel({
  ctrl,
  detail,
}: {
  ctrl: UpstreamSheetController;
  detail: UpstreamDetail | null;
}) {
  const [exampleOpen, setExampleOpen] = useState(false);
  const exampleMenuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(exampleOpen, () => setExampleOpen(false), exampleMenuRef);

  const isMaskedReadonly = Boolean(
    ctrl.isEdit && detail && ctrl.hasRedactedSecrets && !ctrl.showSecrets,
  );
  const canFormat =
    !isMaskedReadonly &&
    (ctrl.jsonAnalysis.kind === 'single' ||
      (ctrl.jsonAnalysis.kind === 'multi' && ctrl.jsonAnalysis.selected)) &&
    !ctrl.jsonBlockingError;

  const handleReadClipboardForJson = async () => {
    const raw = await readClipboardText('请直接 Ctrl+V 粘贴');
    if (raw) ctrl.applyFormattedJsonString(raw);
  };

  return (
    <div className="min-w-0 space-y-3">
      {ctrl.jsonAnalysis.kind === 'multi' && (
        <div className="space-y-2 rounded-[9px] border border-amber-500/30 bg-amber-500/8 p-3 text-[0.75rem]">
          <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200">
            <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-amber-500" />
            <span>
              检测到 {ctrl.jsonAnalysis.candidates.length} 个服务，请点选 1 个导入当前配置：
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label="选择要导入的单个服务"
            className="flex flex-wrap items-center gap-1.5 pt-0.5"
          >
            {ctrl.jsonAnalysis.candidates.map((cand) => {
              const active = ctrl.selectedMultiKey === cand;
              return (
                <button
                  key={cand}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => ctrl.handleSelectMultiCandidate(cand)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 font-mono text-[0.71875rem] font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                      : 'border-border-strong bg-card text-foreground hover:bg-surface-hover',
                  )}
                >
                  <span>{cand}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {ctrl.ignoredKeyNotice && (
        <div className="rounded-[8px] border border-border bg-card-subtle px-3 py-2 text-[0.71875rem] text-ink-2">
          {ctrl.ignoredKeyNotice}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel
            label="JSON"
            required={!ctrl.isJsonLockedOriginal}
            tip="兼容 mcpServers 包裹对象、带名对象及裸 command/url 对象；修改与表单实时同步"
          />

          {ctrl.isEdit ? (
            <div data-testid="json-edit-toolbar" className="flex shrink-0 items-center gap-1">
              {ctrl.hasRedactedSecrets && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={ctrl.toggleSecrets}
                  className={JSON_TOOLBAR_BTN}
                >
                  {ctrl.showSecrets ? (
                    <EyeSlash className="size-3.5" />
                  ) : (
                    <Eye className="size-3.5" />
                  )}
                  {ctrl.showSecrets ? '遮罩预览' : '显示明文编辑'}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() =>
                  void copyWithToast(
                    isMaskedReadonly ? ctrl.redactedPreview.jsonText : ctrl.jsonText,
                    isMaskedReadonly ? '已复制脱敏 JSON' : '已复制 JSON 配置',
                  )
                }
                className={JSON_TOOLBAR_BTN}
              >
                <Copy className="size-3.5" />
                复制
              </Button>
            </div>
          ) : (
            <div data-testid="json-add-toolbar" className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void handleReadClipboardForJson()}
                className={JSON_TOOLBAR_BTN}
              >
                <FileText className="size-3.5" />
                粘贴
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!canFormat}
                onClick={ctrl.handleFormatStandardJson}
                className={JSON_TOOLBAR_BTN}
              >
                <Code className="size-3.5" />
                格式化
              </Button>
              <div ref={exampleMenuRef} className="relative">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-expanded={exampleOpen}
                  aria-haspopup="menu"
                  onClick={() => setExampleOpen((prev) => !prev)}
                  className={JSON_TOOLBAR_BTN}
                >
                  <span>示例</span>
                  <CaretDown weight="bold" className="size-2.5" />
                </Button>
                {exampleOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full z-30 mt-1 min-w-[7.5rem] rounded-[8px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_10px_28px_-8px_rgba(15,23,42,0.22)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.58)]"
                  >
                    {(
                      [
                        ['stdio', 'STDIO 示例'],
                        ['http', 'HTTP 示例'],
                      ] as const
                    ).map(([kind, label]) => (
                      <button
                        key={kind}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setExampleOpen(false);
                          ctrl.handleInsertExample(kind);
                        }}
                        className="flex w-full items-center rounded-[6px] px-2.5 py-1.5 text-left text-[0.71875rem] text-foreground transition-colors hover:bg-surface-hover cursor-pointer"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={!ctrl.jsonText}
                onClick={ctrl.handleClearJson}
                className={JSON_TOOLBAR_BTN}
              >
                <Trash className="size-3.5" />
                清空
              </Button>
            </div>
          )}
        </div>

        {isMaskedReadonly ? (
          <div className="space-y-1.5">
            {ctrl.redactPreviewHasError ? (
              <div className="rounded-[8px] border border-destructive/40 bg-card-subtle px-3 py-4 text-[0.75rem] leading-relaxed text-ink-2">
                当前配置存在校验错误，请点击右上角「显示明文编辑」修正。
              </div>
            ) : (
              <>
                <pre className="min-h-[16rem] w-full overflow-x-auto rounded-[8px] border border-border bg-card-subtle p-3 font-mono text-[0.75rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-all">
                  {ctrl.redactedPreview.jsonText}
                </pre>
                <p data-testid="json-masked-status" className="text-[0.6875rem] text-ink-3">
                  凭据已脱敏（只读），点击右上角「显示明文编辑」后可修改
                </p>
              </>
            )}
          </div>
        ) : (
          <Textarea
            rows={14}
            spellCheck={false}
            value={ctrl.jsonText}
            error={Boolean(ctrl.effectiveJsonError)}
            onChange={(e) => ctrl.handleJsonInputChange(e.target.value)}
            onPaste={ctrl.handleJsonPaste}
            placeholder={JSON_ADD_PLACEHOLDER}
            className="min-h-[17.5rem] resize-y rounded-[8px] bg-card font-mono text-[0.75rem] leading-relaxed"
          />
        )}

        {ctrl.effectiveJsonError ? (
          <FieldError message={ctrl.effectiveJsonError} />
        ) : (
          ctrl.jsonText.trim() !== '' &&
          !isMaskedReadonly && (
            <p className="text-[0.6875rem] text-ink-3">
              已识别为{' '}
              <span className="font-mono font-medium text-foreground">
                {ctrl.form.transport.toUpperCase()}
              </span>{' '}
              服务
            </p>
          )
        )}
      </div>
    </div>
  );
}
