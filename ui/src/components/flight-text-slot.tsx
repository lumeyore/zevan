import type { ReactNode } from 'react';

export interface FlightTextSlotProps {
  children: ReactNode;
  baseClassName?: string;
}

/** 隔离 React 基线内容与画布帧动画临时文本，防止 DOM 协调冲突 */
export function FlightTextSlot({ children, baseClassName }: FlightTextSlotProps) {
  return (
    <>
      <span data-flight-base="" className={baseClassName}>
        {children}
      </span>
      <span data-flight-live="" style={{ display: 'none' }} />
    </>
  );
}
