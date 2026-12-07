import { Info } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';

export interface InfoTooltipProps {
  // 气泡说明内容
  content: React.ReactNode;
  // 无障碍按钮标签
  ariaLabel: string;
  // 气泡弹出方向
  side?: 'top' | 'right' | 'bottom' | 'left';
  // 气泡与触发器间距
  sideOffset?: number;
  // 阻止点击与按键冒泡
  stopPropagation?: boolean;
  // 禁止窗口拖拽标记
  noDrag?: boolean;
  // 触发按钮附加类名
  className?: string;
}

/** 渲染全站统一圆圈信息提示图标 */
export function InfoTooltip({
  content,
  ariaLabel,
  side = 'top',
  sideOffset = 6,
  stopPropagation = false,
  noDrag = false,
  className,
}: InfoTooltipProps) {
  return (
    <Tooltip content={content} side={side} sideOffset={sideOffset}>
      <button
        type="button"
        aria-label={ariaLabel}
        data-tauri-no-drag={noDrag ? '' : undefined}
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
        onKeyDown={stopPropagation ? (e) => e.stopPropagation() : undefined}
        className={cn(
          "relative inline-flex size-4 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-help after:content-[''] after:absolute after:-inset-2",
          className,
        )}
      >
        <Info className="size-3.5" />
      </button>
    </Tooltip>
  );
}
