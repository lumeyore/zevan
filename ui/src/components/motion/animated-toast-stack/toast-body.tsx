'use client';

import { CheckCircle, CircleNotch, Info, Warning, X, XCircle } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { EASE_OUT } from '@/lib/ease';
import { cn } from '@/lib/utils';
import type { AnimatedToast, ToastClassNames, ToastStatus } from './types';

// Neutral/info stay ink-toned while semantic states carry restrained status colors
const STATUS_COLOR: Record<ToastStatus, string> = {
  neutral: 'text-ink-3',
  info: 'text-ink-2',
  warning: 'text-amber-600 dark:text-amber-400',
  loading: 'text-foreground',
  success: 'text-emerald-600 dark:text-emerald-400',
  error: 'text-rose-600 dark:text-rose-400',
};

const SWAP = { duration: 0.15, ease: EASE_OUT } as const;

function renderStatusIcon(status: ToastStatus): ReactNode {
  switch (status) {
    case 'success':
      return <CheckCircle weight="fill" className="size-4" />;
    case 'warning':
      return <Warning weight="fill" className="size-4" />;
    case 'error':
      return <XCircle weight="fill" className="size-4" />;
    case 'loading':
      return <CircleNotch className="size-4" />;
    default:
      return <Info weight="fill" className="size-4" />;
  }
}

function Swap({
  id,
  reduce,
  className = 'block min-w-0',
  children,
}: {
  id: string;
  reduce: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.span
        key={id}
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
        animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
        exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6 }}
        transition={reduce ? { duration: 0 } : SWAP}
        className={className}
      >
        {children}
      </motion.span>
    </AnimatePresence>
  );
}

export interface ToastBodyProps {
  toast: AnimatedToast;
  /** Single-line toast without description or action */
  compact?: boolean;
  /** How many other toasts are waiting, shown as +N */
  others?: number;
  onDismiss?: (id: string) => void;
  dismissLabel: string;
  moreLabel: string;
  classNames?: ToastClassNames;
  icons?: Partial<Record<ToastStatus, ReactNode>>;
  renderToast?: (toast: AnimatedToast) => ReactNode;
  reduce: boolean;
}

/** Single-row horizontal toast body with unboxed semantic icon, text stack, and inline actions */
export function ToastBody({
  toast,
  compact = false,
  others = 0,
  onDismiss,
  dismissLabel,
  moreLabel,
  classNames,
  icons,
  renderToast,
  reduce,
}: ToastBodyProps) {
  const [clickedAction, setClickedAction] = useState<AnimatedToast['action'] | null>(null);
  if (renderToast) return <>{renderToast(toast)}</>;

  const status = toast.status ?? 'neutral';
  const actionConsumed = Boolean(toast.action && clickedAction === toast.action);
  const icon = icons?.[status] ?? toast.icon ?? renderStatusIcon(status);
  const canDismiss = toast.dismissible !== false && Boolean(onDismiss);
  const hasDescription = !compact && Boolean(toast.description);
  const hasAction = !compact && Boolean(toast.action);

  const count =
    others > 0 ? (
      <span className="inline-flex h-5 shrink-0 items-center rounded-[5px] bg-card-subtle px-1.5 text-[11px] font-medium tabular-nums text-ink-3 dark:bg-white/[0.08]">
        <span aria-hidden="true">+{others}</span>
        <span className="sr-only">{moreLabel}</span>
      </span>
    ) : null;

  return (
    <div
      data-toast-body="true"
      className={cn(
        'flex items-center gap-2.5 pl-3 pr-2.5 py-2',
        compact ? 'w-max min-w-[260px] max-w-[min(420px,calc(100vw-2rem))]' : 'w-full',
      )}
    >
      <span
        data-toast-icon={status}
        className={cn(
          'relative inline-flex size-4 shrink-0 items-center justify-center',
          STATUS_COLOR[status],
          classNames?.iconWrap,
        )}
      >
        <Swap id={status} reduce={reduce} className="flex items-center justify-center">
          <span className={cn('flex', status === 'loading' && 'animate-spin')}>{icon}</span>
        </Swap>
      </span>

      <div className={cn('relative min-w-0 flex-1', classNames?.content)}>
        <div className="relative flex min-w-0 items-center gap-1.5">
          <Swap id={`${status}-${String(toast.title)}`} reduce={reduce}>
            <span
              className={cn(
                'line-clamp-2 block break-words text-[13px] font-semibold leading-snug text-foreground',
                classNames?.title,
              )}
            >
              {toast.title}
            </span>
          </Swap>
          {count}
        </div>
        {hasDescription ? (
          <div className="relative">
            <Swap id={`${status}-${String(toast.description)}`} reduce={reduce}>
              <span
                className={cn(
                  'mt-0.5 line-clamp-2 block break-words text-[11px] leading-snug text-ink-3',
                  classNames?.description,
                )}
              >
                {toast.description}
              </span>
            </Swap>
          </div>
        ) : null}
      </div>

      {hasAction || canDismiss ? (
        <div className="ml-1 flex shrink-0 items-center gap-1">
          {hasAction && toast.action ? (
            <button
              type="button"
              disabled={actionConsumed}
              data-toast-action="true"
              onClick={() => {
                if (!toast.action || actionConsumed) return;
                setClickedAction(toast.action);
                toast.action.onClick(toast);
              }}
              className={cn(
                'inline-flex h-[25px] shrink-0 cursor-pointer items-center whitespace-nowrap rounded-[6px] bg-card-subtle px-2.5 text-[11.5px] font-semibold text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 dark:bg-white/[0.08] dark:hover:bg-white/[0.14]',
                classNames?.action,
              )}
            >
              {toast.action.label}
            </button>
          ) : null}
          {canDismiss ? (
            <Tooltip content={dismissLabel} side="top">
              <button
                type="button"
                onClick={() => onDismiss?.(toast.id)}
                aria-label={dismissLabel}
                data-toast-close="true"
                className={cn(
                  'inline-flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-card-subtle hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.08]',
                  classNames?.close,
                )}
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
