import { enCalls } from '@/locales/en/calls';
import { enCommon, enMotion } from '@/locales/en/common';
import { enIcons } from '@/locales/en/icons';
import { enImport } from '@/locales/en/import';
import { enMcpV3 } from '@/locales/en/mcp-v3';
import { enOverview } from '@/locales/en/overview';
import { enOverviewV3 } from '@/locales/en/overview-v3';
import { enProjects } from '@/locales/en/projects';
import { enSettings } from '@/locales/en/settings';
import { enSettingsV3 } from '@/locales/en/settings-v3';
import { enSkills } from '@/locales/en/skills';
import { enTokens } from '@/locales/en/tokens';
import { enUpstreams } from '@/locales/en/upstreams';
import { enUpstreamsForm } from '@/locales/en/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

export const enBundle: LocaleBundle = {
  messages: {
    ...enCalls,
    ...enCommon,
    ...enIcons,
    ...enImport,
    ...enOverview,
    ...enProjects,
    ...enSettings,
    ...enSkills,
    ...enTokens,
    ...enUpstreams,
    ...enUpstreamsForm,
  },
  settingsV3: enSettingsV3,
  mcpV3: enMcpV3,
  overviewV3: enOverviewV3,
  motion: enMotion,
};

export default enBundle;
