import type { LocaleBundle } from '@/locales/types';
import { zhCNCalls } from '@/locales/zh-CN/calls';
import { zhCnCommon, zhCnMotion } from '@/locales/zh-CN/common';
import { zhCnIcons } from '@/locales/zh-CN/icons';
import { zhCNImport } from '@/locales/zh-CN/import';
import { zhCnOverview } from '@/locales/zh-CN/overview';
import { zhCNProjects } from '@/locales/zh-CN/projects';
import { zhCnSettings } from '@/locales/zh-CN/settings';
import { zhCNTokens } from '@/locales/zh-CN/tokens';
import { zhCNUpstreams } from '@/locales/zh-CN/upstreams';
import { zhCNUpstreamsForm } from '@/locales/zh-CN/upstreams-form';

const zhCnBundle: LocaleBundle = {
  messages: {
    ...zhCNCalls,
    ...zhCnCommon,
    ...zhCnIcons,
    ...zhCNImport,
    ...zhCnOverview,
    ...zhCNProjects,
    ...zhCnSettings,
    ...zhCNTokens,
    ...zhCNUpstreams,
    ...zhCNUpstreamsForm,
  },
  motion: zhCnMotion,
};

export default zhCnBundle;
