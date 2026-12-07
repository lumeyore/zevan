import { Switch as MotionSwitch, type SwitchProps } from '@/components/motion/switch';

/** 紧凑桌面尺寸封装，使用原生 sm 盒模型尺寸 */
export function DesktopSwitch({ size = 'sm', ...props }: SwitchProps) {
  return <MotionSwitch size={size} {...props} />;
}
