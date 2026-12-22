import { SchemeCTabIndicator } from '@/components/motion/tab-motion';
import { useI18n } from '@/lib/i18n';
import type { SkillsSubView } from '../skills-page';
export function SkillsTabs({
  subView,
  libraryLoadedCount,
  localLoadedCount,
  switchSubView,
}: {
  subView: SkillsSubView;
  libraryLoadedCount: number | null;
  localLoadedCount: number | null;
  switchSubView: (tab: SkillsSubView) => void;
}) {
  const { t } = useI18n();
  return (
    <div role="tablist" aria-label={t('nav.skills')} className="flex items-stretch gap-6">
      {(['library', 'local', 'market'] as const).map((tabId) => {
        const active = subView === tabId;
        const tabCount =
          tabId === 'library' ? libraryLoadedCount : tabId === 'market' ? null : localLoadedCount;
        return (
          <button
            key={tabId}
            type="button"
            role="tab"
            aria-selected={active}
            data-skills-tab={tabId}
            onClick={() => switchSubView(tabId)}
            className="zv-tab-btn zv-focus-ring"
          >
            <span>{tabId === 'market' ? t('market.tab') : t(`skills.tabs.${tabId}`)}</span>
            {tabCount !== null ? (
              <span data-skills-tab-count={tabId} className="zv-tab-count">
                {tabCount}
              </span>
            ) : null}
            {active ? <SchemeCTabIndicator layoutId="zv-tab-skills-top" /> : null}
          </button>
        );
      })}
    </div>
  );
}
