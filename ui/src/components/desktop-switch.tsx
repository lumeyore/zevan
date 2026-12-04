import { Switch as MotionSwitch, type SwitchProps } from '@/components/motion/switch';
import { cn } from '@/lib/utils';

/**
 * 紧凑桌面尺寸封装，复用 @beui/switch 弹簧形变
 */
export function DesktopSwitch({ className, ...props }: SwitchProps) {
  return (
    <span className={cn('inline-flex items-center origin-center scale-[0.76]', className)}>
      <MotionSwitch {...props} />
    </span>
  );
}
