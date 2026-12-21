import { deCalls } from '@/locales/de/calls';
import { deCommon, deMotion } from '@/locales/de/common';
import { deIcons } from '@/locales/de/icons';
import { deImport } from '@/locales/de/import';
import { deMcpV3 } from '@/locales/de/mcp-v3';
import { deOverview } from '@/locales/de/overview';
import { deOverviewV3 } from '@/locales/de/overview-v3';
import { deProjects } from '@/locales/de/projects';
import { deSettings } from '@/locales/de/settings';
import { deSettingsV3 } from '@/locales/de/settings-v3';
import { deSkills } from '@/locales/de/skills';
import { deTokens } from '@/locales/de/tokens';
import { deUpstreams } from '@/locales/de/upstreams';
import { deUpstreamsForm } from '@/locales/de/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const deBundle: LocaleBundle = {
  messages: {
    ...deCalls,
    ...deCommon,
    ...deIcons,
    ...deImport,
    ...deOverview,
    ...deProjects,
    ...deSettings,
    ...deSkills,
    ...deTokens,
    ...deUpstreams,
    ...deUpstreamsForm,
  },
  settingsV3: deSettingsV3,
  mcpV3: deMcpV3,
  overviewV3: deOverviewV3,
  motion: deMotion,
};

export default deBundle;
