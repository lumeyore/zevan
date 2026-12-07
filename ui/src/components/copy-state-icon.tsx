import { Check, Copy } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';

export interface CopyStateIconProps {
  // 已复制瞬态标记
  copied: boolean;
  // 图标容器尺寸类名
  className?: string;
  // 待复制图标附加类名
  copyClassName?: string;
  // 已复制图标附加类名
  checkClassName?: string;
}

/** 渲染带克制淡入缩放过渡的复制状态切换图标 */
export function CopyStateIcon({
  copied,
  className = 'size-3',
  copyClassName,
  checkClassName,
}: CopyStateIconProps) {
  return (
    <span
      aria-hidden="true"
      data-copy-state={copied ? 'copied' : 'idle'}
      className={cn('relative inline-grid shrink-0 place-items-center', className)}
    >
      <Copy
        className={cn(
          'col-start-1 row-start-1 size-full transition-[opacity,transform] duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
          copied ? 'scale-75 opacity-0' : 'scale-100 opacity-100',
          copyClassName,
        )}
      />
      <Check
        weight="bold"
        className={cn(
          'col-start-1 row-start-1 size-full transition-[opacity,transform] duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
          copied ? 'scale-100 opacity-100' : 'scale-75 opacity-0',
          checkClassName,
        )}
      />
    </span>
  );
}
