import { SchemeCTabIndicator } from '@/components/motion/tab-motion';
import { type SettingsV3Key, useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

export type SettingsSectionId = 'general' | 'gateway' | 'skills' | 'cli' | 'backup';

interface SettingsNavItem {
  id: SettingsSectionId;
  labelKey: SettingsV3Key;
}

export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: 'general', labelKey: 'nav.general' },
  { id: 'gateway', labelKey: 'nav.gateway' },
  { id: 'skills', labelKey: 'nav.skills' },
  { id: 'cli', labelKey: 'nav.cli' },
  { id: 'backup', labelKey: 'nav.backup' },
];

export interface SettingsNavProps {
  activeSection: SettingsSectionId;
  gatewayDirtyCount: number;
  onSelect: (section: SettingsSectionId) => void;
}

/** Centered icon-less 5-tab frameless underline bar pinned at the top of Settings */
export function SettingsNav({ activeSection, gatewayDirtyCount, onSelect }: SettingsNavProps) {
  const v3t = useSettingsV3Text();

  return (
    <div
      aria-label={v3t('nav.ariaLabel')}
      role="tablist"
      data-settings-nav-layout="top-tabs"
      className="inline-flex h-full max-w-full shrink-0 items-stretch gap-6"
    >
      {SETTINGS_NAV_ITEMS.map((item) => {
        const active = activeSection === item.id;
        const showDirtyDot = item.id === 'gateway' && gatewayDirtyCount > 0;
        return (
          <button
            key={item.id}
            id={`settings-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`settings-panel-${item.id}`}
            data-settings-nav={item.id}
            onClick={() => onSelect(item.id)}
            className="zv-tab-btn zv-focus-ring shrink-0 select-none"
          >
            <span>{v3t(item.labelKey)}</span>
            {showDirtyDot && (
              <>
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
                <span className="sr-only">{v3t('nav.unsavedAria')}</span>
              </>
            )}
            {active ? <SchemeCTabIndicator layoutId="zv-tab-settings" /> : null}
          </button>
        );
      })}
    </div>
  );
}
