import { frCalls } from '@/locales/fr/calls';
import { frCommon, frMotion } from '@/locales/fr/common';
import { frIcons } from '@/locales/fr/icons';
import { frImport } from '@/locales/fr/import';
import { frOverview } from '@/locales/fr/overview';
import { frProjects } from '@/locales/fr/projects';
import { frSettings } from '@/locales/fr/settings';
import { frTokens } from '@/locales/fr/tokens';
import { frUpstreams } from '@/locales/fr/upstreams';
import { frUpstreamsForm } from '@/locales/fr/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const frBundle: LocaleBundle = {
  messages: {
    ...frCalls,
    ...frCommon,
    ...frIcons,
    ...frImport,
    ...frOverview,
    ...frProjects,
    ...frSettings,
    ...frTokens,
    ...frUpstreams,
    ...frUpstreamsForm,
  },
  motion: frMotion,
};

export default frBundle;
