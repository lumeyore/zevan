import type { LocaleBundle } from '@/locales/types';
import { zhTWCalls } from '@/locales/zh-TW/calls';
import { zhTwCommon, zhTwMotion } from '@/locales/zh-TW/common';
import { zhTwIcons } from '@/locales/zh-TW/icons';
import { zhTWImport } from '@/locales/zh-TW/import';
import { zhTwOverview } from '@/locales/zh-TW/overview';
import { zhTWProjects } from '@/locales/zh-TW/projects';
import { zhTwSettings } from '@/locales/zh-TW/settings';
import { zhTWSkills } from '@/locales/zh-TW/skills';
import { zhTWTokens } from '@/locales/zh-TW/tokens';
import { zhTWUpstreams } from '@/locales/zh-TW/upstreams';
import { zhTWUpstreamsForm } from '@/locales/zh-TW/upstreams-form';
import { zhTwMcpV3 } from './mcp-v3';
import { zhTwOverviewV3 } from './overview-v3';
import { zhTwSettingsV3 } from './settings-v3';

const zhTwBundle: LocaleBundle = {
  messages: {
    ...zhTWCalls,
    ...zhTwCommon,
    ...zhTwIcons,
    ...zhTWImport,
    ...zhTwOverview,
    ...zhTWProjects,
    ...zhTwSettings,
    ...zhTWSkills,
    ...zhTWTokens,
    ...zhTWUpstreams,
    ...zhTWUpstreamsForm,
  },
  settingsV3: zhTwSettingsV3,
  mcpV3: zhTwMcpV3,
  overviewV3: zhTwOverviewV3,
  motion: zhTwMotion,
};

export default zhTwBundle;
