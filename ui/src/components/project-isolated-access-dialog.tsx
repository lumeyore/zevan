import { useEffect, useMemo, useState } from 'react';
import { ClientIcon, PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { CodeSnippet } from '@/components/code-snippet';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/motion/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { type EntryTokenItem, fetchTokens } from '@/lib/api';
import { buildClientMcpSnippet } from '@/lib/format';
import { useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

// biome-ignore lint/suspicious/noTemplateCurlyInString: 向客户端配置片段输出环境变量占位符语法
const ENV_TOKEN_PLACEHOLDER = '${ZEVAN_TOKEN}';

export interface ProjectIsolatedAccessDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  entryUrl: string;
  entryTokens?: EntryTokenItem[];
  hasEnabledUpstreams?: boolean;
}

/** 渲染项目独立接入弹窗，支持全客户端方言与入口令牌切换 */
export function ProjectIsolatedAccessDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  entryUrl,
  entryTokens,
  hasEnabledUpstreams = true,
}: ProjectIsolatedAccessDialogProps) {
  const { copied, copy, reset } = useCopyFeedback();
  const [selectedClientId, setSelectedClientId] = useState<string>('claude-code');
  const [selectedTokenId, setSelectedTokenId] = useState<string>('__placeholder__');
  const [fetchedTokens, setFetchedTokens] = useState<EntryTokenItem[]>([]);

  const tokens = entryTokens && entryTokens.length > 0 ? entryTokens : fetchedTokens;

  useEffect(() => {
    void entryUrl;
    if (!open) {
      reset();
      return;
    }
    if (entryTokens && entryTokens.length > 0) return;
    let cancelled = false;
    void fetchTokens()
      .then((res) => {
        if (!cancelled) setFetchedTokens(res.entryTokens || []);
      })
      .catch(() => {
        if (!cancelled) setFetchedTokens([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, entryUrl, entryTokens, reset]);

  const selectedClient = useMemo(
    () =>
      PRESET_CLIENT_OPTIONS.find((opt) => opt.id === selectedClientId) ?? PRESET_CLIENT_OPTIONS[0],
    [selectedClientId],
  );

  const selectedTokenValue = useMemo(() => {
    if (selectedTokenId === '__placeholder__') return ENV_TOKEN_PLACEHOLDER;
    const found = tokens.find((t) => t.id === selectedTokenId);
    return found?.token || ENV_TOKEN_PLACEHOLDER;
  }, [selectedTokenId, tokens]);

  const snippet = useMemo(() => {
    if (!entryUrl || !projectId) return null;
    return buildClientMcpSnippet(
      entryUrl,
      selectedTokenValue,
      selectedClient?.id,
      selectedClient?.name,
      `zevan-${projectId}`,
    );
  }, [entryUrl, projectId, selectedTokenValue, selectedClient]);

  const handleCopy = () => copy(entryUrl, '已复制项目独立接入地址');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,44rem)] max-w-[44rem] overflow-hidden">
        <DialogHeader>
          <DialogTitle>独立接入 · {projectName}</DialogTitle>
          <DialogDescription>
            仅暴露本项目专属 MCP；常规用法接入默认{' '}
            <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
              /gateway
            </code>{' '}
            即可。
          </DialogDescription>
        </DialogHeader>

        {hasEnabledUpstreams === false && (
          <div
            role="note"
            className="rounded-[8px] border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-[0.71875rem] leading-relaxed text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/[0.10] dark:text-amber-300"
          >
            暂无已启用的专属服务
          </div>
        )}

        {entryUrl && (
          <div className="min-w-0 max-w-full space-y-3">
            <div
              role="button"
              tabIndex={0}
              aria-label="点击复制项目独立接入地址"
              onClick={() => void handleCopy()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handleCopy();
                }
              }}
              className="group/ep flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-[8px] border border-border bg-card-subtle px-2.5 py-1.5 transition-colors hover:border-border-strong hover:bg-surface-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
            >
              <code
                title={entryUrl}
                className="block min-w-0 flex-1 truncate font-mono text-[0.71875rem] font-medium text-foreground"
              >
                {entryUrl}
              </code>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopy();
                }}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border px-2 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                  copied
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-border bg-card text-ink-2 group-hover/ep:border-border-strong hover:text-foreground',
                )}
              >
                <CopyStateIcon copied={copied} className="size-3" />
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <span className="text-[0.6875rem] font-medium text-ink-3">目标客户端</span>
                <Select value={selectedClientId} onValueChange={setSelectedClientId}>
                  <SelectTrigger className="h-8 rounded-[8px] bg-card px-2.5 text-[0.75rem]">
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                      {selectedClient && (
                        <ClientIcon id={selectedClient.id} className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">{selectedClient?.name || selectedClientId}</span>
                    </span>
                  </SelectTrigger>
                  <SelectContent className="max-h-72 overflow-y-auto">
                    {PRESET_CLIENT_OPTIONS.map((opt) => (
                      <SelectItem key={opt.id} value={opt.id}>
                        <span className="inline-flex items-center gap-1.5">
                          <ClientIcon id={opt.id} className="size-3.5 shrink-0" />
                          <span>{opt.name}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="min-w-0 space-y-1">
                <span className="text-[0.6875rem] font-medium text-ink-3">入口令牌</span>
                <Select value={selectedTokenId} onValueChange={setSelectedTokenId}>
                  <SelectTrigger className="h-8 rounded-[8px] bg-card px-2.5 text-[0.75rem]">
                    <span className="truncate">
                      {selectedTokenId === '__placeholder__'
                        ? '环境变量占位符'
                        : (tokens.find((tok) => tok.id === selectedTokenId)?.name ??
                          '环境变量占位符')}
                    </span>
                  </SelectTrigger>
                  <SelectContent className="max-h-72 overflow-y-auto">
                    <SelectItem value="__placeholder__">环境变量占位符</SelectItem>
                    {tokens.map((tok) => (
                      <SelectItem key={tok.id} value={tok.id}>
                        {tok.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {snippet && (
              <CodeSnippet
                title={
                  snippet.configPathHint
                    ? `${snippet.title} · ${snippet.configPathHint}`
                    : snippet.title
                }
                language={snippet.language}
                code={snippet.code}
                copyNotice={`已复制 ${selectedClient?.name || '客户端'} 配置片段`}
              />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
