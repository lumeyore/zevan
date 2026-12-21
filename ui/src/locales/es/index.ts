import { esCalls } from '@/locales/es/calls';
import { esCommon, esMotion } from '@/locales/es/common';
import { esIcons } from '@/locales/es/icons';
import { esImport } from '@/locales/es/import';
import { esMcpV3 } from '@/locales/es/mcp-v3';
import { esOverview } from '@/locales/es/overview';
import { esOverviewV3 } from '@/locales/es/overview-v3';
import { esProjects } from '@/locales/es/projects';
import { esSettings } from '@/locales/es/settings';
import { esSettingsV3 } from '@/locales/es/settings-v3';
import { esSkills } from '@/locales/es/skills';
import { esTokens } from '@/locales/es/tokens';
import { esUpstreams } from '@/locales/es/upstreams';
import { esUpstreamsForm } from '@/locales/es/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const esBundle: LocaleBundle = {
  messages: {
    ...esCalls,
    ...esCommon,
    ...esIcons,
    ...esImport,
    ...esOverview,
    ...esProjects,
    ...esSettings,
    ...esSkills,
    ...esTokens,
    ...esUpstreams,
    ...esUpstreamsForm,
  },
  settingsV3: esSettingsV3,
  mcpV3: esMcpV3,
  overviewV3: esOverviewV3,
  motion: esMotion,
};

export default esBundle;
