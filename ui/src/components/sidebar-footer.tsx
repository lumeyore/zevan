import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import {
  SidebarAdminTokenIcon,
  SidebarSettingsIcon,
  SidebarThemeIcon,
} from '@/components/sidebar-nav-icons';
import { useI18n } from '@/lib/i18n';
import type { ThemeMode } from '@/lib/theme';
import { cn } from '@/lib/utils';

export interface SidebarFooterProps {
  collapsed: boolean;
  inTauri: boolean;
  settingsActive: boolean;
  packageVersion: string;
  hasAppUpdate: boolean;
  latestVersion?: string;
  mode: ThemeMode;
  onOpenSettings: () => void;
  onPreloadSettings: () => void;
  onOpenTokenDialog: () => void;
  onCycleTheme: (event: React.MouseEvent<HTMLButtonElement>) => void;
}

const RAIL_BTN =
  'zv-focus-ring mx-auto grid size-[36px] place-items-center rounded-[8px] transition-colors cursor-pointer';
const FOOT_BTN =
  'zv-focus-ring grid size-7 shrink-0 place-items-center rounded-[7px] transition-colors hover:bg-sidebar-hover hover:text-foreground cursor-pointer';

/** Single-row sidebar footer bar hosting Settings, version badge, browser token trigger, and theme cycle. */
export function SidebarFooter({
  collapsed,
  inTauri,
  settingsActive,
  packageVersion,
  hasAppUpdate,
  latestVersion,
  mode,
  onOpenSettings,
  onPreloadSettings,
  onOpenTokenDialog,
  onCycleTheme,
}: SidebarFooterProps) {
  const { t } = useI18n();
  const themeModeLabel =
    mode === 'light' ? t('theme.light') : mode === 'dark' ? t('theme.dark') : t('theme.system');

  return (
    <div className="shrink-0 border-t border-[var(--zv-sidebar-seam)] pt-2" data-tauri-no-drag>
      {collapsed ? (
        <div className="flex flex-col items-center gap-1">
          <Tooltip
            content={
              hasAppUpdate
                ? t('nav.settingsWithUpdate', { version: latestVersion ?? '' })
                : t('nav.settingsWithVersion', { version: packageVersion })
            }
            side="right"
            sideOffset={10}
          >
            <button
              type="button"
              aria-label={t('nav.settings')}
              onPointerDown={onPreloadSettings}
              onMouseEnter={onPreloadSettings}
              onFocus={onPreloadSettings}
              onClick={onOpenSettings}
              className={cn(
                RAIL_BTN,
                'group relative',
                settingsActive
                  ? 'bg-sidebar-active text-sidebar-active-fg'
                  : 'text-sidebar-foreground hover:bg-sidebar-hover hover:text-foreground',
              )}
            >
              <SidebarSettingsIcon
                active={settingsActive}
                className={cn(
                  'size-[21px] shrink-0 transition-colors',
                  settingsActive
                    ? 'text-[var(--zv-sidebar-active-icon)]'
                    : 'text-[#52525b] group-hover:text-foreground dark:text-[#a1a1aa]',
                )}
              />
              {hasAppUpdate && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 size-[6px] rounded-full bg-amber-500 ring-2 ring-frame-solid"
                />
              )}
            </button>
          </Tooltip>

          <Tooltip
            content={t('theme.cycleTooltip', { label: themeModeLabel })}
            side="right"
            sideOffset={10}
          >
            <button
              type="button"
              aria-label={t('theme.cycleAria', { label: themeModeLabel })}
              onClick={onCycleTheme}
              className={cn(
                RAIL_BTN,
                'text-[#52525b] hover:bg-sidebar-hover hover:text-foreground dark:text-[#a1a1aa]',
              )}
            >
              <SidebarThemeIcon mode={mode} className="size-[19px]" />
            </button>
          </Tooltip>

          {!inTauri && (
            <Tooltip content={t('nav.adminTokenConfig')} side="right" sideOffset={10}>
              <button
                type="button"
                aria-label={t('nav.adminTokenConfig')}
                onClick={onOpenTokenDialog}
                className={cn(
                  RAIL_BTN,
                  'text-[#52525b] hover:bg-sidebar-hover hover:text-foreground dark:text-[#a1a1aa]',
                )}
              >
                <SidebarAdminTokenIcon className="size-[19px]" />
              </button>
            </Tooltip>
          )}
        </div>
      ) : (
        <div className="flex h-8 min-w-0 items-center justify-between gap-1">
          <button
            type="button"
            onPointerDown={onPreloadSettings}
            onMouseEnter={onPreloadSettings}
            onFocus={onPreloadSettings}
            onClick={onOpenSettings}
            className={cn(
              'press zv-focus-ring group inline-flex h-8 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-[8px] px-2 text-[13px] cursor-pointer',
              settingsActive
                ? 'bg-sidebar-active font-medium text-sidebar-active-fg'
                : 'font-normal text-sidebar-foreground hover:bg-sidebar-hover hover:text-foreground',
            )}
          >
            <SidebarSettingsIcon
              active={settingsActive}
              className={cn(
                'size-[19px] shrink-0 transition-colors',
                settingsActive
                  ? 'text-[var(--zv-sidebar-active-icon)]'
                  : 'text-[#52525b] group-hover:text-foreground dark:text-[#a1a1aa]',
              )}
            />
            <span className="min-w-0 truncate">{t('nav.settings')}</span>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <Tooltip
              content={
                hasAppUpdate
                  ? t('nav.versionUpdateTip', { version: latestVersion ?? '' })
                  : t('nav.versionTooltip', { version: packageVersion })
              }
              side="top"
              sideOffset={6}
            >
              <button
                type="button"
                onPointerDown={onPreloadSettings}
                onMouseEnter={onPreloadSettings}
                onFocus={onPreloadSettings}
                onClick={onOpenSettings}
                className="zv-focus-ring relative inline-flex h-7 shrink-0 items-center rounded-[6px] px-1.5 font-mono text-[11.5px] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground cursor-pointer"
              >
                <span>v{packageVersion}</span>
                {hasAppUpdate && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-0.5 size-[6px] rounded-full bg-amber-500"
                  />
                )}
              </button>
            </Tooltip>

            {!inTauri && (
              <Tooltip content={t('nav.adminTokenConfig')} side="top" sideOffset={6}>
                <button
                  type="button"
                  aria-label={t('nav.adminTokenConfig')}
                  onClick={onOpenTokenDialog}
                  className={cn(FOOT_BTN, 'text-[#52525b] dark:text-[#a1a1aa]')}
                >
                  <SidebarAdminTokenIcon className="size-[16px]" />
                </button>
              </Tooltip>
            )}

            <Tooltip
              content={t('theme.cycleTooltip', { label: themeModeLabel })}
              side="top"
              sideOffset={6}
            >
              <button
                type="button"
                aria-label={t('theme.cycleAria', { label: themeModeLabel })}
                onClick={onCycleTheme}
                className={cn(FOOT_BTN, 'text-[#52525b] dark:text-[#a1a1aa]')}
              >
                <SidebarThemeIcon mode={mode} className="size-[17px]" />
              </button>
            </Tooltip>
          </div>
        </div>
      )}
    </div>
  );
}
