import { ListBullets, SquaresFour } from '@phosphor-icons/react';
import { SegmentedIconSwitch } from '@/components/motion/tab-motion';
import { useI18n } from '@/lib/i18n';

export type SkillsViewMode = 'grid' | 'list';

export interface SkillsViewModeToggleProps {
  viewMode: SkillsViewMode;
  onViewModeChange: (mode: SkillsViewMode) => void;
}

/** Shared Card-left / List-right segmented view mode toggle for Skills views */
export function SkillsViewModeToggle({ viewMode, onViewModeChange }: SkillsViewModeToggleProps) {
  const { t } = useI18n();

  return (
    <SegmentedIconSwitch
      value={viewMode}
      onChange={onViewModeChange}
      ariaLabel={`${t('skills.library.viewGrid')} / ${t('skills.library.viewList')}`}
      groupAttrs={{ 'data-skills-view-toggle': 'true' }}
      options={[
        {
          value: 'grid',
          label: t('skills.library.viewGrid'),
          icon: <SquaresFour className="size-3.5" aria-hidden="true" />,
          buttonAttrs: { 'data-view-mode': 'grid' },
        },
        {
          value: 'list',
          label: t('skills.library.viewList'),
          icon: <ListBullets className="size-3.5" aria-hidden="true" />,
          buttonAttrs: { 'data-view-mode': 'list' },
        },
      ]}
    />
  );
}
