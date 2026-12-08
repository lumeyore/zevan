import type { ReactNode } from 'react';

export interface FlightTextSlotProps {
  children: ReactNode;
  baseClassName?: string;
}

/** Isolate React baseline content from transient canvas frame text to prevent DOM reconciliation conflicts */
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
