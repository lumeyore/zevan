import { CopySimple, Minus, Square, X } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { useI18n } from '@/lib/i18n';
import {
  closeDesktopWindow,
  isTauriDesktop,
  minimizeDesktopWindow,
  subscribeDesktopWindowResize,
  toggleMaximizeDesktopWindow,
} from '@/lib/tauri';

export function WindowControls({ closeToTray = true }: { closeToTray?: boolean }) {
  const { t } = useI18n();
  const [maximized, setMaximized] = useState(false);
  const inTauri = isTauriDesktop();

  useEffect(() => {
    if (!inTauri) return;
    return subscribeDesktopWindowResize(setMaximized);
  }, [inTauri]);

  if (!inTauri) return null;

  const closeTip = closeToTray ? t('shell.window.closeToTray') : t('shell.window.closeAndQuit');
  const closeAriaLabel = closeToTray
    ? t('shell.window.closeToTrayAria')
    : t('shell.window.closeAndQuitAria');

  return (
    <div className="flex h-full items-stretch select-none" data-tauri-no-drag>
      <Tooltip content={t('shell.window.minimize')} side="bottom" sideOffset={6}>
        <button
          type="button"
          aria-label={t('shell.window.minimizeAria')}
          onClick={() => void minimizeDesktopWindow()}
          className="grid h-full w-[44px] place-items-center text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
        >
          <Minus className="size-3.5" weight="regular" />
        </button>
      </Tooltip>

      <Tooltip
        content={maximized ? t('shell.window.restore') : t('shell.window.maximize')}
        side="bottom"
        sideOffset={6}
      >
        <button
          type="button"
          aria-label={maximized ? t('shell.window.restoreAria') : t('shell.window.maximizeAria')}
          onClick={() => {
            void toggleMaximizeDesktopWindow().then(setMaximized);
          }}
          className="grid h-full w-[44px] place-items-center text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
        >
          {maximized ? (
            <CopySimple className="size-3.5" weight="regular" />
          ) : (
            <Square className="size-[0.8125rem]" weight="regular" />
          )}
        </button>
      </Tooltip>

      <Tooltip content={closeTip} side="bottom" sideOffset={6}>
        <button
          type="button"
          aria-label={closeAriaLabel}
          onClick={() => void closeDesktopWindow()}
          className="grid h-full w-[46px] place-items-center text-ink-2 transition-colors hover:bg-[#e81123] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
        >
          <X className="size-3.5" weight="regular" />
        </button>
      </Tooltip>
    </div>
  );
}
