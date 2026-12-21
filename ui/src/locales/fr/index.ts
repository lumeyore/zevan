import { frCalls } from '@/locales/fr/calls';
import { frCommon, frMotion } from '@/locales/fr/common';
import { frIcons } from '@/locales/fr/icons';
import { frImport } from '@/locales/fr/import';
import { frMcpV3 } from '@/locales/fr/mcp-v3';
import { frOverview } from '@/locales/fr/overview';
import { frOverviewV3 } from '@/locales/fr/overview-v3';
import { frProjects } from '@/locales/fr/projects';
import { frSettings } from '@/locales/fr/settings';
import { frSettingsV3 } from '@/locales/fr/settings-v3';
import { frSkills } from '@/locales/fr/skills';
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
    ...frSkills,
    ...frTokens,
    ...frUpstreams,
    ...frUpstreamsForm,
  },
  settingsV3: frSettingsV3,
  mcpV3: frMcpV3,
  overviewV3: frOverviewV3,
  motion: frMotion,
};

export default frBundle;
