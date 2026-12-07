import { CaretRight } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useState } from 'react';
import { CodeSnippet } from '@/components/code-snippet';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { InfoTooltip } from '@/components/info-tooltip';
import { CopyButton } from '@/components/motion/copy-button';
import { Tooltip } from '@/components/motion/tooltip';
import type { EntryTokenItem, OverviewResponse, UpstreamSummary } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { formatTime, formatTokensK, normalizeVisibilityClientId } from '@/lib/format';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

const LAZY_ROUTING_RULE_SNIPPET = `## Zevan 自动项目路由规则
- 当当前工作区对应 Zevan 已登记项目，且任务涉及该项目的专属工具或上下文时，先调用 \`zevan__use_project\`（传入目标 \`project\` ID）挂载对应项目；纯常规代码读写或日常问答无需提前挂载。
- 若客户端将 MCP 工具折叠为延迟加载（Lazy），请先搜索并调用 \`zevan__use_project\`，或直接通过 \`zevan__call_tool\` 按需执行目标工具。`;

/** 遮罩令牌明文展示前七后四 */
export function maskToken(token: string): string {
  if (token.length <= 12) return '••••••••••••';
  return `${token.slice(0, 7)}••••••••••••${token.slice(-4)}`;
}

/** 计算单个客户端令牌的最近活跃时间与可见服务摘要 */
export function resolveTokenActivitySummary(
  entry: EntryTokenItem,
  resolvedClientId: string | null,
  overview: OverviewResponse | null | undefined,
  upstreams: UpstreamSummary[] | undefined,
): string | null {
  const clients = overview?.activeClients ?? [];
  const lowerName = entry.name.trim().toLowerCase();
  const matched = clients.find(
    (c) =>
      (c.tokenId && c.tokenId === entry.id) ||
      c.name.trim().toLowerCase() === lowerName ||
      (resolvedClientId &&
        c.clientKind &&
        normalizeVisibilityClientId(c.clientKind) === resolvedClientId),
  );
  const enabledList = (upstreams ?? []).filter((u) => u.enabled);
  const visible = matched?.accessibleServerKeys?.length
    ? enabledList.filter((u) => matched.accessibleServerKeys.includes(`${u.scope}/${u.name}`))
    : enabledList.filter((u) => {
        if (u.scope !== 'global') return false;
        const only = u.agents?.only ?? [];
        if (only.length === 0) return true;
        return Boolean(
          resolvedClientId && only.map(normalizeVisibilityClientId).includes(resolvedClientId),
        );
      });
  const totalTok = visible.reduce((sum, u) => sum + (u.estimatedTokens ?? 0), 0);
  const parts: string[] = [];
  if (matched?.online) parts.push('当前在线');
  else if (matched?.lastSeenAt) parts.push(`最近活跃 ${formatTime(matched.lastSeenAt)}`);
  if (upstreams && upstreams.length > 0) {
    parts.push(`可见 ${visible.length} 服务 (${formatTokensK(totalTok)})`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** 渲染内联轻量化复制图标按钮 */
export function InlineCopyIconButton({
  value,
  tip,
  toastText,
}: {
  value: string;
  tip: string;
  toastText: string;
}) {
  const { copied, copy } = useCopyFeedback();

  return (
    <Tooltip content={copied ? '已复制' : tip} side="top" sideOffset={5}>
      <button
        type="button"
        aria-label={tip}
        onClick={() => void copy(value, toastText)}
        className={cn(
          "relative grid size-6 shrink-0 place-items-center rounded-[6px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-1 after:-inset-x-0.5",
          copied
            ? 'text-emerald-600 dark:text-emerald-400'
            : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
        )}
      >
        <CopyStateIcon copied={copied} className="size-3.5" />
      </button>
    </Tooltip>
  );
}

/** 渲染客户端全局规则折叠片段 */
export function LazyRoutingRuleSection({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className="overflow-hidden rounded-[10px] border border-border bg-card-subtle/65">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover/65 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CaretRight
            weight="bold"
            className={cn(
              'size-3.5 shrink-0 text-ink-3 transition-transform',
              reduce ? 'duration-0' : 'duration-150',
              open && 'rotate-90 text-foreground',
            )}
          />
          <span className="truncate text-[0.78125rem] font-semibold text-foreground">
            客户端全局规则片段
          </span>
          <InfoTooltip
            ariaLabel="客户端全局规则片段说明"
            side="top"
            stopPropagation
            content="可选。将片段贴入客户端的全局规则文件，让支持按目录路由的客户端自动切换项目。"
          />
        </div>
        <CopyButton
          value={LAZY_ROUTING_RULE_SNIPPET}
          showLabel
          labels={{ copy: '复制规则', copied: '已复制' }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onCopy={() => appToast.success('已复制客户端全局规则片段')}
          className="h-6 shrink-0 rounded-[6px] border-border bg-card px-2 text-[0.6875rem]"
        />
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT }}
            className="overflow-hidden border-t border-border"
          >
            <div className="space-y-2.5 px-3.5 py-3">
              <p className="text-[0.71875rem] leading-relaxed text-ink-2">
                贴入客户端的全局规则文件，以按目录自动切换项目。
              </p>
              <CodeSnippet
                title="全局规则片段"
                language="markdown"
                code={LAZY_ROUTING_RULE_SNIPPET}
                copyNotice="已复制客户端全局规则片段"
                maxHeightClassName="max-h-48"
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
