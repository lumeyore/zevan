import { Switch as MotionSwitch, type SwitchProps } from '@/components/motion/switch';

/** Compact desktop wrapper using the native sm box size */
export function DesktopSwitch({ size = 'sm', ...props }: SwitchProps) {
  return <MotionSwitch size={size} {...props} />;
}
