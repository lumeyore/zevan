import { CopySimple, Minus, Square, X } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import {
  closeDesktopWindow,
  isTauriDesktop,
  minimizeDesktopWindow,
  subscribeDesktopWindowResize,
  toggleMaximizeDesktopWindow,
} from '@/lib/tauri';

export function WindowControls({ closeToTray = true }: { closeToTray?: boolean }) {
  const [maximized, setMaximized] = useState(false);
  const inTauri = isTauriDesktop();

  useEffect(() => {
    if (!inTauri) return;
    return subscribeDesktopWindowResize(setMaximized);
  }, [inTauri]);

  if (!inTauri) return null;

  const closeTip = closeToTray ? '隐藏至系统托盘' : '关闭窗口并退出';
  const closeAriaLabel = closeToTray ? '关闭窗口并隐藏至系统托盘' : '关闭窗口并退出 Zevan';

  return (
    <div className="flex h-full items-stretch select-none" data-tauri-no-drag>
      <Tooltip content="最小化" side="bottom" sideOffset={6}>
        <button
          type="button"
          aria-label="最小化窗口"
          onClick={() => void minimizeDesktopWindow()}
          className="grid h-full w-[44px] place-items-center text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
        >
          <Minus className="size-3.5" weight="bold" />
        </button>
      </Tooltip>

      <Tooltip content={maximized ? '向下还原' : '最大化'} side="bottom" sideOffset={6}>
        <button
          type="button"
          aria-label={maximized ? '向下还原窗口' : '最大化窗口'}
          onClick={() => {
            void toggleMaximizeDesktopWindow().then(setMaximized);
          }}
          className="grid h-full w-[44px] place-items-center text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
        >
          {maximized ? <CopySimple className="size-3.5" /> : <Square className="size-3" />}
        </button>
      </Tooltip>

      <Tooltip content={closeTip} side="bottom" sideOffset={6}>
        <button
          type="button"
          aria-label={closeAriaLabel}
          onClick={() => void closeDesktopWindow()}
          className="grid h-full w-[46px] place-items-center text-ink-2 transition-colors hover:bg-[#e81123] hover:text-white cursor-pointer"
        >
          <X className="size-3.5" weight="bold" />
        </button>
      </Tooltip>
    </div>
  );
}
