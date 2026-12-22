import { useMemo } from 'react';
import { CommandPalette } from '@/components/motion/command-palette';
import { type BuildAppCommandItemsParams, buildAppCommandItems } from '@/lib/app-commands';
import { useI18n } from '@/lib/i18n';

export type AppCommandPaletteProps = Omit<
  BuildAppCommandItemsParams,
  'locale' | 'languagePreference' | 't' | 'plural' | 'onSelectLanguage'
> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
};

/** Lazily loaded Ctrl+K command palette bundle containing command builders and search keywords. */
export function AppCommandPalette({
  open,
  onOpenChange,
  disabled,
  overview,
  upstreamsIndex,
  projectExclusiveCounts,
  gatewayUrl,
  sidebarCollapsed,
  modKeyLabel,
  onNavigateTab,
  onOpenSkillsView,
  onOpenUpstreamDetail,
  onRecheckOffline,
  onRefresh,
  onToggleSidebar,
  onSetTheme,
}: AppCommandPaletteProps) {
  const { locale, preference, t, plural, setLanguage } = useI18n();

  const items = useMemo(
    () =>
      buildAppCommandItems({
        overview,
        upstreamsIndex,
        projectExclusiveCounts,
        gatewayUrl,
        sidebarCollapsed,
        modKeyLabel,
        locale,
        languagePreference: preference,
        t,
        plural,
        onNavigateTab,
        onOpenSkillsView,
        onOpenUpstreamDetail,
        onRecheckOffline,
        onRefresh,
        onToggleSidebar,
        onSetTheme,
        onSelectLanguage: (lang) => {
          void setLanguage(lang);
        },
      }),
    [
      overview,
      upstreamsIndex,
      projectExclusiveCounts,
      gatewayUrl,
      sidebarCollapsed,
      modKeyLabel,
      locale,
      preference,
      t,
      plural,
      onNavigateTab,
      onOpenSkillsView,
      onOpenUpstreamDetail,
      onRecheckOffline,
      onRefresh,
      onToggleSidebar,
      onSetTheme,
      setLanguage,
    ],
  );

  return (
    <CommandPalette
      open={open}
      onOpenChange={onOpenChange}
      disabled={disabled}
      items={items}
      recent="zevan-cmd-recent"
    />
  );
}
