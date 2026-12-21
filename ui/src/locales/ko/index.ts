import { koCalls } from '@/locales/ko/calls';
import { koCommon, koMotion } from '@/locales/ko/common';
import { koIcons } from '@/locales/ko/icons';
import { koImport } from '@/locales/ko/import';
import { koMcpV3 } from '@/locales/ko/mcp-v3';
import { koOverview } from '@/locales/ko/overview';
import { koOverviewV3 } from '@/locales/ko/overview-v3';
import { koProjects } from '@/locales/ko/projects';
import { koSettings } from '@/locales/ko/settings';
import { koSettingsV3 } from '@/locales/ko/settings-v3';
import { koSkills } from '@/locales/ko/skills';
import { koTokens } from '@/locales/ko/tokens';
import { koUpstreams } from '@/locales/ko/upstreams';
import { koUpstreamsForm } from '@/locales/ko/upstreams-form';
import type { LocaleBundle } from '@/locales/types';

const koBundle: LocaleBundle = {
  messages: {
    ...koCalls,
    ...koCommon,
    ...koIcons,
    ...koImport,
    ...koOverview,
    ...koProjects,
    ...koSettings,
    ...koSkills,
    ...koTokens,
    ...koUpstreams,
    ...koUpstreamsForm,
  },
  settingsV3: koSettingsV3,
  mcpV3: koMcpV3,
  overviewV3: koOverviewV3,
  motion: koMotion,
};

export default koBundle;
