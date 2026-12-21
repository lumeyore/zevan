import type { LocaleBundle } from '@/locales/types';
import { zhCNCalls } from '@/locales/zh-CN/calls';
import { zhCnCommon, zhCnMotion } from '@/locales/zh-CN/common';
import { zhCnIcons } from '@/locales/zh-CN/icons';
import { zhCNImport } from '@/locales/zh-CN/import';
import { zhCnOverview } from '@/locales/zh-CN/overview';
import { zhCNProjects } from '@/locales/zh-CN/projects';
import { zhCnSettings } from '@/locales/zh-CN/settings';
import { zhCNSkills } from '@/locales/zh-CN/skills';
import { zhCNTokens } from '@/locales/zh-CN/tokens';
import { zhCNUpstreams } from '@/locales/zh-CN/upstreams';
import { zhCNUpstreamsForm } from '@/locales/zh-CN/upstreams-form';
import { zhCnMcpV3 } from './mcp-v3';
import { zhCnOverviewV3 } from './overview-v3';
import { zhCnSettingsV3 } from './settings-v3';

const zhCnBundle: LocaleBundle = {
  messages: {
    ...zhCNCalls,
    ...zhCnCommon,
    ...zhCnIcons,
    ...zhCNImport,
    ...zhCnOverview,
    ...zhCNProjects,
    ...zhCnSettings,
    ...zhCNSkills,
    ...zhCNTokens,
    ...zhCNUpstreams,
    ...zhCNUpstreamsForm,
  },
  settingsV3: zhCnSettingsV3,
  mcpV3: zhCnMcpV3,
  overviewV3: zhCnOverviewV3,
  motion: zhCnMotion,
};

export default zhCnBundle;
