import { X } from '@phosphor-icons/react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as React from 'react';
import { Drawer, type DrawerProps } from '@/components/motion/drawer';
import { EASE_OUT } from '@/lib/ease';
import { openLayer } from '@/lib/layers';
import { mergeRefs } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

/** 主画布非滚动抽屉遮罩挂载节点标识 */
export const APP_MAIN_OVERLAY_HOST_ID = 'zevan-main-overlay-root';

/** 悬浮层克制进场过渡 */
export const OVERLAY_ENTER_TRANSITION = { duration: 0.15, ease: EASE_OUT } as const;

/** 悬浮层克制退场过渡 */
export const OVERLAY_EXIT_TRANSITION = { duration: 0.11, ease: EASE_OUT } as const;

/** 生成悬浮层克制进出场动效参数 */
export function getPopoverMotionProps(reduced: boolean | null, ready = true) {
  const hidden = reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97 };
  return {
    initial: hidden,
    animate: ready
      ? { opacity: 1, scale: 1, transition: reduced ? { duration: 0 } : OVERLAY_ENTER_TRANSITION }
      : hidden,
    exit: reduced
      ? { opacity: 0, transition: { duration: 0 } }
      : { opacity: 0, scale: 0.97, transition: OVERLAY_EXIT_TRANSITION },
  };
}

/** 解析悬浮层按定位方向的缩放原点 */
export function resolvePopoverTransformOrigin(placement?: string): string {
  const [side = 'bottom', align] = (placement ?? 'bottom-start').split('-');
  const v = side === 'top' ? 'bottom' : side === 'bottom' ? 'top' : 'center';
  const h =
    side === 'left'
      ? 'right'
      : side === 'right'
        ? 'left'
        : align === 'end'
          ? 'right'
          : align === 'start'
            ? 'left'
            : 'center';
  return `${v} ${h}`;
}

/** 将已挂载的模态弹窗注册到全局焦点与按键层栈 */
function DialogLayerBridge({ contentRef }: { contentRef: React.RefObject<HTMLDivElement | null> }) {
  React.useLayoutEffect(
    () =>
      openLayer({
        contains: (target) => Boolean(contentRef.current?.contains(target)),
        traps: true,
        escape: true,
      }),
    [contentRef],
  );
  return null;
}

export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn('zv-dialog-overlay fixed inset-0 z-[60] m-0 bg-black/45', className)}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, ...props }, ref) => {
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const mergedRef = React.useMemo(() => mergeRefs(contentRef, ref), [ref]);

  return (
    <DialogPrimitive.Portal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={mergedRef}
        className={cn(
          'zv-dialog-content fixed left-1/2 top-1/2 z-[60] flex w-[min(92vw,34rem)] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-hidden rounded-[10px] border border-border-strong/80 bg-popover p-4 text-popover-foreground shadow-xl focus:outline-none md:left-[calc(50%+var(--zv-sidebar-width)/2)] md:max-w-[calc(100vw-var(--zv-sidebar-width)-2rem)]',
          className,
        )}
        {...props}
      >
        <DialogLayerBridge contentRef={contentRef} />
        {children}
        <DialogPrimitive.Close
          aria-label="关闭弹窗"
          className="absolute right-3.5 top-3.5 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
        >
          <X className="size-3.5" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex min-w-0 flex-col gap-1 pr-6', className)} {...props} />;
}

export const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      'text-balance text-[0.9375rem] font-semibold leading-snug text-foreground',
      className,
    )}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

export const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-pretty text-[0.78125rem] leading-relaxed text-ink-2', className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex items-center justify-end gap-2 pt-2', className)} {...props} />;
}

const APP_DRAWER_PANEL_SURFACE =
  'max-w-none overflow-hidden rounded-[12px] border border-border bg-card text-foreground shadow-[0_16px_40px_-12px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[0_20px_48px_-12px_rgba(0,0,0,0.62),0_0_0_1px_rgba(255,255,255,0.06)]';

/** 解析应用悬浮侧抽屉的遮罩与面板定位类 */
export function resolveAppDrawerLayout(
  side: 'left' | 'right',
  contained: boolean,
): { backdropClassName: string; panelClassName: string } {
  if (contained) {
    return {
      backdropClassName: 'bg-black/22 dark:bg-black/38 backdrop-blur-none',
      panelClassName: cn(
        'inset-y-auto top-3 bottom-3 w-[min(32rem,calc(100%-24px))]',
        APP_DRAWER_PANEL_SURFACE,
        side === 'right' ? 'right-3' : 'left-3',
      ),
    };
  }
  return {
    backdropClassName:
      'inset-auto top-[var(--zv-header-height)] right-0 bottom-0 left-0 h-auto w-auto bg-black/22 dark:bg-black/38 backdrop-blur-none',
    panelClassName: cn(
      'inset-y-auto top-[calc(var(--zv-header-height)+12px)] bottom-3 w-[min(32rem,calc(100vw-24px))]',
      APP_DRAWER_PANEL_SURFACE,
      side === 'right' ? 'right-3' : 'left-3',
    ),
  };
}

/** 渲染锚定于主画布非滚动视口层的悬浮侧抽屉 */
export function AppDrawer({
  side = 'right',
  className,
  backdropClassName,
  offscreen = '106%',
  fade = true,
  ...props
}: DrawerProps) {
  const [portalHost, setPortalHost] = React.useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' ? document.getElementById(APP_MAIN_OVERLAY_HOST_ID) : null,
  );

  React.useLayoutEffect(() => {
    if (!props.open || typeof document === 'undefined') return;
    const host = document.getElementById(APP_MAIN_OVERLAY_HOST_ID);
    if (host !== portalHost) {
      setPortalHost(host);
    }
  }, [props.open, portalHost]);

  const resolvedHost = portalHost?.isConnected
    ? portalHost
    : typeof document !== 'undefined'
      ? document.getElementById(APP_MAIN_OVERLAY_HOST_ID)
      : null;
  const contained = Boolean(resolvedHost);
  const layout = resolveAppDrawerLayout(side, contained);

  return (
    <Drawer
      side={side}
      offscreen={offscreen}
      fade={fade}
      portalContainer={resolvedHost}
      contained={contained}
      backdropClassName={cn(layout.backdropClassName, backdropClassName)}
      className={cn(layout.panelClassName, className)}
      {...props}
    />
  );
}
